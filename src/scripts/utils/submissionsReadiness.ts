import crypto from "node:crypto";
import _ from "lodash";
import { GlassModule } from "../../domain/entities/GlassModule";
import {
    AsOf,
    expectedHistoryPeriods,
    hasHistoryPage,
    historyRuleFromModule,
    openPeriod,
} from "../../domain/utils/historyPeriods";
import { ProgramSnapshot, SnapshotEntity } from "../../data/repositories/GlassDataSubmissionProgramRepository";
import {
    dataSubmissionKey,
    dataSubmissionsProgramIds,
    parseDataSubmissionKey,
} from "../../data/repositories/utils/dataSubmissionsProgram";
import { submissionEntityId } from "../../data/repositories/utils/submissionId";

/*
 * `yarn submissions-readiness`: is the Tracker submissions program ready to become the store of record (owner decision
 * D3, 7 Dec 2026)? This file is the part that needs no DHIS2 and has NO WRITE PATH: it takes what was read and says,
 * key by key, what it is. A read that is missing, failed or moved is never "nothing there": it makes the answer NO.
 * The key, the id, the period range and the parser verdicts are the app's own functions.
 */

// 2: `current` is the open period only (owner decision 2, 7 Dec 2026); later periods are `future`.
export const READINESS_SCHEMA = "glass-submissions-readiness/3";

export class ReadinessInputError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "ReadinessInputError";
    }
}

/** One (country org unit, module) pair with an ACTIVE enrolment, as read from the enrolment program. */
export type ActivePair = { orgUnit: string; module: string };

export type LegacyRecord = { id: string; module: string; orgUnit: string; period: string };

/**
 * What the server's answer for the legacy list proves (owner decision 4 and its evidence rule). A 404 is the absence
 * of the key, which decision 4 treats as no legacy records; it is NOT a server that said "the list is empty", and an
 * account the key is hidden from may get the same 404. Only an HTTP 200 with `[]` is a confirmed empty list.
 */
export type LegacyEvidence = "CONFIRMED_EMPTY_LIST" | "LEGACY_KEY_ABSENT_404" | "RECORDS";

const absentKeyAnswers = new WeakSet<LegacyRecord[]>();

/** The empty list a 404 stands for, marked so that its evidence is never reported as a confirmed empty list. */
export function legacyKeyAbsent(): LegacyRecord[] {
    const none: LegacyRecord[] = [];
    absentKeyAnswers.add(none);
    return none;
}

export function legacyEvidenceOf(list: LegacyRecord[]): LegacyEvidence {
    if (absentKeyAnswers.has(list)) return "LEGACY_KEY_ABSENT_404";
    return list.length === 0 ? "CONFIRMED_EMPTY_LIST" : "RECORDS";
}

/** The weakest answer of the reads: one absent key (404) among them makes the whole legacy evidence a 404. */
export function weakestLegacyEvidence(lists: (LegacyRecord[] | undefined)[]): LegacyEvidence | undefined {
    const known = lists.filter((list): list is LegacyRecord[] => list !== undefined).map(legacyEvidenceOf);
    if (known.length === 0) return undefined;
    return known.includes("LEGACY_KEY_ABSENT_404")
        ? "LEGACY_KEY_ABSENT_404"
        : known.includes("RECORDS")
        ? "RECORDS"
        : "CONFIRMED_EMPTY_LIST";
}

export const LEGACY_EVIDENCE_TEXT: Record<Exclude<LegacyEvidence, "RECORDS">, string> = {
    CONFIRMED_EMPTY_LIST: "CONFIRMED_EMPTY_LIST: HTTP 200 with an empty list []",
    LEGACY_KEY_ABSENT_404:
        "LEGACY_KEY_ABSENT_404: the key answered 404 (absent); treated as no legacy records by owner decision 4, " +
        "NOT a confirmed empty list; a permission-filtered 404 cannot be told from an absent key, so READY stays NO " +
        "and no bulk preparation is allowed until a read answers HTTP 200",
};

export type UploadRecord = { id: string; submissionId: string; module: string; orgUnit: string; period: string };

export type UniverseKey = {
    key: string;
    module: string;
    moduleName: string;
    orgUnit: string;
    period: string;
    /** The as-of dates on which the History page shows this period. */
    asOfs: string[];
    /** The open period (`openPeriod`, the app's own rule) on at least one as-of date: it gates the switch. */
    current: boolean;
    /**
     * After the open period on every as-of date that shows it (the running year of a module that populates it): not
     * open yet, so it never blocks the switch; it is listed apart and may still be prepared with `--scope current`.
     */
    future: boolean;
};

/**
 * Every ACTIVE (org unit, module) pair times the periods the module's History page shows on each as-of date. A module
 * with no History page (EAR) has no submissions. `current` is exactly the open period of the app (`openPeriod`: the
 * previous year or quarter) on some as-of date; a later period the History page can show (the running year of a module
 * that populates it) is `future`, and an earlier one is history.
 */
