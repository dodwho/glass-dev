import _ from "lodash";
import { D2TrackedEntityInstanceToPost } from "@eyeseetea/d2-api/api/trackerTrackedEntities";
import { D2TrackerEventToPost } from "../../../types/d2-api";
import {
    DataSubmissionStatusTypes,
    GlassDataSubmission,
    isEditModeStatus,
    StatusChangedBy,
    StatusHistoryType,
} from "../../../domain/entities/GlassDataSubmission";
import {
    AMC_MODULE_ID,
    AMR_FUNGAL_MODULE_ID,
    AMR_INDIVIDUAL_MODULE_ID,
    AMR_MODULE_ID,
    EGASP_MODULE_ID,
} from "../../../domain/entities/GlassMetadataReferences";
import { generateUid } from "../../../utils/uid";

/**
 * The submissions tracker program (roadmap SUB-1, built on DEV 6 Nov 2026; the metadata sync keeps the ids on PREPROD
 * and PROD). One tracked entity and one enrolment per submission, keyed `module|orgUnit|period`; one event per status
 * change: the country stage for changes made in GLASS, the WHO decision stage for decisions made in d2-reports.
 * The migration (SUB-4) writes with these functions and the program adapter (SUB-3) reads with them.
 */
export const dataSubmissionsProgramIds = {
    program: "tYrldPT7GdM",
    trackedEntityType: "Z9UxMI2luNS",
    keyAttribute: "BnPCDGNd65z",
    countryStage: "cwfWfm0n6I3",
    /**
     * The one WHO decision stage of the first design. Six admin groups can write it, so the server cannot tell the admin of
     * one module from another: it is closed (no group writes it) and no decision in it ever counts. See `whoStageByModule`.
     */
    legacyWhoStage: "jxQ1ORphos5",
    countryStatus: "VBr63uPhVGs",
    whoDecision: "YFEuB08kqGD",
    previousStatus: "SbqldKig1uJ",
    decidedKey: "ZCEMoKm6IKD",
    originalChangedBy: "MtsLg6HDKCg",
} as const;

/**
 * The WHO decision stage of each module (owner direction of 9 Dec 2026: six stages, one per module). Each stage is
 * writable (data) by that module's admin group only, so the server refuses the admin of another module and every
 * country group. The ids come from the metadata package in GLASS-170-SIX-STAGE-AUTHORIZATION-IMPLEMENTATION: the stages
 * do not exist on any instance until it is imported, and the d2-reports copy (`submissionsProgram.ts`) must hold the same
 * ids (its spec pins them). EAR has a stage in the package but no entry here: its module id is not in this repository and
 * was not read from `glass/modules`, so an EAR decision cannot be written or counted until it is added (fail closed).
 * Add a module here only together with its stage and sharing.
 */
export const whoStageByModule: ReadonlyMap<string, string> = new Map([
    [AMC_MODULE_ID, "OHpvQmaluW3"],
    [AMR_INDIVIDUAL_MODULE_ID, "eI4Y89NtWt0"],
    [AMR_MODULE_ID, "lrkLriJmIow"],
    [AMR_FUNGAL_MODULE_ID, "A00E708ppHQ"],
    [EGASP_MODULE_ID, "GAXFLwDlJCc"],
]);

/** The WHO decision stage of a module, or undefined when the module has none: then no decision can be made or counted. */
export function whoStageOfModule(moduleId: string | undefined): string | undefined {
    return moduleId === undefined ? undefined : whoStageByModule.get(moduleId);
}

/**
 * The WHO decision stage reserved for EAR in the metadata package. No module maps to it (EAR's module id is unverified),
 * but it is a WHO stage all the same: a decision found there is a wrong-stage decision that blocks its submission, never an
 * event of an unknown stage that is silently ignored. Not in `dataSubmissionsProgramIds`: the preflight requires every id
 * there to exist, and the stage exists only once EAR is mapped.
 */
export const RESERVED_EAR_WHO_STAGE = "qNkt0xd7Rf3";

const WHO_STAGE_IDS = new Set<string>([
    ...whoStageByModule.values(),
    dataSubmissionsProgramIds.legacyWhoStage,
    RESERVED_EAR_WHO_STAGE,
]);

