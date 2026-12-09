import fs from "node:fs";
import path from "node:path";
import { GlassModule } from "../../domain/entities/GlassModule";
import { GlassDataSubmissionsRepository } from "../../domain/repositories/GlassDataSubmissionRepository";
import { AsOf, parseAsOf } from "../../domain/utils/historyPeriods";
import { GlassDataSubmissionProgramRepository } from "../../data/repositories/GlassDataSubmissionProgramRepository";
import { dataSubmissionKey, parseDataSubmissionKey } from "../../data/repositories/utils/dataSubmissionsProgram";
import {
    buildOperatorPlan,
    ConfirmationReader,
    exitCodeFor,
    OperatorAudit,
    OperatorGuardError,
    OperatorRunRequest,
    resolveOperatorRun,
    runGuardedOperation,
} from "./operatorGuard";
import {
    contentOf,
    LegacyRecord,
    legacyMark,
    ReadinessReport,
    READINESS_SCHEMA,
    scopeOf,
} from "./submissionsReadiness";
import {
    checkPrepared,
    checkPrepareKeyRequest,
    classifyKey,
    describeClassification,
    KeyClassification,
    KeyReader,
    KeyReadFailed,
    newSubmissionCandidate,
    PrepareKeyRequest,
    READINESS_AFTER_PREPARATION,
    requireLegacyFreezeGate,
} from "./submissionsPrepareKey";
import { sha256 } from "./submissionsReadiness";

/*
 * `yarn submissions-prepare-key --from <readiness.json>`: prepare many keys, but only the ones the readiness reader
 * itself classified as preparation candidates (MISSING, stored nowhere: not in the DataStore, not burned). Per key it is
 * the same code as the single-key command (`classifyKey`, `createPrepared`, `checkPrepared`). This file adds only what
 * a batch needs: a readiness file that can be trusted, a plan that is refused whole if any key is not NEW, and a stop at
 * the first key that does not end CREATED. A key is never prepared because it is absent from a readiness result.
 */

/** A readiness result older than this is not used: the program and the DataStore will have moved. */
export const MAX_READINESS_AGE_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_KEYS = 500;

export type BulkScope = "current" | "history";

export type BulkCandidate = { key: string; request: PrepareKeyRequest; scope: BulkScope };

/**
 * The candidates of a readiness file, or a refusal. The file must be a complete, stable readiness result of THIS
 * instance, not older than 24 hours, whose content hash matches, and every key it names as a candidate must be a MISSING
 * row it flagged itself. Nothing is inferred from keys the file does not name.
 */
export function candidatesFromReadiness(
    text: string,
    options: { host: string; now: Date; scope: BulkScope }
): { report: ReadinessReport; candidates: BulkCandidate[]; asOfs: AsOf[] } {
    let report: ReadinessReport;
    try {
        report = JSON.parse(text) as ReadinessReport;
    } catch {
        throw new OperatorGuardError("The --from file is not JSON.");
    }
    if (report?.schema !== READINESS_SCHEMA)
        throw new OperatorGuardError(
            `The --from file is not a readiness result of schema ${READINESS_SCHEMA} (it says ${JSON.stringify(
                report?.schema ?? null
            )}): incompatible or stale readiness evidence. Run yarn submissions-readiness again. Nothing was done.`
        );
    if (report.host !== options.host)
        throw new OperatorGuardError(
            `The readiness result is of ${report.host}, not of ${options.host}. Nothing was done.`
        );
    const { contentSha256, ...rest } = report;
    if (
        !Array.isArray(report.reads) ||
        !Array.isArray(report.rows) ||
        !Array.isArray(report.prepareCandidates) ||
        !Array.isArray(report.asOfs) ||
        sha256(contentOf(rest)) !== contentSha256
    )
        throw new OperatorGuardError(
            "The readiness result was changed after it was written (its content hash does not match)."
        );
    if (report.stopReason || report.stable !== true || !report.reads.every(read => read.status === "complete"))
        throw new OperatorGuardError(
            "The readiness result is not complete and stable: no key is a candidate. Run the readiness reader again."
        );

    if (report.legacyEvidence !== "CONFIRMED_EMPTY_LIST" && report.legacyEvidence !== "RECORDS")
        throw new OperatorGuardError(
            `The readiness result has no HTTP 200 answer for the legacy list (${JSON.stringify(
                report.legacyEvidence ?? null
            )}): an absent or permission-hidden key proves nothing. No key is a candidate. Nothing was done.`
        );

    const age = options.now.getTime() - Date.parse(report.takenAt);
    if (Number.isNaN(age) || age < 0 || age > MAX_READINESS_AGE_MS)
        throw new OperatorGuardError(
            `The readiness result was taken at ${report.takenAt}: it must be at most 24 hours old (and not in the future).`
        );

    const rows = new Map(report.rows.map(row => [row.key, row]));
    const candidates: BulkCandidate[] = [];
    for (const named of report.prepareCandidates) {
        const row = rows.get(named.key);
        const parts = parseDataSubmissionKey(named.key);
        if (!row || !parts || dataSubmissionKey(row) !== named.key || row.class !== "MISSING" || !row.prepareCandidate)
            throw new OperatorGuardError(
                `${named.key} is named a candidate but is not a MISSING row the reader flagged: the file is not trusted.`
            );
        const scope: BulkScope = scopeOf(row);
        if (scope !== named.scope)
            throw new OperatorGuardError(
                `${named.key} has the scope ${named.scope} in the list and ${scope} in its row.`
            );
        if (scope === options.scope) candidates.push({ key: named.key, request: parts, scope });
    }
    if (candidates.length !== new Set(candidates.map(item => item.key)).size)
        throw new OperatorGuardError("A key is a candidate twice.");
    return { report, candidates, asOfs: report.asOfs.map(parseAsOf) };
}