export function buildUniverse(
    modules: GlassModule[],
    pairs: ActivePair[],
    asOfs: { date: string; asOf: AsOf }[]
): UniverseKey[] {
    if (modules.length === 0) throw new ReadinessInputError("No modules were read: the universe cannot be built.");
    if (pairs.length === 0)
        throw new ReadinessInputError("No active enrolments were read: an empty universe is never ready.");
    const byId = new Map(modules.map(item => [item.id, item]));
    const found = new Map<string, UniverseKey>();

    for (const pair of pairs) {
        const glassModule = byId.get(pair.module);
        if (!glassModule)
            throw new ReadinessInputError(
                `An active enrolment names module ${pair.module}, which is not in glass/modules.`
            );
        if (!hasHistoryPage(glassModule.name)) continue;
        const rule = historyRuleFromModule(glassModule);
        for (const { date, asOf } of asOfs) {
            const open = openPeriod(glassModule.dataSubmissionPeriod, asOf);
            for (const period of expectedHistoryPeriods(rule, asOf)) {
                const key = dataSubmissionKey({ module: glassModule.id, orgUnit: pair.orgUnit, period });
                const previous = found.get(key);
                const current = (previous?.current ?? false) || period === open;
                found.set(key, {
                    key,
                    module: glassModule.id,
                    moduleName: glassModule.name,
                    orgUnit: pair.orgUnit,
                    period,
                    asOfs: _.uniq([...(previous?.asOfs ?? []), date]),
                    current,
                    // Periods of one module compare as text (YYYY or YYYYQn); a later as-of date can make it open.
                    future: !current && period > open && (previous?.future ?? true),
                });
            }
        }
    }
    if (found.size === 0) throw new ReadinessInputError("The universe has no keys: nothing can be ready.");
    // Newest period first, as the History page lists them.
    return _.orderBy([...found.values()], ["moduleName", "orgUnit", "period"], ["asc", "asc", "desc"]);
}

export type KeyClass =
    | "READY"
    | "MISSING"
    | "LEGACY_ONLY"
    | "DUPLICATE"
    | "BURNED_ID"
    | "KEY_MISMATCH"
    | "WRONG_OU"
    | "UNREADABLE"
    | "UNEXPECTED_STAGE";

/** The classes C5 of the owner's gate counts: anything stored or burned that is not simply READY, MISSING or LEGACY_ONLY. */
export const UNRESOLVED_CLASSES: KeyClass[] = [
    "DUPLICATE",
    "BURNED_ID",
    "KEY_MISMATCH",
    "WRONG_OU",
    "UNREADABLE",
    "UNEXPECTED_STAGE",
];

export type KeyRow = UniverseKey & {
    class: KeyClass;
    reason: string;
    /** The id a READY submission must have: the DataStore id of a migrated key, otherwise the one derived from the key. */
    expectedId: string;
    entityId: string;
    /** MISSING, stored nowhere (not legacy, not burned): the only keys a bulk preparation may create. */
    prepareCandidate: boolean;
};

export type ExtraRow = { key: string; entityId: string; class: KeyClass | "OUT_OF_UNIVERSE"; reason: string };

function classifyOne(
    item: UniverseKey,
    entities: SnapshotEntity[],
    legacyId: string | undefined,
    deleted: Set<string>
): Pick<KeyRow, "class" | "reason" | "entityId" | "expectedId"> {
    const derivedId = submissionEntityId(item.key);
    const expectedId = legacyId ?? derivedId;
    const done = (cls: KeyClass, reason: string, entityId = "") => ({ class: cls, reason, entityId, expectedId });

    if (entities.length > 1)
        return done("DUPLICATE", `${entities.length} entities hold this key: ${entities.map(e => e.id).join(", ")}`);
    const [entity] = entities;
    if (!entity) {
        if (deleted.has(expectedId) || deleted.has(derivedId))
            return done("BURNED_ID", "the id of this key was deleted and can never be used again");
        return legacyId
            ? done("LEGACY_ONLY", `only in the DataStore as ${legacyId}`)
            : done("MISSING", "stored nowhere");
    }
    if (entity.orgUnit !== item.orgUnit)
        return done("WRONG_OU", `registered in ${entity.orgUnit ?? "(none)"}`, entity.id);
    if (entity.type !== dataSubmissionsProgramIds.trackedEntityType)
        return done("UNREADABLE", `entity type ${entity.type ?? "(none)"}`, entity.id);
    if (entity.enrollmentCount > 1)
        return done("DUPLICATE", `${entity.enrollmentCount} enrolments in the program`, entity.id);
    if (entity.enrollmentCount < 1) return done("UNREADABLE", "no enrolment in the program", entity.id);
    if (entity.id !== expectedId)
        return done("KEY_MISMATCH", `stored as ${entity.id}, expected ${expectedId}`, entity.id);
    if (entity.problem) return done("UNREADABLE", entity.problem, entity.id);
    if (entity.blocked) return done("UNREADABLE", `blocked, needs a WHO repair: ${entity.blocked}`, entity.id);
    if (entity.unknownStageEvents > 0)
        return done("UNEXPECTED_STAGE", `${entity.unknownStageEvents} event(s) of an unknown stage`, entity.id);
    return done("READY", "", entity.id);
}