/** Whether a stage is a WHO decision stage of any module (EAR's reserved one included), or the closed first one. */
export function isWhoStage(stage: string | undefined): boolean {
    return stage !== undefined && WHO_STAGE_IDS.has(stage);
}

export const DATA_SUBMISSION_STATUSES: DataSubmissionStatusTypes[] = [
    "NOT_COMPLETED",
    "COMPLETE",
    "PENDING_APPROVAL",
    "APPROVED",
    "REJECTED",
    "PENDING_UPDATE_APPROVAL",
    "UPDATE_REQUEST_ACCEPTED",
];

const WHO_ONLY_STATUSES: DataSubmissionStatusTypes[] = ["APPROVED", "REJECTED", "UPDATE_REQUEST_ACCEPTED"];

export type DataSubmissionStage = "COUNTRY" | "WHO";

const DHIS2_UID = /^[A-Za-z][A-Za-z0-9]{10}$/;

export function dataSubmissionKey(submission: Pick<GlassDataSubmission, "module" | "orgUnit" | "period">): string {
    return `${submission.module}|${submission.orgUnit}|${submission.period}`;
}

export function parseDataSubmissionKey(
    key: string
): Pick<GlassDataSubmission, "module" | "orgUnit" | "period"> | undefined {
    const [module, orgUnit, period, ...rest] = key.split("|");
    return module && orgUnit && period && rest.length === 0 ? { module, orgUnit, period } : undefined;
}

/**
 * The time of a new status change. The program orders changes by time only, so a browser clock behind the last
 * change's (another user's machine, or DHIS2's) would put the new status before the current one: never earlier than
 * 1 ms after the latest stored change.
 */
export function nextChangedAt(history: Pick<StatusHistoryType, "changedAt">[], now = new Date()): string {
    const latest = _.max(history.map(item => Date.parse(item.changedAt)).filter(time => !Number.isNaN(time)));
    return new Date(Math.max(now.getTime(), (latest ?? -Infinity) + 1)).toISOString();
}

/** The statuses of a submission sent to WHO: the country cannot edit it. */
const LOCKED_STATUSES = DATA_SUBMISSION_STATUSES.filter(status => !isEditModeStatus(status));

/**
 * WHO decides approve, reject, accept an update request, and Reopen: a locked status -> NOT_COMPLETED. d2-reports
 * offers Reopen on PENDING_APPROVAL only (decision 9 Nov 2026); the operator tools that reset an APPROVED or
 * PENDING_UPDATE_APPROVAL submission act for WHO too, and past history is written the same way. Everything else is a
 * country change. A country change from a locked status back to edit mode (to COMPLETE: the WHO stage has no such code)
 * is refused on read (`problemInStatusChain`, rule 6).
 */
export function stageOfStatusChange(change: Pick<StatusHistoryType, "from" | "to">): DataSubmissionStage {
    const isReopen = !!change.from && LOCKED_STATUSES.includes(change.from) && change.to === "NOT_COMPLETED";
    return WHO_ONLY_STATUSES.includes(change.to) || isReopen ? "WHO" : "COUNTRY";
}

/**
 * The first country change, from the newest WHO decision on, that takes the submission from a locked status back to
 * edit mode, or undefined. `steps` are the changes oldest first; `from` is the status each one really follows (the one
 * before it), not the one it names, and an unknown one counts as locked. Only a WHO decision re-opens a submission
 * sent to WHO, and the WHO stage is the one thing a country account cannot write (stage sharing, DHIS2). Changes
 * before the newest WHO decision are not judged: that decision was taken on them.
 */
export function countryReturnFromLock<T>(
    steps: T[],
    describe: (step: T) => { stage: DataSubmissionStage; to: string | undefined }
): { step: T; from: string | undefined; to: string } | undefined {
    const described = steps.map(describe);
    const lastWho = _.findLastIndex(described, step => step.stage === "WHO");
    for (let index = Math.max(1, lastWho + 1); index < steps.length; index++) {
        const from = described[index - 1]?.to;
        const { stage, to } = described[index] ?? {};
        if (stage === "COUNTRY" && to && isEditModeStatus(to) && !isEditModeStatus(from ?? ""))
            return { step: steps[index] as T, from, to };
    }
    return undefined;
}