type Classified = {
    candidate: BulkCandidate;
    request: PrepareKeyRequest;
    classification: KeyClassification | { kind: "READ_FAILED"; message: string };
};

export interface PrepareBulkRun {
    request: OperatorRunRequest;
    actualUrl: string;
    /** The text of the readiness.json file. */
    readinessText: string;
    scope: BulkScope;
    max: number;
    /** The count the operator saw in the dry run: required with --execute. */
    expectedCount?: number;
    /** The operator states that the legacy freeze gate holds (`LEGACY_FREEZE_GATE`, decision D4): required with --execute. */
    legacyFrozen: boolean;
    now: Date;
    repository: GlassDataSubmissionProgramRepository;
    legacy: GlassDataSubmissionsRepository;
    readModules: () => Promise<GlassModule[]>;
    /** Reads the DataStore list again, to see that it is the one the readiness result was made from. */
    readLegacyRecords: () => Promise<LegacyRecord[]>;
    beforeReads?: () => Promise<void>;
    confirm: ConfirmationReader;
    secrets: string[];
    auditDir: string;
    log?: (line: string) => void;
}

export interface PrepareBulkResult {
    exitCode: number;
    audit?: OperatorAudit;
    planned: number;
}

function readerOf(run: PrepareBulkRun): KeyReader {
    return {
        readProgram: request => run.repository.readKey(request).toPromise(),
        readLegacy: request =>
            run.legacy.getSpecificDataSubmission(request.module, request.orgUnit, request.period).toPromise(),
        readDerived: request => run.repository.readDerivedUid(request).toPromise(),
    };
}

/** The key the way the single-key command validates it, on whichever of the readiness as-of dates shows it. */
function validated(candidate: BulkCandidate, modules: GlassModule[], asOfs: AsOf[]): PrepareKeyRequest {
    let last: unknown;
    for (const asOf of asOfs) {
        try {
            return checkPrepareKeyRequest(candidate.request, modules, asOf);
        } catch (error) {
            last = error;
        }
    }
    throw last;
}

/**
 * Dry run by default: GET only, it classifies every candidate with the single-key reads and prints the plan. With
 * `--execute` and the typed PROD phrase, one create per key, in order, and the batch stops at the first key that is not
 * NEW any more, whose create is not confirmed, or whose read-back does not match. Nothing is posted twice.
 */
