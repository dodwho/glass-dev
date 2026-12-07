import { GlassDataSubmission } from "../../domain/entities/GlassDataSubmission";
import { GlassModule } from "../../domain/entities/GlassModule";
import { GlassDataSubmissionsRepository } from "../../domain/repositories/GlassDataSubmissionRepository";
import { AsOf } from "../../domain/utils/historyPeriods";
import {
    GlassDataSubmissionProgramRepository,
    PreparedCreate,
} from "../../data/repositories/GlassDataSubmissionProgramRepository";
import { dataSubmissionKey } from "../../data/repositories/utils/dataSubmissionsProgram";
import {
    buildOperatorPlan,
    ConfirmationReader,
    exitCodeFor,
    GUARD_REFUSED_EXIT_CODE,
    OperatorAudit,
    OperatorRunRequest,
    resolveOperatorRun,
    runGuardedOperation,
} from "./operatorGuard";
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

/** The one word the operator reads at the end of a run (the first line of the report, and the audit reason). */
export type PrepareKeyOutcome =
    | "CREATED"
    | "EXISTS"
    | "WOULD_CREATE"
    | "READ_FAILED"
    | "DUPLICATE"
    | "QUARANTINED"
    | "LEGACY_MIGRATE_REQUIRED"
    | "BURNED_ID"
    | "ID_HELD_BY_OTHER_KEY"
    | "NO_CREATE_RIGHT"
    | "COULD_NOT_VERIFY"
    | "REFUSED"
    | "FAILED";

export interface PrepareKeyRun {
    request: OperatorRunRequest;
    /** The URL the DHIS2 client is configured with, checked against --target and --expected-host. */
    actualUrl: string;
    input: { module: string; orgUnit: string; period: string };
    asOf: AsOf;
    now: Date;
    /** The direct Tracker repository: the setting `dataSubmissionsStore` is never consulted. */
    repository: GlassDataSubmissionProgramRepository;
    /** Read-only here: only its `getSpecificDataSubmission` is used, to see a DataStore copy of the key. */
    legacy: GlassDataSubmissionsRepository;
    readModules: () => Promise<GlassModule[]>;
    /** The operator states that the legacy freeze gate holds (`LEGACY_FREEZE_GATE`): required with --execute. */
    legacyFrozen: boolean;
    /** Called once, after the target, host and request are checked and before the first read of the key. */
    beforeReads?: () => Promise<void>;
    confirm: ConfirmationReader;
    secrets: string[];
    auditDir?: string;
    log?: (line: string) => void;
}

export interface PrepareKeyResult {
    outcome: PrepareKeyOutcome;
    exitCode: number;
    audit?: OperatorAudit;
}

type PlannedKey = { request: PrepareKeyRequest; candidate: GlassDataSubmission; classification: KeyClassification };

function readerOf(run: PrepareKeyRun): KeyReader {
    return {
        readProgram: request => run.repository.readKey(request).toPromise(),
        readLegacy: request =>
            run.legacy.getSpecificDataSubmission(request.module, request.orgUnit, request.period).toPromise(),
        readDerived: request => run.repository.readDerivedUid(request).toPromise(),
    };
}

/**
 * Dry run by default and GET only. With `--execute` a POST is made only when the key is stored nowhere (NEW): in the
 * program, in the legacy DataStore copy, or at the derived uid, deleted entities included. A guard refusal (wrong target
 * or host, bad request) throws OperatorGuardError before any request.
 */
export async function runPrepareKey(run: PrepareKeyRun): Promise<PrepareKeyResult> {
    const log = run.log ?? console.log;
    const operator = resolveOperatorRun(run.request, run.actualUrl);
    requireLegacyFreezeGate(operator.mode === "execute", run.legacyFrozen, log);
    await run.beforeReads?.();
    const request = checkPrepareKeyRequest(run.input, await run.readModules(), run.asOf);
    const key = dataSubmissionKey(request);

    let classification: KeyClassification;
    try {
        classification = await classifyKey(readerOf(run), request);
    } catch (error) {
        if (!(error instanceof KeyReadFailed)) throw error;
        log(`${error.message}. Nothing was changed and the other places were not used to fill the gap.`);
        return { outcome: "READ_FAILED", exitCode: GUARD_REFUSED_EXIT_CODE };
    }
    log(describeClassification(classification, request));

    const planned: PlannedKey = { request, candidate: newSubmissionCandidate(request, run.now), classification };
    const creates = classification.kind === "NEW";
    if (run.request.execute === true && !creates) log("--execute is ignored: there is nothing to create for this key.");
    let created: PreparedCreate | undefined;

    const { audit } = await runGuardedOperation<PlannedKey>({
        // Only a NEW key may reach the execute path; for anything else --execute would have nothing to do.
        request: { ...run.request, execute: run.request.execute === true && creates },
        actualUrl: run.actualUrl,
        buildPlan: async () =>
            buildOperatorPlan<PlannedKey>({
                operation: "prepare-submission-key",
                objectType: "submission key",
                ownershipBasis:
                    "a submission is keyed by module, org unit and period; nothing is stored under this key, at its " +
                    "derived id or in the legacy DataStore copy, and the id is the one derived from the key",
                scope: { module: request.module, orgUnit: request.orgUnit, period: request.period },
                // An existing key is a no-op: no object, so there is nothing to confirm on PROD.
                items: classification.kind === "EXISTS" ? [] : [planned],
                describe: item => dataSubmissionKey(item.request),
                checkOwnership: item =>
                    item.classification.kind === "NEW"
                        ? { owned: true }
                        : { owned: false, reason: describeClassification(item.classification, item.request) },
                concurrency: 1,
            }),
        policy: { maxObjects: 1, maxConcurrency: 1, requiredScope: ["module", "orgUnit", "period"] },
        apply: async item => {
            created = await run.repository.createPrepared(item.candidate).toPromise();
            if (created.result !== "CREATED" && created.result !== "EXISTS")
                throw new Error("reason" in created ? `${created.result}: ${created.reason}` : `${created.result}`);
        },
        // After a create: read the exact derived uid and the key back and compare them with what was meant.
        verify: async () =>
            checkPrepared(
                await run.repository.readDerivedUid(request).toPromise(),
                await run.repository.readKey(request).toPromise(),
                request
            ),
        confirm: run.confirm,
        secrets: run.secrets,
        auditDir: run.auditDir,
        log,
    });

    const outcome = outcomeOf(classification, created, audit);
    log(`Outcome: ${outcome} for ${key}`);
    if (audit.mode === "execute") log(READINESS_AFTER_PREPARATION);
    return { outcome, exitCode: exitCodeFor(audit), audit };
}

function outcomeOf(
    classification: KeyClassification,
    created: PreparedCreate | undefined,
    audit: OperatorAudit
): PrepareKeyOutcome {
    if (classification.kind !== "NEW") return classification.kind;
    if (audit.mode === "dry-run") return "WOULD_CREATE";
    if (audit.outcome === "REFUSED") return "REFUSED";
    if (!created) return "FAILED";
    // A create that was confirmed by its own read-back but failed the command's second check is not confirmed.
    if (audit.outcome === "FAILED" && (created.result === "CREATED" || created.result === "EXISTS"))
        return "COULD_NOT_VERIFY";
    return created.result === "NOT_SAVED" ? "FAILED" : created.result;
}