/**
 * Each universe key against what the program holds and what the DataStore still holds. Stored entities and legacy
 * records outside the universe are listed apart, but an unreadable stored entity, and a legacy record that is not READY
 * in the program, still count (a country may have it open on a page the universe does not show).
 */
export function classifyKeys(
    universe: UniverseKey[],
    snapshot: ProgramSnapshot,
    legacy: LegacyRecord[]
): { rows: KeyRow[]; extras: ExtraRow[] } {
    const byKey = _.groupBy(
        snapshot.entities.filter(entity => entity.key),
        entity => entity.key
    );
    const legacyByKey = new Map(legacy.map(item => [dataSubmissionKey(item), item.id]));
    const deleted = new Set(snapshot.deletedIds);

    const rows = universe.map((item): KeyRow => {
        const result = classifyOne(item, byKey[item.key] ?? [], legacyByKey.get(item.key), deleted);
        return { ...item, ...result, prepareCandidate: result.class === "MISSING" };
    });

    const inUniverse = new Set(universe.map(item => item.key));
    const extras: ExtraRow[] = [];
    for (const [key, entities] of Object.entries(byKey)) {
        if (inUniverse.has(key)) continue;
        const parts = parseDataSubmissionKey(key);
        const probe = parts
            ? classifyOne(
                  { key, ...parts, moduleName: "", asOfs: [], current: false, future: false },
                  entities,
                  legacyByKey.get(key),
                  deleted
              )
            : {
                  class: "UNREADABLE" as KeyClass,
                  reason: `the key "${key}" cannot be read`,
                  entityId: entities[0]?.id ?? "",
              };
        extras.push({
            key,
            entityId: probe.entityId,
            class: probe.class === "READY" ? "OUT_OF_UNIVERSE" : probe.class,
            reason: probe.reason,
        });
    }
    // Stored but with no key at all: nothing can match it, so nothing can trust it.
    for (const entity of snapshot.entities.filter(item => !item.key))
        extras.push({ key: "", entityId: entity.id, class: "UNREADABLE", reason: entity.problem ?? "no key" });
    // A DataStore record outside the universe that is not READY in the program is still a legacy-only submission.
    for (const item of legacy) {
        const key = dataSubmissionKey(item);
        if (inUniverse.has(key)) continue;
        const ready =
            (byKey[key] ?? []).length === 1 &&
            classifyOne(
                {
                    key,
                    module: item.module,
                    moduleName: "",
                    orgUnit: item.orgUnit,
                    period: item.period,
                    asOfs: [],
                    current: false,
                    future: false,
                },
                byKey[key] ?? [],
                item.id,
                deleted
            ).class === "READY";
        if (!ready)
            extras.push({
                key,
                entityId: item.id,
                class: "LEGACY_ONLY",
                reason: "in the DataStore, outside the History window, not READY in the program",
            });
    }
    return { rows, extras: _.sortBy(extras, item => item.key) };
}

// ---- Upload links --------------------------------------------------------------------------------------------------

export type LinkState = "LINKED" | "BROKEN" | "UNLINKED";

export type UploadLink = UploadRecord & { state: LinkState; reason: string };

/** A submission a link may resolve to: its id and the key parts that must agree with the upload's own. */
export type SubmissionIndex = Map<string, { module: string; orgUnit: string; period: string }>;

/** Index of the READY entities of the program, which is what an upload has to resolve to after the switch. */
export function indexOfReady(rows: KeyRow[], extras: ExtraRow[]): SubmissionIndex {
    const index: SubmissionIndex = new Map();
    for (const row of rows)
        if (row.class === "READY")
            index.set(row.entityId, { module: row.module, orgUnit: row.orgUnit, period: row.period });
    for (const extra of extras) {
        const parts = extra.class === "OUT_OF_UNIVERSE" ? parseDataSubmissionKey(extra.key) : undefined;
        if (parts) index.set(extra.entityId, parts);
    }
    return index;
}

/** The same index built from the DataStore: the baseline captured before a migration. */
export function indexOfLegacy(legacy: LegacyRecord[]): SubmissionIndex {
    return new Map(legacy.map(item => [item.id, { module: item.module, orgUnit: item.orgUnit, period: item.period }]));
}

/**
 * Where every upload points. LINKED: its submission id is in the index with the same module, org unit and period.
 * BROKEN: it names a submission that is not there, or is another module, org unit or period. UNLINKED: it names none.
 */
export function checkUploadLinks(uploads: UploadRecord[], index: SubmissionIndex): UploadLink[] {
    return uploads.map((upload): UploadLink => {
        if (!upload.submissionId) return { ...upload, state: "UNLINKED", reason: "no submission id" };
        const target = index.get(upload.submissionId);
        if (!target) return { ...upload, state: "BROKEN", reason: `submission ${upload.submissionId} is not there` };
        const differs = (["module", "orgUnit", "period"] as const).filter(field => target[field] !== upload[field]);
        return differs.length > 0
            ? {
                  ...upload,
                  state: "BROKEN",
                  reason: `submission ${upload.submissionId} differs in ${differs.join(", ")}`,
              }
            : { ...upload, state: "LINKED", reason: "" };
    });
}

