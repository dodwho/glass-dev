import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
    CHECK_IDS,
    CheckId,
    EXIT_CLEAN,
    EXIT_CRITICAL,
    EXIT_INCOMPLETE,
    EXIT_WARNINGS,
    Facts,
    Filter,
    QueueFact,
    runChecks,
    exitCodeOf,
    safeId,
    SubmissionFact,
    UploadFact,
} from "../consistencyDiagnostics";
import { DiagnosticReaders, parseEvidence, runDiagnostics } from "../consistencyDiagnosticsRun";
import { OperatorGuardError } from "../operatorGuard";

// Synthetic ids only: no real country, upload or submission.
const MOD = "AbCdEfGhIj1";
const OU = "OuAaaaaaa01";
const OU2 = "OuBbbbbbb02";
const NOW = new Date("2026-12-17T12:00:00Z");
const filter: Filter = { moduleIds: [MOD], orgUnits: [OU], period: undefined };

const upload = (over: Partial<UploadFact> = {}): UploadFact => ({
    id: "UpAaaaaaa01",
    module: MOD,
    orgUnit: OU,
    period: "2025",
    status: "COMPLETED",
    dataSubmission: "SuAaaaaaa01",
    ...over,
});
const submission = (over: Partial<SubmissionFact> = {}): SubmissionFact => ({
    id: "SuAaaaaaa01",
    module: MOD,
    orgUnit: OU,
    period: "2025",
    status: "PENDING_APPROVAL",
    statusHistory: [{ to: "COMPLETE" }, { from: "COMPLETE", to: "PENDING_APPROVAL" }],
    ...over,
});
const facts = (over: Partial<Facts> = {}): Facts => ({
    uploads: [],
    uploadsComplete: true,
    submissions: [],
    queue: [],
    evidence: {},
    ...over,
});
const run = (f: Facts, id: CheckId, flt: Filter = filter) =>
    runChecks({ facts: f, filter: flt, checks: [id], now: NOW, maxFindingsPerCheck: 50 })[0]!;
const codes = (f: Facts, id: CheckId) => run(f, id).findings.map(item => item.code);

describe("1 approved submission with incomplete questionnaires", () => {
    it("is critical when fewer mandatory questionnaires are complete", () => {
        const f = facts({
            submissions: [submission({ status: "APPROVED" })],
            evidence: { questionnaires: [{ submissionId: "SuAaaaaaa01", mandatoryTotal: 3, mandatoryCompleted: 2 }] },
        });
        expect(codes(f, "approved-incomplete-questionnaires")).toEqual(["APPROVED_WITH_INCOMPLETE_QUESTIONNAIRES"]);
    });
    it("is clean when complete, and ignores non-approved submissions", () => {
        const f = facts({
            submissions: [submission({ status: "APPROVED" }), submission({ id: "SuAaaaaaa02", status: "COMPLETE" })],
            evidence: { questionnaires: [{ submissionId: "SuAaaaaaa01", mandatoryTotal: 2, mandatoryCompleted: 2 }] },
        });
        expect(codes(f, "approved-incomplete-questionnaires")).toEqual([]);
    });
    it("is not evaluated without evidence, never silently clean", () => {
        expect(run(facts(), "approved-incomplete-questionnaires").evaluated).toBe(false);
    });
});

describe("2 rejected submission with approved data", () => {
    it("flags approved records under REJECTED only", () => {
        const f = facts({
            submissions: [submission({ status: "REJECTED" }), submission({ id: "SuAaaaaaa02", status: "APPROVED" })],
            evidence: {
                approvedDataCounts: [
                    { submissionId: "SuAaaaaaa01", approved: 4 },
                    { submissionId: "SuAaaaaaa02", approved: 9 },
                ],
            },
        });
        const result = run(f, "rejected-with-approved-data");
        expect(result.findings).toHaveLength(1);
        expect(result.findings[0]!.ids.submission).toBe("SuAaaaaaa01");
    });
});

