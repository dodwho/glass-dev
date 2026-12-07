import { GlassDataSubmission } from "../../domain/entities/GlassDataSubmission";
import { GlassModule } from "../../domain/entities/GlassModule";
import { AsOf, expectedHistoryPeriods, hasHistoryPage, historyRuleFromModule } from "../../domain/utils/historyPeriods";
import { DerivedRead, KeyRead } from "../../data/repositories/GlassDataSubmissionProgramRepository";
import { dataSubmissionKey } from "../../data/repositories/utils/dataSubmissionsProgram";
import { submissionEntityId } from "../../data/repositories/utils/submissionId";
import { OperatorGuardError } from "./operatorGuard";

/*
 * `yarn submissions-prepare-key`: prepare ONE Tracker submission (module, org unit, period) so a page load never has to
 * create it (decision 7 Dec 2026). This file is the part that needs no DHIS2: what the key is, whether the request is
 * allowed, what the three reads mean, and whether the stored result is the one that was meant. The key, the id and the
 * period range are the app's own functions (`dataSubmissionKey`, `submissionEntityId`, `expectedHistoryPeriods`).
 */

const DHIS2_UID = /^[A-Za-z][A-Za-z0-9]{10}$/;
const YEARLY_PERIOD = /^\d{4}$/;
const QUARTERLY_PERIOD = /^\d{4}Q[1-4]$/;

export type PrepareKeyRequest = Pick<GlassDataSubmission, "module" | "orgUnit" | "period">;

/** The module the operator named (its id or its name), and the key parts the app stores under. Refuses, never guesses. */
export function checkPrepareKeyRequest(
    input: { module: string; orgUnit: string; period: string },
    modules: GlassModule[],
    asOf: AsOf
): PrepareKeyRequest {
    const matches = modules.filter(item => item.id === input.module || item.name === input.module);
    if (matches.length === 0) throw new OperatorGuardError(`No module has the id or name "${input.module}".`);
    const [glassModule, ...others] = matches;
    if (!glassModule || others.length > 0)
        throw new OperatorGuardError(`"${input.module}" names more than one module: give its id.`);

    if (!hasHistoryPage(glassModule.name))
        throw new OperatorGuardError(`${glassModule.name} has no History page and no prepared submissions.`);
    if (!DHIS2_UID.test(input.orgUnit))
        throw new OperatorGuardError(`--org-unit "${input.orgUnit}" is not an org unit id (11 characters).`);
    const periodShape = glassModule.dataSubmissionPeriod === "QUARTERLY" ? QUARTERLY_PERIOD : YEARLY_PERIOD;
    if (!periodShape.test(input.period))
        throw new OperatorGuardError(
            `--period "${input.period}" is not a ${glassModule.dataSubmissionPeriod.toLowerCase()} period of ${
                glassModule.name
            }.`
        );

    let allowed: string[];
    try {
        allowed = expectedHistoryPeriods(historyRuleFromModule(glassModule), asOf);
    } catch (error) {
        throw new OperatorGuardError(error instanceof Error ? error.message : String(error));
    }
    if (!allowed.includes(input.period))
        throw new OperatorGuardError(
            `OUT_OF_RANGE: ${input.period} is not one of the ${glassModule.name} periods of the History page on ` +
                `${asOf.year}-${String(asOf.month).padStart(2, "0")} (${allowed[allowed.length - 1] ?? "none"} to ${
                    allowed[0] ?? "none"
                }). Nothing was read.`
        );

    return { module: glassModule.id, orgUnit: input.orgUnit, period: input.period };
}

/** Where a read failed. A failed or unauthorized read is never "missing": the run stops and says which source. */
export class KeyReadFailed extends Error {
    constructor(readonly source: string, detail: string) {
        super(`READ_FAILED: could not read ${source}: ${detail}`);
        this.name = "KeyReadFailed";
    }
}

/** The three reads, each GET only. They reject when the server could not answer; they never return "nothing" for that. */
export interface KeyReader {
    readProgram(request: PrepareKeyRequest): Promise<KeyRead>;
    /** The DataStore copy of the key (`glass/data-submissions`): every entry for the key. */
    readLegacy(request: PrepareKeyRequest): Promise<GlassDataSubmission[]>;
    readDerived(request: PrepareKeyRequest): Promise<DerivedRead>;
}

export type KeyClassification =
    /** Stored in the program under `id` (not necessarily the derived uid: a migrated key keeps its own). No-op. */
    | { kind: "EXISTS"; id: string }
    | { kind: "DUPLICATE"; ids: string[] }
    | { kind: "QUARANTINED"; reason: string }
    /** Only in the DataStore copy: the migration command keeps its id, history and upload links. Never created here. */
    | { kind: "LEGACY_MIGRATE_REQUIRED"; ids: string[]; historyLength: number }
    /** The derived uid was deleted: DHIS2 never lets it be used again (E1114). No replacement id, ever. */
    | { kind: "BURNED_ID"; id: string }
    | { kind: "ID_HELD_BY_OTHER_KEY"; id: string; reason: string }
    /** Found in none of the three places: the only classification a create may act on. */
    | { kind: "NEW"; id: string };

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function read<T>(source: string, run: () => Promise<T>): Promise<T> {
    try {
        return await run();
    } catch (error) {
        throw new KeyReadFailed(source, errorText(error));
    }
}

