import crypto from "node:crypto";
import { ASYNC_UPLOAD_STALE_AFTER_MS } from "../../domain/entities/AsyncUploadProgress";
import { isStaleDeletion } from "../../domain/entities/GlassAsyncDeletions";
import { getQueuedUploadRefusal } from "../../domain/entities/GlassUploads";
import { getUnresolvedFlags } from "./amcReconcileUpload";

/*
 * Read-only consistency diagnostics (GLASS-CONSISTENCY-DIAGNOSTICS, 17 Dec 2026). This file holds only pure code: it
 * takes facts already read (see consistencyDiagnosticsReaders.ts, or an evidence file) and returns findings. It never
 * touches DHIS2, so every rule is tested with synthetic fixtures.
 *
 * Reused, not copied: getUnresolvedFlags (amcReconcileUpload), isStaleDeletion, getQueuedUploadRefusal and
 * ASYNC_UPLOAD_STALE_AFTER_MS (the app's own queue rules). Nothing here repairs anything: a finding is a pointer to a
 * record for a person to look at, with ids, counts, module and period only.
 */

export type Severity = "CRITICAL" | "WARNING" | "INFO";

export const CHECK_IDS = [
    "approved-incomplete-questionnaires",
    "rejected-with-approved-data",
    "duplicate-approved-tracker",
    "failed-upload-residual-data",
    "complete-upload-missing-data",
    "stuck-async-jobs",
    "status-event-disagreement",
    "amc-duplicates",
    "cross-reference",
    "incomplete-recovery",
] as const;
export type CheckId = typeof CHECK_IDS[number];

export const CHECK_TITLES: Record<CheckId, string> = {
    "approved-incomplete-questionnaires": "Approved submission with incomplete mandatory questionnaires",
    "rejected-with-approved-data": "Rejected submission that holds approved data",
    "duplicate-approved-tracker": "Duplicate approved Tracker records",
    "failed-upload-residual-data": "Failed upload that left imported data",
    "complete-upload-missing-data": "Upload marked complete but expected data is missing",
    "stuck-async-jobs": "Stuck or orphaned async upload and deletion jobs",
    "status-event-disagreement": "Submission status disagrees with its status events",
    "amc-duplicates": "AMC duplicate products or consumption records",
    "cross-reference": "Records that point at another country, module or period",
    "incomplete-recovery": "Records left by an incomplete recovery or deletion",
};

// Exit codes: 0 clean; 10 warnings only; 20 critical findings; 3 a selected check could not be evaluated; 2 refused
// request (shared with the operator guard). Crash is 1. Precedence: critical, then incomplete, then warning.
export const EXIT_CLEAN = 0;
export const EXIT_WARNINGS = 10;
export const EXIT_CRITICAL = 20;
export const EXIT_INCOMPLETE = 3;

export type UploadFact = {
    id: string;
    module: string;
    orgUnit: string;
    period: string;
    status: string;
    dataSubmission: string;
    fileType?: string;
    correspondingRisUploadId?: string;
    deleted?: boolean;
    hasDeletionRequest?: boolean;
    errorAsyncUploading?: boolean;
    errorAsyncDeleting?: boolean;
    records?: number;
    eventListFileId?: string;
    calculatedEventListFileId?: string;
    eventListDataDeleted?: boolean;
    calculatedEventListDataDeleted?: boolean;
};

export type SubmissionFact = {
    id: string;
    module: string;
    orgUnit: string;
    period: string;
    status: string;
    statusHistory: { from?: string; to: string }[];
};

export type QueueFact = {
    kind: "upload" | "deletion";
    uploadId: string;
    status: string;
    type?: "primary" | "secondary";
    startedAt?: string;
    lastSeenAt?: string;
};

/** Optional evidence: facts read from DHIS2 data that the live readers do not read yet. Keys are hashed, never raw. */
export type Evidence = {
    questionnaires?: { submissionId: string; mandatoryTotal: number; mandatoryCompleted: number }[];
    /** Records found in DHIS2 that belong to an upload (count only). */
    uploadDataCounts?: { uploadId: string; found: number }[];
    /** Records flagged approved, per submission. */
    approvedDataCounts?: { submissionId: string; approved: number }[];
    /** One row per approved Tracker record: the submission it sits under and a hash of its business key. */
    approvedTrackerRecords?: { submissionId: string; keyHash: string }[];
    amcRecords?: { kind: "product" | "consumption"; orgUnit: string; period?: string; keyHash: string }[];
    recordReferences?: { recordKind: string; uploadId: string; orgUnit: string; module: string }[];
};