function countryReturnMessage(when: string | undefined, from: string | undefined, to: string): string {
    return `the country-stage change of ${when ?? "(no date)"} takes it from ${
        from ?? "an unknown status"
    } back to ${to}: only a WHO decision re-opens a submission sent to WHO`;
}

/**
 * DHIS2 returns an event's occurredAt without a time zone and gives back exactly what it was sent when that has none
 * (DEV, 6 Nov 2026, milliseconds kept). So the UTC time is stored without its "Z" and read back with it.
 */
function toOccurredAt(changedAt: string): string {
    return new Date(changedAt).toISOString().replace(/Z$/, "");
}

function fromOccurredAt(occurredAt: string): string {
    return new Date(occurredAt.slice(0, 23) + "Z").toISOString();
}

function formatChangedBy(changedBy: StatusChangedBy): string {
    return `${changedBy.username} (${changedBy.id})`;
}

function parseChangedBy(value: string): StatusChangedBy | undefined {
    const match = value.match(/^(.*) \(([A-Za-z0-9]+)\)$/);
    return match ? { username: match[1] ?? "", id: match[2] ?? "" } : undefined;
}

/**
 * Reasons a stored submission cannot be moved as it is. They stop the migration and are listed for a decision, never
 * guessed: two entries for one key, an empty history, an unknown status or module, two changes at the same time (the
 * program orders by time only), a history whose last change differs from the stored status (the program's current
 * status is its latest event), a country change back to edit mode after the newest WHO decision (the program read
 * would block it).
 */
export function findDataSubmissionProblems(submissions: GlassDataSubmission[], moduleIds: Set<string>): string[] {
    const problems: string[] = [];
    _(submissions)
        .groupBy(dataSubmissionKey)
        .forEach((group, key) => {
            if (group.length > 1) problems.push(`${key}: ${group.length} entries (${group.map(s => s.id).join(", ")})`);
        });
    _(submissions)
        .groupBy(submission => submission.id)
        .forEach((group, id) => {
            if (group.length > 1)
                problems.push(`${id}: used by ${group.length} entries (${group.map(dataSubmissionKey).join(", ")})`);
        });

    submissions.forEach(submission => {
        const name = `${submission.id} ${dataSubmissionKey(submission)}`;
        const history = submission.statusHistory ?? [];
        if (!submission.id || !submission.module || !submission.orgUnit || !submission.period)
            problems.push(`${name}: id, module, orgUnit or period missing`);
        else if (!DHIS2_UID.test(submission.id)) problems.push(`${name}: id is not a valid DHIS2 uid`);
        if (!moduleIds.has(submission.module)) problems.push(`${name}: unknown module`);
        else if (!whoStageOfModule(submission.module) && history.some(item => stageOfStatusChange(item) === "WHO"))
            problems.push(`${name}: it holds a WHO decision but its module has no WHO decision stage`);
        if (!DATA_SUBMISSION_STATUSES.includes(submission.status))
            problems.push(`${name}: unknown status ${submission.status}`);
        if (history.length === 0) problems.push(`${name}: empty status history`);
        else if (_.last(history)?.to !== submission.status)
            problems.push(`${name}: last change is ${_.last(history)?.to}, stored status is ${submission.status}`);

        history.forEach((item, index) => {
            if (!DATA_SUBMISSION_STATUSES.includes(item.to))
                problems.push(`${name} #${index}: unknown status ${item.to}`);
            if (item.from && !DATA_SUBMISSION_STATUSES.includes(item.from))
                problems.push(`${name} #${index}: unknown previous status ${item.from}`);
            if (!item.changedAt || Number.isNaN(Date.parse(item.changedAt)))
                problems.push(`${name} #${index}: invalid changedAt ${item.changedAt}`);
        });
        const times = history.map(item => item.changedAt);
        if (_.uniq(times).length !== times.length) problems.push(`${name}: two changes at the same time`);

        const inOrder = _.sortBy(history, item => Date.parse(item.changedAt));
        const returned = countryReturnFromLock(inOrder, item => ({ stage: stageOfStatusChange(item), to: item.to }));
        if (returned)
            problems.push(
                `${name}: ${countryReturnMessage(
                    returned.step.changedAt,
                    returned.from,
                    returned.to
                )}, so it would be ` + `blocked once moved`
            );
    });
    return problems;
}