export type LinkSnapshot = {
    schema: typeof LINKS_SCHEMA;
    takenAt: string;
    host: string;
    /** What the uploads were resolved against. */
    source: "legacy" | "tracker";
    total: number;
    linked: number;
    broken: number;
    unlinked: number;
    uploads: UploadLink[];
};

export const LINKS_SCHEMA = "glass-upload-links/1";

export function linkSnapshot(
    takenAt: Date,
    host: string,
    source: LinkSnapshot["source"],
    uploads: UploadLink[]
): LinkSnapshot {
    const count = (state: LinkState) => uploads.filter(item => item.state === state).length;
    return {
        schema: LINKS_SCHEMA,
        takenAt: takenAt.toISOString(),
        host,
        source,
        total: uploads.length,
        linked: count("LINKED"),
        broken: count("BROKEN"),
        unlinked: count("UNLINKED"),
        uploads: _.sortBy(uploads, item => item.id),
    };
}

export type LinkComparison = {
    /** Linked before, not linked after (or gone): the failure the check exists for. */
    newlyBroken: string[];
    /** Broken or unlinked both times. */
    preExisting: string[];
    /** Not linked before, linked after. */
    fixed: string[];
    /** Uploads that exist only before / only after (deleted or made in between). */
    onlyBefore: string[];
    onlyAfter: string[];
};

/** `before` and `after` are snapshots of the same check; only the first has to be older. A different host is refused. */
export function compareUploadLinks(before: LinkSnapshot, after: LinkSnapshot): LinkComparison {
    if (before.schema !== LINKS_SCHEMA || after.schema !== LINKS_SCHEMA)
        throw new ReadinessInputError("A link snapshot has the wrong schema.");
    if (before.host !== after.host)
        throw new ReadinessInputError(`The snapshots are of different instances (${before.host}, ${after.host}).`);
    const was = new Map(before.uploads.map(item => [item.id, item]));
    const now = new Map(after.uploads.map(item => [item.id, item]));
    const result: LinkComparison = { newlyBroken: [], preExisting: [], fixed: [], onlyBefore: [], onlyAfter: [] };
    for (const [id, old] of was) {
        const current = now.get(id);
        if (!current) result.onlyBefore.push(id);
        else if (old.state === "LINKED" && current.state !== "LINKED") result.newlyBroken.push(id);
        else if (old.state !== "LINKED" && current.state === "LINKED") result.fixed.push(id);
        else if (old.state !== "LINKED") result.preExisting.push(id);
    }
    for (const id of now.keys()) if (!was.has(id)) result.onlyAfter.push(id);
    return _.mapValues(result, ids => ids.sort()) as LinkComparison;
}

/**
 * Why a link snapshot cannot serve as the baseline, or undefined. Only the capture run (`--capture-legacy-links`)
 * writes a legacy baseline, from the DataStore list, before the migration; a readiness run writes the same file
 * name from the Tracker program (`source: "tracker"`), after it, and that file must never stand in for the baseline.
 * A baseline is only written after complete reads, so one whose counts do not match its rows, whose rows are not all
 * readable, or that repeats an upload was cut short or edited: it cannot prove that a link was already broken, so the
 * run stops (NOT READY).
 */
export function linkBaselineProblem(snapshot: unknown, now: Date): string | undefined {
    const value = snapshot as Partial<LinkSnapshot> | undefined;
    if (!value || typeof value !== "object") return "it is not a link snapshot";
    if (value.schema !== LINKS_SCHEMA) return `its schema is not ${LINKS_SCHEMA}`;
    if (value.source !== "legacy")
        return `its source is ${JSON.stringify(
            value.source ?? null
        )}, not "legacy": only the pre-migration capture from the DataStore (--capture-legacy-links) is a baseline, never a readiness run's upload-links.json`;
    if (typeof value.host !== "string" || !value.host) return "it names no instance";
    const takenAt = Date.parse(String(value.takenAt));
    if (Number.isNaN(takenAt) || takenAt > now.getTime()) return "its time is not readable or is in the future";
    const uploads = value.uploads;
    if (!Array.isArray(uploads)) return "it has no list of uploads";
    const states: LinkState[] = ["LINKED", "BROKEN", "UNLINKED"];
    if (uploads.some(item => typeof item?.id !== "string" || !item.id || !states.includes(item.state)))
        return "an upload in it has no id or no link state";
    if (new Set(uploads.map(item => item.id)).size !== uploads.length) return "it lists an upload twice";
    const count = (state: LinkState) => uploads.filter(item => item.state === state).length;
    if (
        value.total !== uploads.length ||
        value.linked !== count("LINKED") ||
        value.broken !== count("BROKEN") ||
        value.unlinked !== count("UNLINKED")
    )
        return "its counts do not match its uploads (incomplete or edited)";
    return undefined;
}