export type Facts = {
    uploads: UploadFact[];
    /** True when every upload of the instance was read, so a queue entry with no upload really is orphaned. */
    uploadsComplete: boolean;
    submissions: SubmissionFact[];
    queue: QueueFact[];
    evidence: Evidence;
};

export type Filter = { moduleIds: string[]; orgUnits: string[] | "ALL"; period?: string };

export type FindingIds = { upload?: string; submission?: string; orgUnit?: string; module?: string; period?: string };
export type Finding = { check: CheckId; severity: Severity; code: string; ids: FindingIds; detail: string };

export type CheckResult = {
    id: CheckId;
    title: string;
    evaluated: boolean;
    notEvaluatedReason?: string;
    counts: Record<Severity, number>;
    truncated: boolean;
    findings: Finding[];
};

const UID = /^[A-Za-z][A-Za-z0-9]{10}$/;

/** A DHIS2 uid is shown as it is; anything else (a free-text id from an evidence file) only as a short hash. */
export function safeId(value: string | undefined): string | undefined {
    if (value === undefined) return undefined;
    return UID.test(value) ? value : `h:${crypto.createHash("sha256").update(value).digest("hex").slice(0, 12)}`;
}

function ids(
    fact: Partial<{ id: string; module: string; orgUnit: string; period: string }>,
    kind: "upload" | "submission"
): FindingIds {
    return {
        [kind]: safeId(fact.id),
        orgUnit: safeId(fact.orgUnit),
        module: safeId(fact.module),
        period: fact.period,
    };
}

const inScope = (filter: Filter, item: { module: string; orgUnit: string; period: string }): boolean =>
    filter.moduleIds.includes(item.module) &&
    (filter.orgUnits === "ALL" || filter.orgUnits.includes(item.orgUnit)) &&
    (filter.period === undefined || filter.period === item.period);

type Ctx = { facts: Facts; filter: Filter; now: Date; uploads: UploadFact[]; submissions: SubmissionFact[] };
type Out = { findings: Finding[] } | { notEvaluated: string };

const finding = (check: CheckId, severity: Severity, code: string, ids: FindingIds, detail: string): Finding => ({
    check,
    severity,
    code,
    ids,
    detail,
});

const missingEvidence = (name: string): Out => ({ notEvaluated: `needs evidence section "${name}"` });

const submissionById = (ctx: Ctx) => new Map(ctx.facts.submissions.map(item => [item.id, item]));
const uploadById = (ctx: Ctx) => new Map(ctx.facts.uploads.map(item => [item.id, item]));

function approvedIncompleteQuestionnaires(ctx: Ctx): Out {
    const rows = ctx.facts.evidence.questionnaires;
    if (!rows) return missingEvidence("questionnaires");
    const bySubmission = new Map(rows.map(row => [row.submissionId, row]));
    return {
        findings: ctx.submissions
            .filter(item => item.status === "APPROVED")
            .flatMap(item => {
                const row = bySubmission.get(item.id);
                if (!row)
                    return [
                        finding(
                            "approved-incomplete-questionnaires",
                            "WARNING",
                            "NO_QUESTIONNAIRE_READ",
                            ids(item, "submission"),
                            "Approved, but no questionnaire state was read for it."
                        ),
                    ];
                return row.mandatoryCompleted < row.mandatoryTotal
                    ? [
                          finding(
                              "approved-incomplete-questionnaires",
                              "CRITICAL",
                              "APPROVED_WITH_INCOMPLETE_QUESTIONNAIRES",
                              ids(item, "submission"),
                              `${row.mandatoryCompleted} of ${row.mandatoryTotal} mandatory questionnaires are complete.`
                          ),
                      ]
                    : [];
            }),
    };
}