/** One stage event for one status change, with a new uid. */
export function toStageEvent(submission: GlassDataSubmission, change: StatusHistoryType): D2TrackerEventToPost {
    const ids = dataSubmissionsProgramIds;
    const stage = stageOfStatusChange(change);
    const whoStage = stage === "WHO" ? whoStageOfModule(submission.module) : undefined;
    // Callers check `whoStageOfModule` first and answer with an error: this is the last guard, never a user message.
    if (stage === "WHO" && !whoStage)
        throw new Error(`Module ${submission.module} has no WHO decision stage: no decision can be written for it`);
    const dataValues = _.compact([
        stage === "WHO"
            ? { dataElement: ids.whoDecision, value: change.to }
            : { dataElement: ids.countryStatus, value: change.to },
        stage === "WHO" ? { dataElement: ids.decidedKey, value: dataSubmissionKey(submission) } : undefined,
        change.from ? { dataElement: ids.previousStatus, value: change.from } : undefined,
        change.changedBy ? { dataElement: ids.originalChangedBy, value: formatChangedBy(change.changedBy) } : undefined,
    ]);

    return {
        event: generateUid(),
        program: ids.program,
        programStage: whoStage ?? ids.countryStage,
        orgUnit: submission.orgUnit,
        occurredAt: toOccurredAt(change.changedAt),
        status: "COMPLETED",
        dataValues,
    };
}

/**
 * A stored submission with its whole history, as one tracked entity with one enrolment. The tracked entity keeps the
 * submission's own id, so the uploads that point at it (uploads program, "Data submission id") still find it; the
 * enrolment and event ids are new.
 */
export function toTrackedEntity(submission: GlassDataSubmission): D2TrackedEntityInstanceToPost {
    const ids = dataSubmissionsProgramIds;
    const trackedEntity = submission.id;
    const enrolledAt = toOccurredAt(submission.statusHistory[0]?.changedAt ?? "");
    return {
        trackedEntity,
        trackedEntityType: ids.trackedEntityType,
        orgUnit: submission.orgUnit,
        attributes: [{ attribute: ids.keyAttribute, value: dataSubmissionKey(submission) }],
        enrollments: [
            {
                enrollment: generateUid(),
                trackedEntity,
                program: ids.program,
                orgUnit: submission.orgUnit,
                enrolledAt,
                occurredAt: enrolledAt,
                status: "ACTIVE",
                events: submission.statusHistory.map(change => toStageEvent(submission, change)),
            },
        ],
    };
}

export type StoredStageEvent = {
    event?: string;
    orgUnit?: string;
    programStage?: string;
    occurredAt?: string;
    status?: string;
    /** DHIS2 keeps a deleted event and returns it only when asked (`includeDeleted`), flagged here. */
    deleted?: boolean;
    /** DHIS2's own clock. A deleted event has no deletion time: its `updatedAt` and `updatedBy` are those of the deletion. */
    createdAt?: string;
    updatedAt?: string;
    updatedBy?: { username?: string };
    dataValues?: { dataElement?: string; value?: string }[];
};

/**
 * The events that can say anything about a status: those of the country stage, any WHO decision stage, or no stage (the
 * last is kept so that `problemInEvents` still names it). An event of any other stage comes from a later program version
 * this app does not know: it is ignored, never read as a country or WHO change.
 */
function knownStageEvents(events: StoredStageEvent[]): StoredStageEvent[] {
    const ids = dataSubmissionsProgramIds;
    return events.filter(
        event => !event.programStage || event.programStage === ids.countryStage || isWhoStage(event.programStage)
    );
}

/**
 * A decision stored in a WHO stage that is not the WHO stage of the submission's module: the closed first stage, the stage
 * of another module, or any WHO stage for a module that has none. The server stops a group writing a stage it does not
 * own, but a superuser, an older import or a stage with wrong sharing can still put one there. It is never a status
 * change (`decidingEvents`) and `problemInStatusChain` blocks the submission while it is the latest word.
 */