/**
 * The uploads a legacy baseline calls BROKEN that are LINKED against the DataStore list read in this run. The list is
 * frozen and the migration does not change it, so a genuine pre-migration capture agrees with it; a snapshot resolved
 * against anything else (a relabelled Tracker result, an edited file with recounted totals) does not.
 */
export function baselineContradictions(
    baseline: LinkSnapshot,
    uploads: UploadRecord[],
    legacy: LegacyRecord[]
): string[] {
    const now = new Map(checkUploadLinks(uploads, indexOfLegacy(legacy)).map(item => [item.id, item.state]));
    return baseline.uploads
        .filter(item => item.state === "BROKEN" && now.get(item.id) === "LINKED")
        .map(item => item.id)
        .sort();
}

export type LinkGate = {
    /** A baseline captured before the migration was given. */
    baseline: boolean;
    /** Not BROKEN in the baseline (linked, unlinked or not there yet), BROKEN or unlinked now: always blocks. */
    newlyBroken: string[];
    /** BROKEN in the baseline and BROKEN now, naming the same submission, and on the owner's list: allowed. */
    preExistingApproved: string[];
    /** The same, but not on the owner's list: blocks. */
    preExistingNotApproved: string[];
    /** BROKEN now with no baseline to show it was already broken: blocks. */
    withoutBaseline: string[];
    /** On the owner's list but not a pre-existing broken link now (repaired, deleted, or never broken): reported. */
    unusedApprovals: string[];
};

/**
 * C4 (owner decision 3): links broken BY the migration are never accepted; a link already broken BEFORE it is accepted
 * only when the owner's signed list names that upload. Telling the two apart needs the baseline captured before the
 * migration; without it every broken link blocks.
 */
export function gateUploadLinks(after: LinkSnapshot, before: LinkSnapshot | undefined, approved: string[]): LinkGate {
    const was = new Map((before?.uploads ?? []).map(item => [item.id, item]));
    const allowed = new Set(approved);
    const gate: LinkGate = {
        baseline: before !== undefined,
        newlyBroken: [],
        preExistingApproved: [],
        preExistingNotApproved: [],
        withoutBaseline: [],
        unusedApprovals: [],
    };
    for (const upload of after.uploads) {
        const old = was.get(upload.id);
        if (!before) {
            if (upload.state === "BROKEN") gate.withoutBaseline.push(upload.id);
        } else if (old?.state === "LINKED") {
            if (upload.state !== "LINKED") gate.newlyBroken.push(upload.id);
        } else if (upload.state === "BROKEN") {
            const unchanged = old?.state === "BROKEN" && old.submissionId === upload.submissionId;
            if (!unchanged) gate.newlyBroken.push(upload.id);
            else if (allowed.has(upload.id)) gate.preExistingApproved.push(upload.id);
            else gate.preExistingNotApproved.push(upload.id);
        }
    }
    const used = new Set(gate.preExistingApproved);
    gate.unusedApprovals = approved.filter(id => !used.has(id));
    return _.mapValues(gate, value => (Array.isArray(value) ? [...value].sort() : value)) as LinkGate;
}

// ---- Owner-approved exceptions -------------------------------------------------------------------------------------

/**
 * The owner-approved list of upload ids whose link was already broken before the migration: one id per line, `#`
 * starts a comment. A blank id cannot occur; an id with spaces in it, or a repeated one, refuses the run.
 */