function rejectedWithApprovedData(ctx: Ctx): Out {
    const rows = ctx.facts.evidence.approvedDataCounts;
    if (!rows) return missingEvidence("approvedDataCounts");
    const bySubmission = new Map(rows.map(row => [row.submissionId, row.approved]));
    return {
        findings: ctx.submissions
            .filter(item => item.status === "REJECTED" && (bySubmission.get(item.id) ?? 0) > 0)
            .map(item =>
                finding(
                    "rejected-with-approved-data",
                    "CRITICAL",
                    "REJECTED_HOLDS_APPROVED_DATA",
                    ids(item, "submission"),
                    `${bySubmission.get(item.id)} records are flagged approved under a REJECTED submission.`
                )
            ),
    };
}

function duplicateApprovedTracker(ctx: Ctx): Out {
    const rows = ctx.facts.evidence.approvedTrackerRecords;
    if (!rows) return missingEvidence("approvedTrackerRecords");
    const scoped = submissionById(ctx);
    const inScopeIds = new Set(ctx.submissions.map(item => item.id));
    const groups = new Map<string, number>();
    for (const row of rows) {
        if (!inScopeIds.has(row.submissionId)) continue;
        const key = `${row.submissionId}|${row.keyHash}`;
        groups.set(key, (groups.get(key) ?? 0) + 1);
    }
    const perSubmission = new Map<string, { groups: number; extra: number }>();
    for (const [key, count] of groups) {
        if (count < 2) continue;
        const submissionId = key.split("|")[0] as string;
        const entry = perSubmission.get(submissionId) ?? { groups: 0, extra: 0 };
        perSubmission.set(submissionId, { groups: entry.groups + 1, extra: entry.extra + count - 1 });
    }
    return {
        findings: [...perSubmission].map(([submissionId, entry]) =>
            finding(
                "duplicate-approved-tracker",
                "CRITICAL",
                "DUPLICATE_APPROVED_RECORDS",
                ids(scoped.get(submissionId) as SubmissionFact, "submission"),
                `${entry.groups} duplicated keys, ${entry.extra} surplus approved records.`
            )
        ),
    };
}

function failedUploadResidualData(ctx: Ctx): Out {
    const counts = ctx.facts.evidence.uploadDataCounts;
    const found = new Map((counts ?? []).map(row => [row.uploadId, row.found]));
    const findings: Finding[] = [];
    for (const upload of ctx.uploads) {
        if (upload.errorAsyncUploading !== true) continue;
        const saved = getUnresolvedFlags(upload);
        if (saved.length > 0)
            findings.push(
                finding(
                    "failed-upload-residual-data",
                    "WARNING",
                    "FAILED_UPLOAD_KEEPS_RECORD_LIST",
                    ids(upload, "upload"),
                    `Marked failed; ${saved.length} saved record list(s) not yet marked deleted.`
                )
            );
        const count = found.get(upload.id);
        if (count !== undefined && count > 0)
            findings.push(
                finding(
                    "failed-upload-residual-data",
                    "CRITICAL",
                    "FAILED_UPLOAD_HAS_DATA",
                    ids(upload, "upload"),
                    `Marked failed but ${count} records of it exist in DHIS2.`
                )
            );
        else if (counts === undefined)
            findings.push(
                finding(
                    "failed-upload-residual-data",
                    "INFO",
                    "RESIDUAL_DATA_NOT_READ",
                    ids(upload, "upload"),
                    "Marked failed; the data was not counted (no evidence)."
                )
            );
    }
    return { findings };
}

function completeUploadMissingData(ctx: Ctx): Out {
    const rows = ctx.facts.evidence.uploadDataCounts;
    if (!rows) return missingEvidence("uploadDataCounts");
    const found = new Map(rows.map(row => [row.uploadId, row.found]));
    const findings: Finding[] = [];
    for (const upload of ctx.uploads) {
        if (!["VALIDATED", "COMPLETED"].includes(upload.status) || upload.deleted || !upload.records) continue;
        const count = found.get(upload.id);
        if (count === undefined)
            findings.push(
                finding(
                    "complete-upload-missing-data",
                    "WARNING",
                    "COUNT_NOT_READ",
                    ids(upload, "upload"),
                    `${upload.status} upload: no data count was read.`
                )
            );
        else if (count === 0)
            findings.push(
                finding(
                    "complete-upload-missing-data",
                    "CRITICAL",
                    "NO_DATA_FOUND",
                    ids(upload, "upload"),
                    `${upload.status} upload expects ${upload.records} records; none found.`
                )
            );
        else if (count < upload.records)
            findings.push(
                finding(
                    "complete-upload-missing-data",
                    "WARNING",
                    "FEWER_THAN_EXPECTED",
                    ids(upload, "upload"),
                    `${upload.status} upload expects ${upload.records} records; ${count} found.`
                )
            );
        else if (count > upload.records)
            findings.push(
                finding(
                    "complete-upload-missing-data",
                    "WARNING",
                    "MORE_THAN_EXPECTED",
                    ids(upload, "upload"),
                    `${upload.status} upload expects ${upload.records} records; ${count} found.`
                )
            );
    }
    return { findings };
}