function isWrongStageDecision(event: StoredStageEvent, moduleId: string | undefined): boolean {
    return isWhoStage(event.programStage) && event.programStage !== whoStageOfModule(moduleId);
}

/**
 * The live decisions of `events` that sit in a WHO stage that is not the module's own (see `isWrongStageDecision`). For the
 * tools that must list them all (the migration), never move them and never count them.
 */
export function findWrongStageDecisions(events: StoredStageEvent[], moduleId: string | undefined): StoredStageEvent[] {
    return events.filter(event => !event.deleted && isWrongStageDecision(event, moduleId));
}

/** The live events that decide a status of this module's submission: country events and its own WHO stage's. */
function decidingEvents(events: StoredStageEvent[], moduleId: string | undefined): StoredStageEvent[] {
    return liveEvents(events).filter(event => !isWrongStageDecision(event, moduleId));
}

/** The known-stage events that still exist: a deleted event is no status change (`problemInStatusChain` judges it). */
function liveEvents(events: StoredStageEvent[]): StoredStageEvent[] {
    return knownStageEvents(events).filter(event => !event.deleted);
}

/**
 * Why a submission's events cannot be read as a history (an event without a stage or without a valid date, e.g.
 * made by hand in Capture), or undefined. Events of an unknown stage are ignored, and so are deleted ones. Callers
 * check it before `historyFromEvents`, which would throw on such dates.
 */
export function problemInEvents(events: StoredStageEvent[]): string | undefined {
    const bad = liveEvents(events).find(
        event => !event.programStage || Number.isNaN(Date.parse((event.occurredAt ?? "").slice(0, 23) + "Z"))
    );
    return bad
        ? `an event of stage ${bad.programStage ?? "(none)"} dated "${bad.occurredAt ?? ""}" cannot be read`
        : undefined;
}

/** The statuses a country sets, on the country stage; WHO decisions go to the WHO stage. */
export const COUNTRY_STATUSES = DATA_SUBMISSION_STATUSES.filter(status => !WHO_ONLY_STATUSES.includes(status));

/**
 * Why a submission's key cannot be believed, or undefined. DHIS2 lets a country account edit the key of its own entity
 * and register one in its own org unit keyed to another country (DEV, 6 Nov 2026), so the key must agree with what that
 * account cannot set: the org unit the entity is registered in, and the key each WHO decision stored when it was made.
 * A country-stage change to a status that is not a country status is named too: on the server only the stage's option
 * set stops it, which was never tested. Only COMPLETED events count, as in `historyFromEvents`.
 */
export function problemInKey(key: string, orgUnit: string | undefined, events: StoredStageEvent[]): string | undefined {
    const ids = dataSubmissionsProgramIds;
    const keyParts = parseDataSubmissionKey(key);
    const keyOrgUnit = keyParts?.orgUnit;
    if (keyOrgUnit !== orgUnit)
        return `its key ${key} names org unit ${keyOrgUnit ?? "(none)"} but it is registered in ${orgUnit ?? "(none)"}`;

    // A decision in a stage that is not this module's is judged by `problemInStatusChain`, for this submission only.
    for (const event of decidingEvents(events, keyParts?.module).filter(event => event.status === "COMPLETED")) {
        const value = (dataElement: string) =>
            event.dataValues?.find(dataValue => dataValue.dataElement === dataElement)?.value;
        if (isWhoStage(event.programStage) && value(ids.decidedKey) !== key)
            return `the WHO decision of ${event.occurredAt} was made on ${
                value(ids.decidedKey) ?? "no key"
            }, not on its key ${key}`;
        const countryStatus = value(ids.countryStatus) as DataSubmissionStatusTypes;
        if (event.programStage === ids.countryStage && !COUNTRY_STATUSES.includes(countryStatus))
            return `the country-stage change of ${event.occurredAt} sets ${countryStatus}, which is not a country status`;
    }
    return undefined;
}

const timeOf = (time: string | undefined) => Date.parse((time ?? "").slice(0, 23) + "Z");