/**
 * The reads in order, stopping at the first that decides: the program, then the DataStore copy, then the derived uid
 * with deleted entities. A read that fails throws `KeyReadFailed` and the later reads are not used to fill the gap.
 */
export async function classifyKey(reader: KeyReader, request: PrepareKeyRequest): Promise<KeyClassification> {
    const id = submissionEntityId(dataSubmissionKey(request));

    const program = await read("the submissions program", () => reader.readProgram(request));
    if (program.kind === "EXISTS") return { kind: "EXISTS", id: program.submission.id };
    if (program.kind === "DUPLICATE") return { kind: "DUPLICATE", ids: program.ids };
    if (program.kind === "QUARANTINED") return { kind: "QUARANTINED", reason: program.reason };

    const legacy = await read("the legacy DataStore copy (glass/data-submissions)", () => reader.readLegacy(request));
    if (legacy.length > 0)
        return {
            kind: "LEGACY_MIGRATE_REQUIRED",
            ids: legacy.map(item => item.id),
            historyLength: Math.max(...legacy.map(item => item.statusHistory?.length ?? 0)),
        };

    const derived = await read(`the derived id ${id} (deleted entities included)`, () => reader.readDerived(request));
    if (derived.kind === "DELETED") return { kind: "BURNED_ID", id };
    if (derived.kind === "LIVE")
        // The entity is there and is this key's: the search by key lagged or missed it. Nothing to create either way.
        return derived.outcome.result === "SAVED"
            ? { kind: "EXISTS", id }
            : { kind: "ID_HELD_BY_OTHER_KEY", id, reason: derived.outcome.reason };
    return { kind: "NEW", id };
}

/** The candidate a create sends: a new submission with the one NOT_COMPLETED history entry. `now` is passed in. */
export function newSubmissionCandidate(request: PrepareKeyRequest, now: Date): GlassDataSubmission {
    return {
        id: submissionEntityId(dataSubmissionKey(request)),
        ...request,
        status: "NOT_COMPLETED",
        statusHistory: [{ to: "NOT_COMPLETED", changedAt: now.toISOString() }],
    };
}

/**
 * After a create: the entity at the derived uid is the right one (id, type, org unit, key, one enrolment, a country
 * stage event: `verifyStoredEntity`, read as `derived`) and the key reads back as exactly that submission with one
 * NOT_COMPLETED history entry. A problem in words, or undefined.
 */
export function checkPrepared(derived: DerivedRead, byKey: KeyRead, request: PrepareKeyRequest): string | undefined {
    const id = submissionEntityId(dataSubmissionKey(request));
    if (derived.kind !== "LIVE") return `nothing live is stored at ${id}`;
    if (derived.outcome.result !== "SAVED")
        return derived.outcome.result === "COULD_NOT_VERIFY" ? derived.outcome.reason : `no tracked entity ${id}`;
    if (byKey.kind !== "EXISTS") return `reading the key gave ${byKey.kind}, not one submission`;
    if (byKey.submission.id !== id) return `the key holds ${byKey.submission.id}, not ${id}`;
    const history = byKey.submission.statusHistory;
    if (history.length !== 1 || history[0]?.to !== "NOT_COMPLETED")
        return `its history is ${history.map(change => change.to).join(" > ") || "empty"}, not one NOT_COMPLETED entry`;
    return undefined;
}

/** The outcome word the operator reads, from what the classification allows. */
export function describeClassification(classification: KeyClassification, request: PrepareKeyRequest): string {
    const key = dataSubmissionKey(request);
    switch (classification.kind) {
        case "EXISTS":
            return `EXISTS: ${key} is already stored as ${classification.id}. Nothing to do.`;
        case "DUPLICATE":
            return `DUPLICATE: ${key} is stored ${classification.ids.length} times (${classification.ids.join(
                ", "
            )}). Resolve the duplicates first; nothing is created.`;
        case "QUARANTINED":
            return `QUARANTINED: ${key} has a stored entity that cannot be trusted: ${classification.reason}`;
        case "LEGACY_MIGRATE_REQUIRED":
            return (
                `LEGACY_MIGRATE_REQUIRED: ${key} exists only in the DataStore as ${classification.ids.join(", ")} ` +
                `(${classification.historyLength} status change(s)). Run yarn migrate-submissions-to-program for it; ` +
                `creating it here would give it a new id and orphan its uploads.`
            );
        case "BURNED_ID":
            return `BURNED_ID: the id ${classification.id} derived from ${key} was deleted earlier and cannot be used again (E1114). No replacement id is made.`;
        case "ID_HELD_BY_OTHER_KEY":
            return `ID_HELD_BY_OTHER_KEY: the id ${classification.id} derived from ${key} is held by another entity${
                classification.reason ? `: ${classification.reason}` : ""
            }. Nothing is created.`;
        case "NEW":
            return `NEW: ${key} is stored nowhere. WOULD_CREATE as ${classification.id}.`;
    }
}