function stuckAsyncJobs(ctx: Ctx): Out {
    const uploads = uploadById(ctx);
    const findings: Finding[] = [];
    for (const entry of ctx.facts.queue) {
        const upload = uploads.get(entry.uploadId);
        const base: FindingIds = { upload: safeId(entry.uploadId) };
        if (!upload) {
            if (ctx.facts.uploadsComplete)
                findings.push(
                    finding(
                        "stuck-async-jobs",
                        "WARNING",
                        "QUEUE_ENTRY_WITHOUT_UPLOAD",
                        base,
                        `${entry.kind} queue entry points at no upload record.`
                    )
                );
            continue;
        }
        if (!inScope(ctx.filter, upload)) continue;
        const ids_ = ids(upload, "upload");
        if (entry.kind === "deletion") {
            if (
                isStaleDeletion(
                    {
                        uploadId: entry.uploadId,
                        attempts: 0,
                        status: entry.status as "PENDING" | "DELETING",
                        deletingStartedAt: entry.startedAt,
                        lastSeenAt: entry.lastSeenAt,
                    },
                    ctx.now
                )
            )
                findings.push(
                    finding(
                        "stuck-async-jobs",
                        "CRITICAL",
                        "STALE_DELETION",
                        ids_,
                        "Deletion marked DELETING with no sign of life for over 2 hours."
                    )
                );
            if (upload.status === "DELETED" || upload.deleted)
                findings.push(
                    finding(
                        "stuck-async-jobs",
                        "WARNING",
                        "DELETION_ENTRY_FOR_DELETED_UPLOAD",
                        ids_,
                        "Deletion queue entry remains for an upload already deleted."
                    )
                );
        } else {
            if (entry.status === "UPLOADING") {
                const age = entry.startedAt ? ctx.now.getTime() - new Date(entry.startedAt).getTime() : Infinity;
                if (!(age <= ASYNC_UPLOAD_STALE_AFTER_MS))
                    findings.push(
                        finding(
                            "stuck-async-jobs",
                            "CRITICAL",
                            "STALE_UPLOAD_IMPORT",
                            ids_,
                            "Import marked UPLOADING for over 2 hours or with no start time."
                        )
                    );
            }
            const refusal = getQueuedUploadRefusal(
                {
                    status: upload.status as never,
                    errorAsyncUploading: upload.errorAsyncUploading,
                    fileType: upload.fileType ?? "",
                },
                { secondary: entry.type === "secondary" }
            );
            if (refusal)
                findings.push(
                    finding(
                        "stuck-async-jobs",
                        "WARNING",
                        "QUEUE_ENTRY_NOT_WAITING",
                        ids_,
                        "Upload queue entry points at an upload that is not waiting to be imported."
                    )
                );
        }
    }
    return { findings };
}