export function parseAcceptedBrokenLinks(text: string): string[] {
    const ids = text
        .split(/\r?\n/)
        .map(line => line.replace(/#.*$/, "").trim())
        .filter(Boolean);
    for (const id of ids)
        if (/\s/.test(id))
            throw new ReadinessInputError(`"${id}" in the accepted-broken-links file is not one upload id.`);
    if (new Set(ids).size !== ids.length)
        throw new ReadinessInputError("The accepted-broken-links file repeats an upload id.");
    return ids;
}

/**
 * The owner-approved list of older keys that may stay missing: one key per line, `#` starts a comment. It is read from
 * a file the operator names; nothing is built in. A key that is not a key, or that is repeated, refuses the run.
 */
export function parseAcceptedMissing(text: string): string[] {
    const keys = text
        .split(/\r?\n/)
        .map(line => line.replace(/#.*$/, "").trim())
        .filter(Boolean);
    for (const key of keys)
        if (!parseDataSubmissionKey(key))
            throw new ReadinessInputError(`"${key}" in the accepted-missing file is not a submission key.`);
    if (new Set(keys).size !== keys.length) throw new ReadinessInputError("The accepted-missing file repeats a key.");
    return keys;
}

export const sha256 = (text: string) => crypto.createHash("sha256").update(text).digest("hex");

/** A fingerprint of the DataStore list: it changes when any record is added, removed or changed. */
export const legacyMark = (legacy: LegacyRecord[]) =>
    sha256(JSON.stringify(legacy.map(item => [item.id, item.module, item.orgUnit, item.period]).sort()));

// ---- The gate ------------------------------------------------------------------------------------------------------

export type ReadName =
    | "modules"
    | "enrolments"
    | "tracker (start)"
    | "tracker (end)"
    | "legacy (start)"
    | "legacy (end)"
    | "uploads";
export type ReadState = { name: ReadName; status: "complete" | "failed" | "unauthorized"; detail?: string };

/** 0 ready; 10 gate not met (missing, legacy-only or broken links); 20 an unresolved class; 30 the data moved during the run; 3 a read is incomplete; 4 a read was refused. 2 is a refused request. */
export type ReadinessExit = 0 | 10 | 20 | 30 | 3 | 4;

export type Criteria = {
    c1ReadsComplete: boolean;
    c1Stable: boolean;
    /** The legacy list answered HTTP 200: an absent or permission-hidden key (404) is never proof of "no legacy records". */
    c1LegacyAnswered: boolean;
    c2CurrentMissing: string[];
    /** Missing keys after the open period: reported, never a blocker (owner decision 2). */
    c2FutureMissingNotGating: string[];
    c3LegacyOnly: string[];
    /** Every upload whose link is broken now (reported); C4 itself is the three gating lists below. */
    c4BrokenLinks: string[];
    c4Links: LinkGate;
    c5Unresolved: Record<string, string[]>;
    c6HistoricMissing: string[];
    c6NotAccepted: string[];
    c6UnusedExceptions: string[];
};

export type ReadinessReport = {
    schema: typeof READINESS_SCHEMA;
    host: string;
    takenAt: string;
    asOfs: string[];
    reads: ReadState[];
    /** Why nothing was classified (an incomplete or refused read). */
    stopReason?: string;
    stable: boolean | undefined;
    marks: { trackerStart?: string; trackerEnd?: string; legacyStart?: string; legacyEnd?: string };
    acceptedMissingSha256?: string;
    acceptedBrokenLinksSha256?: string;
    /** When the link baseline (before the migration) was taken, if one was given. */
    linksBeforeTakenAt?: string;
    /** The SHA-256 of the baseline file as given: the owner's accepted list is signed against this exact file. */
    linksBeforeSha256?: string;
    /** What the legacy list reads proved. LEGACY_KEY_ABSENT_404 (an absent key, or one hidden from the account) blocks READY and bulk preparation. */
    legacyEvidence?: LegacyEvidence;
    criteria?: Criteria;
    ready: boolean;
    exitCode: ReadinessExit;
    counts: Record<string, number>;
    expectedKeys: number;
    currentKeys: number;
    rows: KeyRow[];
    extras: ExtraRow[];
    links: LinkSnapshot | undefined;
    /** Keys a bulk preparation may create (current scope first); empty unless every read was complete and stable. */
    prepareCandidates: { key: string; scope: "current" | "history" }[];
    contentSha256: string;
};

/** What the report is hashed over: the facts, not the time of day it was formatted. */
export function contentOf(report: Omit<ReadinessReport, "contentSha256">): string {
    return JSON.stringify({
        schema: report.schema,
        host: report.host,
        takenAt: report.takenAt,
        asOfs: report.asOfs,
        ready: report.ready,
        rows: report.rows.map(row => [row.key, row.class, row.entityId, row.current, row.future, row.prepareCandidate]),
        candidates: report.prepareCandidates,
    });
}

/** A bulk preparation scope: the open period and any later one are prepared before a country can upload. */
export const scopeOf = (row: Pick<KeyRow, "current" | "future">): "current" | "history" =>
    row.current || row.future ? "current" : "history";

export interface EvaluationInput {
    host: string;
    takenAt: Date;
    asOfs: string[];
    reads: ReadState[];
    marks: ReadinessReport["marks"];
    universe?: UniverseKey[];
    snapshot?: ProgramSnapshot;
    legacy?: LegacyRecord[];
    uploads?: UploadRecord[];
    acceptedMissing: string[];
    acceptedMissingSha256?: string;
    /** The link snapshot captured before the migration (parsed JSON, checked here). */
    linksBefore?: unknown;
    /** Upload ids the owner accepts as already broken before the migration. */
    acceptedBrokenLinks?: string[];
    acceptedBrokenLinksSha256?: string;
    linksBeforeSha256?: string;
    /** What the legacy reads proved (the weakest of start and end); a 404 never counts as a confirmed answer. */
    legacyEvidence?: LegacyEvidence;
}

const seal = (report: Omit<ReadinessReport, "contentSha256">): ReadinessReport => ({
    ...report,
    contentSha256: sha256(contentOf(report)),
});

/**
 * The owner's gate (D3). Any read that is not complete, or data that moved between the first and the last read, is NO,
 * with no classification at all. Otherwise READY needs: no current key missing, no legacy-only record, no broken upload
 * link, no unresolved class, and every older missing key on the owner's list. Pure: it reads nothing and writes nothing.
 */
export function evaluateReadiness(input: EvaluationInput): ReadinessReport {
    const base = {
        schema: READINESS_SCHEMA,
        host: input.host,
        takenAt: input.takenAt.toISOString(),
        asOfs: input.asOfs,
        reads: input.reads,
        marks: input.marks,
        acceptedMissingSha256: input.acceptedMissingSha256,
        acceptedBrokenLinksSha256: input.acceptedBrokenLinksSha256,
        linksBeforeSha256: input.linksBeforeSha256,
        legacyEvidence: input.legacyEvidence ?? (input.legacy ? legacyEvidenceOf(input.legacy) : undefined),
        counts: {},
        expectedKeys: 0,
        currentKeys: 0,
        rows: [],
        extras: [],
        links: undefined,
        prepareCandidates: [],
    } as const;
    const stopped = (exitCode: 3 | 4 | 30, stopReason: string, stable: boolean | undefined) =>
        seal({
            ...base,
            stable,
            stopReason,
            ready: false,
            exitCode,
            rows: [],
            extras: [],
            counts: {},
            prepareCandidates: [],
        });

    const refused = input.reads.filter(read => read.status === "unauthorized");
    if (refused.length > 0)
        return stopped(
            4,
            `a read was refused: ${refused.map(read => read.name).join(", ")}. Nothing was classified.`,
            undefined
        );
    const failed = input.reads.filter(read => read.status !== "complete");
    if (failed.length > 0 || !input.universe || !input.snapshot || !input.legacy || !input.uploads)
        return stopped(
            3,
            `a read is incomplete: ${
                failed.map(read => `${read.name} (${read.detail ?? "failed"})`).join(", ") || "missing"
            }. Nothing was classified.`,
            undefined
        );

    const acceptedBroken = input.acceptedBrokenLinks ?? [];
    if (acceptedBroken.length > 0 && input.linksBefore === undefined)
        throw new ReadinessInputError(
            "--accepted-broken-links needs --links-before: only the baseline captured before the migration shows a link was already broken."
        );
    const baselineProblem =
        input.linksBefore === undefined ? undefined : linkBaselineProblem(input.linksBefore, input.takenAt);
    if (baselineProblem)
        return stopped(
            3,
            `the link baseline (--links-before) cannot be used: ${baselineProblem}. Nothing was classified.`,
            undefined
        );
    const linksBefore = input.linksBefore as LinkSnapshot | undefined;
    if (linksBefore && linksBefore.host !== input.host)
        throw new ReadinessInputError(`The link baseline is of ${linksBefore.host}, not of ${input.host}.`);

    const stable =
        input.marks.trackerStart !== undefined &&
        input.marks.trackerStart === input.marks.trackerEnd &&
        input.marks.legacyStart !== undefined &&
        input.marks.legacyStart === input.marks.legacyEnd;
    if (!stable)
        return stopped(
            30,
            "the program or the DataStore changed while it was being read. Nothing was classified.",
            false
        );
    const contradicted = linksBefore ? baselineContradictions(linksBefore, input.uploads, input.legacy) : [];
    if (contradicted.length > 0)
        return stopped(
            3,
            `the link baseline (--links-before) is not the DataStore list it claims to be: ${
                contradicted.length
            } upload(s) it calls broken are linked in the DataStore now (${contradicted
                .slice(0, 5)
                .join(
                    ", "
                )}). It is not a pre-migration legacy capture, or the frozen list changed. Nothing was classified.`,
            undefined
        );

    const { rows, extras } = classifyKeys(input.universe, input.snapshot, input.legacy);
    const links = linkSnapshot(
        input.takenAt,
        input.host,
        "tracker",
        checkUploadLinks(input.uploads, indexOfReady(rows, extras))
    );

    const keysOf = (predicate: (row: KeyRow) => boolean) => rows.filter(predicate).map(row => row.key);
    const accepted = new Set(input.acceptedMissing);
    const currentKeys = new Set(keysOf(row => row.current));
    const wrongException = input.acceptedMissing.filter(key => currentKeys.has(key));
    if (wrongException.length > 0)
        throw new ReadinessInputError(
            `The accepted-missing file lists keys of the current period, which can never be accepted: ${wrongException
                .slice(0, 5)
                .join(", ")}`
        );

    const historicMissing = keysOf(row => row.class === "MISSING" && !row.current && !row.future);
    const criteria: Criteria = {
        c1ReadsComplete: true,
        c1Stable: true,
        c1LegacyAnswered: base.legacyEvidence !== "LEGACY_KEY_ABSENT_404",
        c2CurrentMissing: keysOf(row => row.class === "MISSING" && row.current),
        c2FutureMissingNotGating: keysOf(row => row.class === "MISSING" && row.future),
        c3LegacyOnly: [
            ...keysOf(row => row.class === "LEGACY_ONLY"),
            ...extras.filter(item => item.class === "LEGACY_ONLY").map(item => item.key),
        ],
        c4BrokenLinks: links.uploads.filter(item => item.state === "BROKEN").map(item => item.id),
        c4Links: gateUploadLinks(links, linksBefore, acceptedBroken),
        c5Unresolved: Object.fromEntries(
            UNRESOLVED_CLASSES.map(cls => [
                cls,
                [
                    ...keysOf(row => row.class === cls),
                    ...extras.filter(item => item.class === cls).map(item => item.key || item.entityId),
                ],
            ])
        ),
        c6HistoricMissing: historicMissing,
        c6NotAccepted: historicMissing.filter(key => !accepted.has(key)),
        c6UnusedExceptions: input.acceptedMissing.filter(key => !historicMissing.includes(key)),
    };

    const unresolved = Object.values(criteria.c5Unresolved).some(list => list.length > 0);
    const gateMet =
        criteria.c1LegacyAnswered &&
        criteria.c2CurrentMissing.length === 0 &&
        criteria.c3LegacyOnly.length === 0 &&
        criteria.c4Links.newlyBroken.length === 0 &&
        criteria.c4Links.preExistingNotApproved.length === 0 &&
        criteria.c4Links.withoutBaseline.length === 0 &&
        !unresolved &&
        criteria.c6NotAccepted.length === 0;
    const exitCode: ReadinessExit = gateMet ? 0 : unresolved ? 20 : 10;

    const counts = _.countBy(rows, row => row.class);
    return seal({
        ...base,
        stable: true,
        linksBeforeTakenAt: linksBefore?.takenAt,
        criteria,
        ready: gateMet,
        exitCode,
        counts,
        expectedKeys: rows.length,
        currentKeys: currentKeys.size,
        rows,
        extras,
        links,
        prepareCandidates: criteria.c1LegacyAnswered
            ? rows.filter(row => row.prepareCandidate).map(row => ({ key: row.key, scope: scopeOf(row) }))
            : [],
    });
}

// ---- Output --------------------------------------------------------------------------------------------------------

export function summaryText(report: ReadinessReport): string {
    const lines = [
        `Tracker submissions readiness (read only, nothing was written)`,
        `host: ${report.host}`,
        `taken: ${report.takenAt}`,
        `as-of dates: ${report.asOfs.join(", ")}`,
        ...report.reads.map(read => `read ${read.name}: ${read.status}${read.detail ? ` (${read.detail})` : ""}`),
    ];
    if (report.stopReason) lines.push(`STOPPED: ${report.stopReason}`);
    else if (report.criteria) {
        const c = report.criteria;
        lines.push(
            `expected keys: ${report.expectedKeys} (current period: ${report.currentKeys})`,
            `classes: ${Object.entries(report.counts)
                .map(([cls, n]) => `${cls}=${n}`)
                .join(" ")}`,
            `C1 reads complete and stable: yes`,
            `C1 legacy list evidence: ${report.legacyEvidence ?? "none"}${
                c.c1LegacyAnswered ? "" : " (NOT an HTTP 200 answer: blocks READY and bulk preparation)"
            }`,
            `C2 current-period missing: ${c.c2CurrentMissing.length} (after the open period, not gating: ${c.c2FutureMissingNotGating.length})`,
            `C3 legacy-only: ${c.c3LegacyOnly.length}`,
            `C4 broken upload links: ${c.c4BrokenLinks.length} (uploads ${report.links?.total}, linked ${report.links?.linked}, unlinked ${report.links?.unlinked})`,
            c.c4Links.baseline
                ? `C4 against the legacy baseline of ${report.linksBeforeTakenAt} (sha256 ${report.linksBeforeSha256}): newly broken ${c.c4Links.newlyBroken.length}, already broken and approved ${c.c4Links.preExistingApproved.length}, already broken NOT approved ${c.c4Links.preExistingNotApproved.length}, approvals not used ${c.c4Links.unusedApprovals.length}`
                : `C4 without a baseline (--links-before): every broken link blocks (${c.c4Links.withoutBaseline.length})`,
            ...Object.entries(c.c5Unresolved).map(([cls, list]) => `C5 ${cls}: ${list.length}`),
            `C6 older missing: ${c.c6HistoricMissing.length}, not on the accepted list: ${c.c6NotAccepted.length}, listed but not missing: ${c.c6UnusedExceptions.length}`,
            `extras outside the universe: ${report.extras.length}`,
            `keys a bulk preparation may create: ${report.prepareCandidates.length}`
        );
    }
    lines.push(
        `exit code: ${report.exitCode}`,
        `READY FOR SWITCH: ${report.ready ? "YES" : "NO"}`,
        `content sha256: ${report.contentSha256}`
    );
    return lines.join("\n") + "\n";
}

const csvCell = (value: string | boolean) =>
    /[",\n]/.test(String(value)) ? `"${String(value).replace(/"/g, '""')}"` : String(value);

/** The exact key list: every expected key with its class, then the extras. */
export function keysCsv(report: ReadinessReport): string {
    const head = "key,module,org_unit,period,current,future,class,reason,entity_id,expected_id,prepare_candidate,as_of";
    const rows = report.rows.map(row =>
        [
            row.key,
            row.moduleName,
            row.orgUnit,
            row.period,
            row.current,
            row.future,
            row.class,
            row.reason,
            row.entityId,
            row.expectedId,
            row.prepareCandidate,
            row.asOfs.join(" "),
        ]
            .map(csvCell)
            .join(",")
    );
    const extras = report.extras.map(extra =>
        [extra.key, "", "", "", "", "", extra.class, extra.reason, extra.entityId, "", false, ""].map(csvCell).join(",")
    );
    return [head, ...rows, ...extras].join("\n") + "\n";
}