/**
 * Why the current status of a submission cannot be trusted, or undefined (MF-10). Both apps take the status from the
 * newest event that exists, and a country can delete its own status events (DHIS2 answers 200, the row stays with
 * `deleted: true`; stock 2.41.10.1, lab 4 Dec 2026), which would roll the status back with nothing to see. So it needs the
 * events as `includeDeleted` returns them, and fails closed for that one submission when:
 * 1. every status change was deleted, or any was deleted after the newest live one was created (server times only; a
 *    deleted event has no deletion time, its `updatedAt` and `updatedBy` are those of the deletion; a change added later
 *    clears it, the repair);
 * 2. a live event of the country or WHO stage is not COMPLETED;
 * 3. the newest change does not follow on from the one before it (its previous status is not that one's status);
 * 4. the two newest changes have the same time, so their order is unknown;
 * 5. an event belongs to another org unit than the entity;
 * 6. from the newest WHO decision of THIS module on, a country-stage change takes it from a locked status back to edit
 *    mode (`countryReturnFromLock`). A country may post such an event (DHIS2 checks no transition, and the date is the
 *    client's), so the lock rests on the module's own WHO stage, which its sharing keeps from country accounts and from
 *    the admin of another module. A decision in another module's stage or the closed first stage is not in `history`, so
 *    it can neither be the newest WHO decision nor clear the block; a module with no stage has no WHO decision at all, so
 *    any such return blocks (fail closed). A WHO decision added later in the module's own stage clears it (the repair).
 * Events of an unknown stage are never judged (`knownStageEvents`), and neither are events with no stage
 * (`problemInEvents` names a live one). A country change after APPROVED that stays locked (an update request) is
 * accepted. Rules 3 and 4 judge only the change that decides the current status.
 */
export function problemInStatusChain(
    moduleId: string | undefined,
    orgUnit: string | undefined,
    events: StoredStageEvent[]
): string | undefined {
    const ids = dataSubmissionsProgramIds;
    const relevant = knownStageEvents(events).filter(event => event.programStage);
    const valueOf = (event: StoredStageEvent, dataElement: string) =>
        event.dataValues?.find(dataValue => dataValue.dataElement === dataElement)?.value;
    const statusOf = (event: StoredStageEvent) =>
        valueOf(event, isWhoStage(event.programStage) ? ids.whoDecision : ids.countryStatus);

    const foreign = relevant.find(event => event.orgUnit !== orgUnit);
    if (foreign)
        return `an event of ${foreign.occurredAt} belongs to org unit ${foreign.orgUnit ?? "(none)"}, not to ${
            orgUnit ?? "(none)"
        }`;

    const live = relevant.filter(event => !event.deleted);
    const notCompleted = live.find(event => event.status !== "COMPLETED");
    if (notCompleted)
        return `the status change of ${notCompleted.occurredAt} is ${notCompleted.status ?? "(none)"}, not COMPLETED`;

    // A deleted decision of a wrong stage never counted, so its deletion changes nothing.
    const deleted = relevant.filter(event => event.deleted && !isWrongStageDecision(event, moduleId));
    const describeDeleted = (event: StoredStageEvent) =>
        `${statusOf(event) ?? "a status"} (dated ${event.occurredAt}, created ${
            event.createdAt ?? "(unknown)"
        }) was deleted: ` +
        `DHIS2 last changed it at ${event.updatedAt ?? "(unknown)"} by ${event.updatedBy?.username ?? "(unknown)"}`;

    const wrongStage = live.filter(event => isWrongStageDecision(event, moduleId));
    const describeWrongStage = (event: StoredStageEvent) =>
        `a WHO decision ${statusOf(event) ?? "(no status)"} (dated ${event.occurredAt}) is stored in stage ${
            event.programStage
        }, not in the WHO decision stage of module ${moduleId ?? "(none)"}, so it does not count`;

    const history = _.sortBy(
        live.filter(event => !isWrongStageDecision(event, moduleId)),
        event => timeOf(event.occurredAt)
    );
    const tail = _.last(history);
    if (!tail) {
        if (wrongStage[0]) return `no status change is left: ${describeWrongStage(wrongStage[0])}`;
        return deleted[0] ? `no status change is left: ${describeDeleted(deleted[0])}` : undefined;
    }
    // Server times only, as for a deleted change: a decision of a wrong stage is cleared only by a change added after it.
    const wrongStageNewer = wrongStage.find(event => {
        const at = timeOf(event.createdAt);
        const tailCreated = timeOf(tail.createdAt);
        return Number.isNaN(at) || Number.isNaN(tailCreated) || at >= tailCreated;
    });
    if (wrongStageNewer)
        return `${describeWrongStage(wrongStageNewer)}; a status change has to be appended after it in the right stage`;

    const previous = history[history.length - 2];
    if (previous && timeOf(previous.occurredAt) === timeOf(tail.occurredAt))
        return `the two newest status changes have the same time (${tail.occurredAt}), so their order is not known`;

    const created = timeOf(tail.createdAt);
    const lateDeletion = deleted.find(event => {
        const at = timeOf(event.updatedAt);
        return Number.isNaN(created) || Number.isNaN(at) || at >= created;
    });
    if (lateDeletion)
        return `a status change was deleted after the current status was set: ${describeDeleted(lateDeletion)}`;

    const expectedFrom = previous ? statusOf(previous) : undefined;
    const from = valueOf(tail, ids.previousStatus);
    if (previous && from !== expectedFrom)
        return `the current status ${statusOf(tail)} follows ${from ?? "nothing"}, but the status before it is ${
            expectedFrom ?? "unknown"
        }`;

    const returned = countryReturnFromLock(history, event => ({
        // The module's own stage, compared explicitly: `history` holds no other WHO stage today, and this stays true if
        // that filter ever changes.
        stage: event.programStage === whoStageOfModule(moduleId) ? "WHO" : "COUNTRY",
        to: statusOf(event),
    }));
    if (returned) return countryReturnMessage(returned.step.occurredAt, returned.from, returned.to);
    return undefined;
}