describe("3 duplicate approved Tracker records", () => {
    it("counts surplus records per submission, within scope", () => {
        const f = facts({
            submissions: [submission()],
            evidence: {
                approvedTrackerRecords: [
                    { submissionId: "SuAaaaaaa01", keyHash: "a" },
                    { submissionId: "SuAaaaaaa01", keyHash: "a" },
                    { submissionId: "SuAaaaaaa01", keyHash: "a" },
                    { submissionId: "SuAaaaaaa01", keyHash: "b" },
                    { submissionId: "SuOutside01", keyHash: "z" },
                    { submissionId: "SuOutside01", keyHash: "z" },
                ],
            },
        });
        const result = run(f, "duplicate-approved-tracker");
        expect(result.findings).toHaveLength(1);
        expect(result.findings[0]!.detail).toBe("1 duplicated keys, 2 surplus approved records.");
    });
});

describe("4 failed upload with residual data", () => {
    it("is critical when records exist and warns about an unresolved record list", () => {
        const failed = upload({ status: "IMPORTED", errorAsyncUploading: true, eventListFileId: "FiAaaaaaa01" });
        const f = facts({ uploads: [failed], evidence: { uploadDataCounts: [{ uploadId: failed.id, found: 12 }] } });
        expect(codes(f, "failed-upload-residual-data").sort()).toEqual([
            "FAILED_UPLOAD_HAS_DATA",
            "FAILED_UPLOAD_KEEPS_RECORD_LIST",
        ]);
    });
    it("is informational without counts and clean when nothing is left", () => {
        const failed = upload({ status: "UPLOADED", errorAsyncUploading: true });
        expect(codes(facts({ uploads: [failed] }), "failed-upload-residual-data")).toEqual(["RESIDUAL_DATA_NOT_READ"]);
        expect(
            codes(
                facts({ uploads: [failed], evidence: { uploadDataCounts: [{ uploadId: failed.id, found: 0 }] } }),
                "failed-upload-residual-data"
            )
        ).toEqual([]);
    });
});

describe("5 upload marked complete but missing data", () => {
    const check = (found: number | undefined) =>
        codes(
            facts({
                uploads: [upload({ records: 10 })],
                evidence: { uploadDataCounts: found === undefined ? [] : [{ uploadId: "UpAaaaaaa01", found }] },
            }),
            "complete-upload-missing-data"
        );
    it("grades none, fewer, equal, more and unread", () => {
        expect(check(0)).toEqual(["NO_DATA_FOUND"]);
        expect(check(7)).toEqual(["FEWER_THAN_EXPECTED"]);
        expect(check(10)).toEqual([]);
        expect(check(11)).toEqual(["MORE_THAN_EXPECTED"]);
        expect(check(undefined)).toEqual(["COUNT_NOT_READ"]);
    });
    it("skips deleted uploads", () => {
        expect(
            codes(
                facts({ uploads: [upload({ records: 10, deleted: true })], evidence: { uploadDataCounts: [] } }),
                "complete-upload-missing-data"
            )
        ).toEqual([]);
    });
});

describe("6 stuck or orphaned async jobs", () => {
    const entry = (over: Partial<QueueFact>): QueueFact => ({
        kind: "upload",
        uploadId: "UpAaaaaaa01",
        status: "UPLOADING",
        type: "primary",
        ...over,
    });
    it("flags a stale import and no-timestamp import, not a fresh one", () => {
        const base = { uploads: [upload({ status: "UPLOADED" })] };
        expect(
            codes(facts({ ...base, queue: [entry({ startedAt: "2026-12-17T08:00:00Z" })] }), "stuck-async-jobs")
        ).toEqual(["STALE_UPLOAD_IMPORT"]);
        expect(codes(facts({ ...base, queue: [entry({})] }), "stuck-async-jobs")).toEqual(["STALE_UPLOAD_IMPORT"]);
        expect(
            codes(facts({ ...base, queue: [entry({ startedAt: "2026-12-17T11:30:00Z" })] }), "stuck-async-jobs")
        ).toEqual([]);
    });
    it("flags a stale deletion, using lastSeenAt over the start", () => {
        const base = { uploads: [upload()] };
        const del = (over: Partial<QueueFact>): QueueFact => ({
            kind: "deletion",
            uploadId: "UpAaaaaaa01",
            status: "DELETING",
            ...over,
        });
        expect(
            codes(
                facts({
                    ...base,
                    queue: [del({ startedAt: "2026-12-17T01:00:00Z", lastSeenAt: "2026-12-17T11:50:00Z" })],
                }),
                "stuck-async-jobs"
            )
        ).toEqual([]);
        expect(
            codes(facts({ ...base, queue: [del({ startedAt: "2026-12-17T01:00:00Z" })] }), "stuck-async-jobs")
        ).toEqual(["STALE_DELETION"]);
    });
    it("flags orphans only when every upload was read", () => {
        const q = [entry({ uploadId: "UpGone00001", status: "PENDING" })];
        expect(codes(facts({ queue: q }), "stuck-async-jobs")).toEqual(["QUEUE_ENTRY_WITHOUT_UPLOAD"]);
        expect(codes(facts({ queue: q, uploadsComplete: false }), "stuck-async-jobs")).toEqual([]);
    });
    it("flags an entry for an upload that is not waiting", () => {
        expect(
            codes(
                facts({ uploads: [upload({ status: "COMPLETED" })], queue: [entry({ status: "PENDING" })] }),
                "stuck-async-jobs"
            )
        ).toEqual(["QUEUE_ENTRY_NOT_WAITING"]);
    });
});

