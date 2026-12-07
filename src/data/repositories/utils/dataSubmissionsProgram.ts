import _ from "lodash";
import { D2TrackedEntityInstanceToPost } from "@eyeseetea/d2-api/api/trackerTrackedEntities";
import { D2TrackerEventToPost } from "../../../types/d2-api";
import {
    DataSubmissionStatusTypes,
    GlassDataSubmission,
    StatusChangedBy,
    StatusHistoryType,
} from "../../../domain/entities/GlassDataSubmission";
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
    whoStage: "jxQ1ORphos5",
    countryStatus: "VBr63uPhVGs",
    whoDecision: "YFEuB08kqGD",
    previousStatus: "SbqldKig1uJ",
    decidedKey: "ZCEMoKm6IKD",
    originalChangedBy: "MtsLg6HDKCg",
} as const;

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
 * WHO decides approve, reject, accept an update request, and Reopen: PENDING_APPROVAL -> NOT_COMPLETED, the only
 * status d2-reports offers Reopen on (decision 9 Nov 2026, applied to past history too). Everything else is a country
 * change.
 */
/**
 * The time of a new status change. The program orders changes by time only, so a browser clock behind the last
 * change's (another user's machine, or DHIS2's) would put the new status before the current one: never earlier than
 * 1 ms after the latest stored change.
 */
export function nextChangedAt(history: Pick<StatusHistoryType, "changedAt">[], now = new Date()): string {
    const latest = _.max(history.map(item => Date.parse(item.changedAt)).filter(time => !Number.isNaN(time)));
    return new Date(Math.max(now.getTime(), (latest ?? -Infinity) + 1)).toISOString();
}

export function stageOfStatusChange(change: Pick<StatusHistoryType, "from" | "to">): DataSubmissionStage {
    const isReopen = change.from === "PENDING_APPROVAL" && change.to === "NOT_COMPLETED";
    return WHO_ONLY_STATUSES.includes(change.to) || isReopen ? "WHO" : "COUNTRY";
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
 * status is its latest event).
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
    });
    return problems;
}

/** One stage event for one status change, with a new uid. */
export function toStageEvent(submission: GlassDataSubmission, change: StatusHistoryType): D2TrackerEventToPost {
    const ids = dataSubmissionsProgramIds;
    const stage = stageOfStatusChange(change);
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
        programStage: stage === "WHO" ? ids.whoStage : ids.countryStage,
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
 * The events that can say anything about a status: those of the country stage, the WHO stage, or no stage (the last
 * is kept so that `problemInEvents` still names it). An event of any other stage comes from a later program version
 * this app does not know: it is ignored, never read as a country or WHO change.
 */
function knownStageEvents(events: StoredStageEvent[]): StoredStageEvent[] {
    const ids = dataSubmissionsProgramIds;
    return events.filter(
        event => !event.programStage || event.programStage === ids.countryStage || event.programStage === ids.whoStage
    );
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
    const keyOrgUnit = parseDataSubmissionKey(key)?.orgUnit;
    if (keyOrgUnit !== orgUnit)
        return `its key ${key} names org unit ${keyOrgUnit ?? "(none)"} but it is registered in ${orgUnit ?? "(none)"}`;

    for (const event of liveEvents(events).filter(event => event.status === "COMPLETED")) {
        const value = (dataElement: string) =>
            event.dataValues?.find(dataValue => dataValue.dataElement === dataElement)?.value;
        if (event.programStage === ids.whoStage && value(ids.decidedKey) !== key)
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
 * 5. an event belongs to another org unit than the entity.
 * Events of an unknown stage are never judged (`knownStageEvents`), and neither are events with no stage
 * (`problemInEvents` names a live one). W1 stays accepted: a country change after APPROVED that follows on is a visible
 * change. The older history is not checked, only the change that decides the current status.
 */
export function problemInStatusChain(orgUnit: string | undefined, events: StoredStageEvent[]): string | undefined {
    const ids = dataSubmissionsProgramIds;
    const relevant = knownStageEvents(events).filter(event => event.programStage);
    const valueOf = (event: StoredStageEvent, dataElement: string) =>
        event.dataValues?.find(dataValue => dataValue.dataElement === dataElement)?.value;
    const statusOf = (event: StoredStageEvent) =>
        valueOf(event, event.programStage === ids.whoStage ? ids.whoDecision : ids.countryStatus);

    const foreign = relevant.find(event => event.orgUnit !== orgUnit);
    if (foreign)
        return `an event of ${foreign.occurredAt} belongs to org unit ${foreign.orgUnit ?? "(none)"}, not to ${
            orgUnit ?? "(none)"
        }`;

    const live = relevant.filter(event => !event.deleted);
    const notCompleted = live.find(event => event.status !== "COMPLETED");
    if (notCompleted)
        return `the status change of ${notCompleted.occurredAt} is ${notCompleted.status ?? "(none)"}, not COMPLETED`;

    const deleted = relevant.filter(event => event.deleted);
    const describeDeleted = (event: StoredStageEvent) =>
        `${statusOf(event) ?? "a status"} (dated ${event.occurredAt}, created ${
            event.createdAt ?? "(unknown)"
        }) was deleted: ` +
        `DHIS2 last changed it at ${event.updatedAt ?? "(unknown)"} by ${event.updatedBy?.username ?? "(unknown)"}`;

    const history = _.sortBy(live, event => timeOf(event.occurredAt));
    const tail = _.last(history);
    if (!tail) return deleted[0] ? `no status change is left: ${describeDeleted(deleted[0])}` : undefined;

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
    return undefined;
}

/**
 * The status history stored in a submission's events, oldest first (DHIS2 keeps no other order). Only COMPLETED
 * events are changes: the adapter writes every change COMPLETED, so a scheduled or open event is not one.
 */
export function historyFromEvents(events: StoredStageEvent[]): StatusHistoryType[] {
    const ids = dataSubmissionsProgramIds;
    return _(liveEvents(events))
        .filter(event => event.status === "COMPLETED")
        .map(event => {
            const value = (dataElement: string) =>
                event.dataValues?.find(dataValue => dataValue.dataElement === dataElement)?.value;
            const to = value(event.programStage === ids.whoStage ? ids.whoDecision : ids.countryStatus);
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