export async function runPrepareBulk(run: PrepareBulkRun): Promise<PrepareBulkResult> {
    const log = run.log ?? console.log;
    const operator = resolveOperatorRun(run.request, run.actualUrl);
    if (!Number.isInteger(run.max) || run.max < 1)
        throw new OperatorGuardError(`--max must be a positive whole number, got ${run.max}.`);
    requireLegacyFreezeGate(operator.mode === "execute", run.legacyFrozen, log);

    const { report, candidates, asOfs } = candidatesFromReadiness(run.readinessText, {
        host: operator.host,
        now: run.now,
        scope: run.scope,
    });
    // Gate step 4, the part code can check: the readiness run this batch comes from saw no legacy-only key.
    if (operator.mode === "execute" && report.criteria?.c3LegacyOnly?.length !== 0)
        throw new OperatorGuardError(
            "The readiness result does not show legacy-only = 0 (gate step 4): those keys are handled by hand (no tool), then run the readiness reader again."
        );
    if (candidates.length === 0) {
        log(`No ${run.scope} candidates in the readiness result. Nothing to do.`);
        return { exitCode: 0, planned: 0 };
    }
    if (candidates.length > run.max)
        throw new OperatorGuardError(
            `${candidates.length} candidates are over --max ${run.max}: raise it on purpose, nothing is cut short.`
        );

    await run.beforeReads?.();
    // The readiness result must still describe the DataStore: a different list means a legacy writer is still active.
    const nowLegacy = legacyMark(await run.readLegacyRecords());
    if (nowLegacy !== report.marks.legacyEnd)
        throw new OperatorGuardError(
            "The DataStore list changed since the readiness result was made. Run the readiness reader again."
        );

    const modules = await run.readModules();
    const requests = candidates.map(candidate => ({ candidate, request: validated(candidate, modules, asOfs) }));

    fs.mkdirSync(run.auditDir, { recursive: true });
    // The real clock, not `run.now`: two runs never share a file name.
    const resultsFile = path.join(
        run.auditDir,
        `prepare-bulk-results_${operator.target}_${new Date().toISOString().replace(/[:.]/g, "-")}.csv`
    );
    const note = (key: string, result: string) =>
        fs.appendFileSync(resultsFile, `${key},${result.replace(/[\r\n,]+/g, " ")}\n`);
    fs.writeFileSync(resultsFile, "key,result\n", { flag: "wx" });

    const reader = readerOf(run);
    const classify = async (): Promise<Classified[]> => {
        const classified: Classified[] = [];
        for (const [index, { candidate, request }] of requests.entries()) {
            try {
                classified.push({ candidate, request, classification: await classifyKey(reader, request) });
            } catch (error) {
                if (!(error instanceof KeyReadFailed)) throw error;
                classified.push({
                    candidate,
                    request,
                    classification: { kind: "READ_FAILED", message: error.message },
                });
            }
            if ((index + 1) % 25 === 0 || index + 1 === requests.length) log(`done ${index + 1} of ${requests.length}`);
        }
        return classified;
    };

    let attempted = 0;
    const { audit } = await runGuardedOperation<Classified>({
        request: run.request,
        actualUrl: run.actualUrl,
        buildPlan: async () =>
            buildOperatorPlan<Classified>({
                operation: "prepare-submission-keys",
                objectType: "submission key",
                ownershipBasis:
                    "each key was classified MISSING by the readiness reader and is read again here: nothing under the key, at " +
                    "its derived id or in the DataStore copy, and the id is the one derived from the key",
                scope: { readiness: report.contentSha256.slice(0, 12), scope: run.scope, host: report.host },
                items: await classify(),
                describe: item => item.candidate.key,
                checkOwnership: item =>
                    item.classification.kind === "NEW"
                        ? { owned: true }
                        : {
                              owned: false,
                              reason:
                                  item.classification.kind === "READ_FAILED"
                                      ? item.classification.message
                                      : describeClassification(item.classification, item.request),
                          },
                concurrency: 1,
            }),
        policy: {
            maxObjects: run.max,
            expectedCount: run.expectedCount,
            requireExpectedCount: true,
            maxConcurrency: 1,
            requiredScope: ["readiness", "scope", "host"],
        },
        stopOnFailure: true,
        apply: async item => {
            attempted++;
            const key = item.candidate.key;
            try {
                // Read again just before the create: anything but NEW stops the batch.
                const again = await classifyKey(reader, item.request);
                if (again.kind !== "NEW") throw new Error(describeClassification(again, item.request));
                const created = await run.repository
                    .createPrepared(newSubmissionCandidate(item.request, run.now))
                    .toPromise();
                if (created.result !== "CREATED" && created.result !== "EXISTS")
                    throw new Error("reason" in created ? `${created.result}: ${created.reason}` : created.result);
                const problem = checkPrepared(
                    await run.repository.readDerivedUid(item.request).toPromise(),
                    await run.repository.readKey(item.request).toPromise(),
                    item.request
                );
                if (problem) throw new Error(`COULD_NOT_VERIFY: ${problem}`);
                note(key, created.result);
            } catch (error) {
                note(key, `STOPPED ${error instanceof Error ? error.message : String(error)}`);
                throw error;
            }
        },
        confirm: run.confirm,
        secrets: run.secrets,
        auditDir: run.auditDir,
        log,
    });
    log(`Per-key results: ${resultsFile}`);
    if (audit.mode === "execute") {
        log(`Attempted ${attempted} of ${requests.length}; the batch stops at the first key that is not CREATED.`);
        log(READINESS_AFTER_PREPARATION);
    }
    return { exitCode: exitCodeFor(audit), audit, planned: requests.length };
}