describe("7 status and event disagreement", () => {
    it("is clean for a consistent history", () => {
        expect(codes(facts({ submissions: [submission()] }), "status-event-disagreement")).toEqual([]);
    });
    it("flags status not equal to the last event, a broken chain and approval without a request", () => {
        expect(
            codes(facts({ submissions: [submission({ status: "APPROVED" })] }), "status-event-disagreement")
        ).toEqual(["STATUS_NOT_LAST_EVENT"]);
        const noRequest = submission({
            status: "APPROVED",
            statusHistory: [{ to: "COMPLETE" }, { from: "COMPLETE", to: "APPROVED" }],
        });
        expect(codes(facts({ submissions: [noRequest] }), "status-event-disagreement")).toEqual([
            "APPROVED_WITHOUT_REQUEST",
        ]);
        const broken = submission({
            statusHistory: [{ to: "COMPLETE" }, { from: "REJECTED", to: "PENDING_APPROVAL" }],
        });
        expect(codes(facts({ submissions: [broken] }), "status-event-disagreement")).toEqual(["STATUS_CHAIN_BROKEN"]);
    });
    it("warns about a non-initial status with no events", () => {
        expect(codes(facts({ submissions: [submission({ statusHistory: [] })] }), "status-event-disagreement")).toEqual(
            ["NO_STATUS_EVENTS"]
        );
    });
});

describe("8 AMC duplicates", () => {
    it("finds duplicate products and consumption by key, country and period", () => {
        const f = facts({
            evidence: {
                amcRecords: [
                    { kind: "product", orgUnit: OU, keyHash: "h1" },
                    { kind: "product", orgUnit: OU, keyHash: "h1" },
                    { kind: "consumption", orgUnit: OU, period: "2025", keyHash: "h2" },
                    { kind: "consumption", orgUnit: OU, period: "2024", keyHash: "h2" },
                    { kind: "product", orgUnit: OU2, keyHash: "h1" },
                    { kind: "product", orgUnit: OU2, keyHash: "h1" },
                ],
            },
        });
        expect(codes(f, "amc-duplicates")).toEqual(["DUPLICATE_PRODUCT"]);
    });
});

describe("9 cross-country or wrong-module references", () => {
    it("flags an upload whose submission is for another country or module, and a mismatched partner", () => {
        const f = facts({
            uploads: [
                upload({ correspondingRisUploadId: "UpPartner001" }),
                upload({ id: "UpPartner001", orgUnit: OU2 }),
            ],
            submissions: [submission({ orgUnit: OU2 })],
        });
        expect(codes(f, "cross-reference").sort()).toEqual(["PARTNER_UPLOAD_MISMATCH", "UPLOAD_SUBMISSION_MISMATCH"]);
    });
    it("flags records filed under another country, and an upload with no submission", () => {
        const f = facts({
            uploads: [upload({ dataSubmission: "" })],
            evidence: {
                recordReferences: [{ recordKind: "event", uploadId: "UpAaaaaaa01", orgUnit: OU2, module: MOD }],
            },
        });
        expect(codes(f, "cross-reference").sort()).toEqual([
            "RECORD_OTHER_COUNTRY_OR_MODULE",
            "UPLOAD_WITHOUT_SUBMISSION",
        ]);
    });
});