function statusEventDisagreement(ctx: Ctx): Out {
    const findings: Finding[] = [];
    for (const item of ctx.submissions) {
        const history = item.statusHistory;
        const last = history[history.length - 1];
        const at = ids(item, "submission");
        if (!last) {
            if (item.status !== "NOT_COMPLETED")
                findings.push(
                    finding(
                        "status-event-disagreement",
                        "WARNING",
                        "NO_STATUS_EVENTS",
                        at,
                        `Status ${item.status} has no status events.`
                    )
                );
            continue;
        }
        if (last.to !== item.status)
            findings.push(
                finding(
                    "status-event-disagreement",
                    "CRITICAL",
                    "STATUS_NOT_LAST_EVENT",
                    at,
                    `Status is ${item.status}; the last status event says ${last.to}.`
                )
            );
        const chainBroken = history.some(
            (entry, index) =>
                index > 0 && entry.from !== undefined && entry.from !== (history[index - 1] as { to: string }).to
        );
        if (chainBroken)
            findings.push(
                finding(
                    "status-event-disagreement",
                    "WARNING",
                    "STATUS_CHAIN_BROKEN",
                    at,
                    "A status event starts from a status the previous event did not end in."
                )
            );
        if (
            item.status === "APPROVED" &&
            !history.some(entry => entry.to === "PENDING_APPROVAL" || entry.to === "PENDING_UPDATE_APPROVAL")
        )
            findings.push(
                finding(
                    "status-event-disagreement",
                    "CRITICAL",
                    "APPROVED_WITHOUT_REQUEST",
                    at,
                    "APPROVED with no pending-approval event before it."
                )
            );
    }
    return { findings };
}

function amcDuplicates(ctx: Ctx): Out {
    const rows = ctx.facts.evidence.amcRecords;
    if (!rows) return missingEvidence("amcRecords");
    const groups = new Map<string, { n: number; row: typeof rows[number] }>();
    for (const row of rows) {
        if (ctx.filter.orgUnits !== "ALL" && !ctx.filter.orgUnits.includes(row.orgUnit)) continue;
        if (ctx.filter.period !== undefined && row.period !== undefined && row.period !== ctx.filter.period) continue;
        const key = [row.kind, row.orgUnit, row.period ?? "", row.keyHash].join("|");
        const entry = groups.get(key);
        groups.set(key, { n: (entry?.n ?? 0) + 1, row });
    }
    return {
        findings: [...groups.values()]
            .filter(group => group.n > 1)
            .map(group =>
                finding(
                    "amc-duplicates",
                    "CRITICAL",
                    group.row.kind === "product" ? "DUPLICATE_PRODUCT" : "DUPLICATE_CONSUMPTION",
                    { orgUnit: safeId(group.row.orgUnit), period: group.row.period },
                    `${group.n} ${group.row.kind} records share one key (hash ${group.row.keyHash.slice(0, 8)}).`
                )
            ),
    };
}

function crossReference(ctx: Ctx): Out {
    const submissions = submissionById(ctx);
    const uploads = uploadById(ctx);
    const findings: Finding[] = [];
    for (const upload of ctx.uploads) {
        const at = ids(upload, "upload");
        const submission = submissions.get(upload.dataSubmission);
        if (!upload.dataSubmission)
            findings.push(
                finding("cross-reference", "WARNING", "UPLOAD_WITHOUT_SUBMISSION", at, "Upload names no submission.")
            );
        else if (!submission)
            findings.push(
                finding(
                    "cross-reference",
                    "WARNING",
                    "SUBMISSION_NOT_FOUND",
                    at,
                    "The submission the upload names was not found in the read scope."
                )
            );
        else if (
            submission.orgUnit !== upload.orgUnit ||
            submission.module !== upload.module ||
            submission.period !== upload.period
        )
            findings.push(
                finding(
                    "cross-reference",
                    "CRITICAL",
                    "UPLOAD_SUBMISSION_MISMATCH",
                    at,
                    "Upload and its submission differ in country, module or period."
                )
            );
        const partner = upload.correspondingRisUploadId ? uploads.get(upload.correspondingRisUploadId) : undefined;
        if (
            partner &&
            (partner.orgUnit !== upload.orgUnit || partner.module !== upload.module || partner.period !== upload.period)
        )
            findings.push(
                finding(
                    "cross-reference",
                    "CRITICAL",
                    "PARTNER_UPLOAD_MISMATCH",
                    at,
                    "The partner (RIS/SAMPLE) upload differs in country, module or period."
                )
            );
    }
    for (const row of ctx.facts.evidence.recordReferences ?? []) {
        const upload = uploads.get(row.uploadId);
        if (upload && inScope(ctx.filter, upload) && (upload.orgUnit !== row.orgUnit || upload.module !== row.module))
            findings.push(
                finding(
                    "cross-reference",
                    "CRITICAL",
                    "RECORD_OTHER_COUNTRY_OR_MODULE",
                    ids(upload, "upload"),
                    `A ${row.recordKind} record claimed by this upload sits under another country or module.`
                )
            );
    }
    return { findings };
}