/**
 * The status history stored in a submission's events, oldest first (DHIS2 keeps no other order). Only COMPLETED
 * events are changes: the adapter writes every change COMPLETED, so a scheduled or open event is not one.
 */
export function historyFromEvents(events: StoredStageEvent[], moduleId: string | undefined): StatusHistoryType[] {
    const ids = dataSubmissionsProgramIds;
    return _(decidingEvents(events, moduleId))
        .filter(event => event.status === "COMPLETED")
        .map(event => {
            const value = (dataElement: string) =>
                event.dataValues?.find(dataValue => dataValue.dataElement === dataElement)?.value;
            const to = value(isWhoStage(event.programStage) ? ids.whoDecision : ids.countryStatus);
            const from = value(ids.previousStatus);
            const changedBy = value(ids.originalChangedBy);
            const item: StatusHistoryType = {
                to: to as DataSubmissionStatusTypes,
                changedAt: fromOccurredAt(event.occurredAt ?? ""),
            };
            if (from) item.from = from as DataSubmissionStatusTypes;
            const parsedChangedBy = changedBy ? parseChangedBy(changedBy) : undefined;
            if (parsedChangedBy) item.changedBy = parsedChangedBy;
            return item;
        })
        .sortBy(item => item.changedAt)
        .value();
}

/**
 * The first difference between a stored DataStore history and the history read back from the program, item by item,
 * or undefined when they are the same. The source is compared in time order: the program keeps no other order, and two
 * PROD histories were not in time order (9 Nov 2026).
 */
export function findHistoryDifference(source: StatusHistoryType[], stored: StatusHistoryType[]): string | undefined {
    const normalise = (item: StatusHistoryType) => ({
        to: item.to,
        from: item.from,
        changedAt: new Date(item.changedAt).toISOString(),
        changedBy: item.changedBy ? `${item.changedBy.username}|${item.changedBy.id}` : undefined,
    });
    const expected = _.sortBy(source.map(normalise), item => item.changedAt);
    const actual = stored.map(normalise);
    if (expected.length !== actual.length) return `${expected.length} changes expected, ${actual.length} stored`;
    const index = expected.findIndex((item, i) => !_.isEqual(item, actual[i]));
    return index === -1
        ? undefined
        : `change #${index}: expected ${JSON.stringify(expected[index])}, stored ${JSON.stringify(actual[index])}`;
}