describe("10 incomplete recovery", () => {
    it("flags a deleted upload that keeps its record list or data, a failed deletion and an unqueued request", () => {
        const deleted = upload({ status: "DELETED", eventListFileId: "FiAaaaaaa01" });
        const f = facts({
            uploads: [deleted, upload({ id: "UpAaaaaaa02", errorAsyncDeleting: true, hasDeletionRequest: true })],
            evidence: { uploadDataCounts: [{ uploadId: deleted.id, found: 3 }] },
        });
        expect(codes(f, "incomplete-recovery").sort()).toEqual([
            "DELETED_UPLOAD_HAS_DATA",
            "DELETED_UPLOAD_KEEPS_RECORD_LIST",
            "DELETION_FAILED",
            "DELETION_REQUESTED_NOT_QUEUED",
        ]);
    });
    it("is clean once the list is marked deleted", () => {
        const done = upload({ status: "DELETED", eventListFileId: "FiAaaaaaa01", eventListDataDeleted: true });
        expect(
            codes(
                facts({ uploads: [done], evidence: { uploadDataCounts: [{ uploadId: done.id, found: 0 }] } }),
                "incomplete-recovery"
            )
        ).toEqual([]);
    });
});

describe("filters, bounds, exit codes and privacy", () => {
    it("ignores uploads outside the module, country and period filter", () => {
        const other = upload({ orgUnit: OU2, status: "DELETED", eventListFileId: "FiAaaaaaa01" });
        expect(codes(facts({ uploads: [other] }), "incomplete-recovery")).toEqual([]);
        expect(codes(facts({ uploads: [other] }), "incomplete-recovery")).toEqual([]);
        expect(
            run(facts({ uploads: [other] }), "incomplete-recovery", { moduleIds: [MOD], orgUnits: "ALL" }).findings
        ).toHaveLength(1);
        expect(
            run(facts({ uploads: [other] }), "incomplete-recovery", {
                moduleIds: [MOD],
                orgUnits: "ALL",
                period: "2024",
            }).findings
        ).toHaveLength(0);
    });
    it("cuts the list at the bound but counts everything, critical first", () => {
        const uploads = Array.from({ length: 5 }, (_, i) =>
            upload({
                id: `UpAaaaaa${String(i).padStart(3, "0")}`,
                status: "DELETED",
                eventListFileId: "FiAaaaaaa01",
                errorAsyncDeleting: i === 0,
            })
        );
        const result = runChecks({
            facts: facts({ uploads }),
            filter,
            checks: ["incomplete-recovery"],
            now: NOW,
            maxFindingsPerCheck: 2,
        })[0]!;
        expect(result.truncated).toBe(true);
        expect(result.counts).toEqual({ CRITICAL: 5, WARNING: 1, INFO: 0 });
        expect(result.findings.map(item => item.severity)).toEqual(["CRITICAL", "CRITICAL"]);
    });
    it("maps results to exit codes with critical above incomplete above warnings", () => {
        const clean = runChecks({
            facts: facts({ submissions: [submission()] }),
            filter,
            checks: ["status-event-disagreement"],
            now: NOW,
            maxFindingsPerCheck: 5,
        });
        expect(exitCodeOf(clean)).toBe(EXIT_CLEAN);
        const warn = runChecks({
            facts: facts({ submissions: [submission({ statusHistory: [] })] }),
            filter,
            checks: ["status-event-disagreement"],
            now: NOW,
            maxFindingsPerCheck: 5,
        });
        expect(exitCodeOf(warn)).toBe(EXIT_WARNINGS);
        const incomplete = runChecks({
            facts: facts(),
            filter,
            checks: ["amc-duplicates"],
            now: NOW,
            maxFindingsPerCheck: 5,
        });
        expect(exitCodeOf(incomplete)).toBe(EXIT_INCOMPLETE);
        expect(
            exitCodeOf([
                ...incomplete,
                ...runChecks({
                    facts: facts({ uploads: [upload({ status: "DELETED", eventListFileId: "x" })] }),
                    filter,
                    checks: ["incomplete-recovery"],
                    now: NOW,
                    maxFindingsPerCheck: 5,
                }),
            ])
        ).toBe(EXIT_CRITICAL);
    });
    it("hides ids that are not DHIS2 uids behind a hash, and the report never contains free text ids or names", () => {
        expect(safeId("patient.john@example.org")).toMatch(/^h:[0-9a-f]{12}$/);
        expect(safeId(MOD)).toBe(MOD);
        const f = facts({
            submissions: [submission({ id: "Jane Doe 1980-01-01", status: "REJECTED" })],
            evidence: { approvedDataCounts: [{ submissionId: "Jane Doe 1980-01-01", approved: 1 }] },
        });
        expect(JSON.stringify(run(f, "rejected-with-approved-data"))).not.toMatch(/Jane|1980/);
    });
    it("knows all ten checks", () => {
        expect(CHECK_IDS).toHaveLength(10);
    });
});