function incompleteRecovery(ctx: Ctx): Out {
    const counts = new Map((ctx.facts.evidence.uploadDataCounts ?? []).map(row => [row.uploadId, row.found]));
    const findings: Finding[] = [];
    for (const upload of ctx.uploads) {
        const at = ids(upload, "upload");
        const gone = upload.status === "DELETED" || upload.deleted === true;
        if (gone && getUnresolvedFlags(upload).length > 0)
            findings.push(
                finding(
                    "incomplete-recovery",
                    "CRITICAL",
                    "DELETED_UPLOAD_KEEPS_RECORD_LIST",
                    at,
                    "Upload is deleted but its saved record list is not marked as deleted."
                )
            );
        if (gone && (counts.get(upload.id) ?? 0) > 0)
            findings.push(
                finding(
                    "incomplete-recovery",
                    "CRITICAL",
                    "DELETED_UPLOAD_HAS_DATA",
                    at,
                    `Upload is deleted but ${counts.get(upload.id)} records of it remain.`
                )
            );
        if (upload.errorAsyncDeleting)
            findings.push(
                finding(
                    "incomplete-recovery",
                    "WARNING",
                    "DELETION_FAILED",
                    at,
                    "The last deletion of this upload failed."
                )
            );
        if (
            upload.hasDeletionRequest &&
            !gone &&
            !ctx.facts.queue.some(entry => entry.kind === "deletion" && entry.uploadId === upload.id)
        )
            findings.push(
                finding(
                    "incomplete-recovery",
                    "WARNING",
                    "DELETION_REQUESTED_NOT_QUEUED",
                    at,
                    "A deletion was requested but the upload is neither deleted nor queued."
                )
            );
    }
    return { findings };
}

const CHECKS: Record<CheckId, (ctx: Ctx) => Out> = {
    "approved-incomplete-questionnaires": approvedIncompleteQuestionnaires,
    "rejected-with-approved-data": rejectedWithApprovedData,
    "duplicate-approved-tracker": duplicateApprovedTracker,
    "failed-upload-residual-data": failedUploadResidualData,
    "complete-upload-missing-data": completeUploadMissingData,
    "stuck-async-jobs": stuckAsyncJobs,
    "status-event-disagreement": statusEventDisagreement,
    "amc-duplicates": amcDuplicates,
    "cross-reference": crossReference,
    "incomplete-recovery": incompleteRecovery,
};

const RANK: Record<Severity, number> = { CRITICAL: 0, WARNING: 1, INFO: 2 };

export type DiagnosticsRequest = {
    facts: Facts;
    filter: Filter;
    checks: CheckId[];
    now: Date;
    maxFindingsPerCheck: number;
};

export function runChecks(request: DiagnosticsRequest): CheckResult[] {
    const { facts, filter, now } = request;
    const ctx: Ctx = {
        facts,
        filter,
        now,
        uploads: facts.uploads.filter(item => inScope(filter, item)),
        submissions: facts.submissions.filter(item => inScope(filter, item)),
    };
    return request.checks.map(id => {
        const out = CHECKS[id](ctx);
        const counts: Record<Severity, number> = { CRITICAL: 0, WARNING: 0, INFO: 0 };
        if ("notEvaluated" in out)
            return {
                id,
                title: CHECK_TITLES[id],
                evaluated: false,
                notEvaluatedReason: out.notEvaluated,
                counts,
                truncated: false,
                findings: [],
            };
        out.findings.forEach(item => counts[item.severity]++);
        const sorted = [...out.findings].sort((a, b) => RANK[a.severity] - RANK[b.severity]);
        return {
            id,
            title: CHECK_TITLES[id],
            evaluated: true,
            counts,
            truncated: sorted.length > request.maxFindingsPerCheck,
            findings: sorted.slice(0, request.maxFindingsPerCheck),
        };
    });
}

export function exitCodeOf(results: CheckResult[]): number {
    if (results.some(item => item.counts.CRITICAL > 0)) return EXIT_CRITICAL;
    if (results.some(item => !item.evaluated)) return EXIT_INCOMPLETE;
    if (results.some(item => item.counts.WARNING > 0)) return EXIT_WARNINGS;
    return EXIT_CLEAN;
}