describe("runDiagnostics (guard, dry run, evidence, report file)", () => {
    const PREPROD = "https://portal-uat.who.int/dhis2-indiv";
    let reads = 0;
    const readers: DiagnosticReaders = {
        readModules: async () => {
            reads++;
            return [{ id: MOD, name: "AMC" }];
        },
        readUploads: async () => {
            reads++;
            return [upload({ status: "DELETED", eventListFileId: "FiAaaaaaa01" })];
        },
        readSubmissions: async () => {
            reads++;
            return [submission()];
        },
        readQueue: async () => {
            reads++;
            return [];
        },
    };
    const base = {
        request: { target: "preprod", expectedHost: "portal-uat.who.int/dhis2-indiv", execute: true },
        actualUrl: PREPROD,
        modules: ["AMC"],
        countries: [OU],
        allCountries: false,
        checks: ["incomplete-recovery"],
        now: NOW,
        readers,
    };
    const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "diag-")), "report.json");

    it("makes no read without --execute", async () => {
        reads = 0;
        const lines: string[] = [];
        const result = await runDiagnostics({
            ...base,
            request: { ...base.request, execute: false },
            log: l => lines.push(l),
        });
        expect(reads).toBe(0);
        expect(result.exitCode).toBe(0);
        expect(lines[0]).toMatch(/DRY RUN/);
    });
    it("refuses a wrong host, a missing filter, a bad check and PROD without approval", async () => {
        await expect(
            runDiagnostics({ ...base, actualUrl: "https://extranet.who.int/dhis2-indiv" })
        ).rejects.toBeInstanceOf(OperatorGuardError);
        await expect(runDiagnostics({ ...base, modules: [] })).rejects.toThrow(/--module is required/);
        await expect(runDiagnostics({ ...base, countries: [] })).rejects.toThrow(/--all-countries/);
        await expect(runDiagnostics({ ...base, checks: ["nope"] })).rejects.toThrow(/Unknown --check/);
        await expect(runDiagnostics({ ...base, modules: ["Nope"] })).rejects.toThrow(/Unknown --module/);
        await expect(
            runDiagnostics({
                ...base,
                request: { target: "prod", expectedHost: "extranet.who.int/dhis2-indiv", execute: true },
                actualUrl: "https://extranet.who.int/dhis2-indiv",
            })
        ).rejects.toThrow(/prod-approved-scope/);
    });
    it("writes one report with critical exit code, and refuses to overwrite it", async () => {
        const out = tmp();
        const result = await runDiagnostics({ ...base, outFile: out });
        expect(result.exitCode).toBe(EXIT_CRITICAL);
        const saved = JSON.parse(fs.readFileSync(out, "utf8"));
        expect(saved.mode).toBe("read-only");
        expect(saved.checks[0].counts.CRITICAL).toBe(1);
        await expect(runDiagnostics({ ...base, outFile: out })).rejects.toThrow(/already exists/);
    });
    it("rejects malformed evidence", () => {
        expect(() => parseEvidence("{")).toThrow(/not JSON/);
        expect(() => parseEvidence("[]")).toThrow(/JSON object/);
        expect(() => parseEvidence('{"patients":[]}')).toThrow(/unknown section/);
        expect(() => parseEvidence('{"amcRecords":[1]}')).toThrow(/list of objects/);
        expect(parseEvidence(undefined)).toEqual({});
    });
});
