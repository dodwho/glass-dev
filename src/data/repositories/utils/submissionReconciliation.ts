import _ from "lodash";
import { D2TrackerEventToPost } from "../../../types/d2-api";
import { dataSubmissionsProgramIds as ids, StoredStageEvent } from "./dataSubmissionsProgram";

/** What is known about a write after its answer: stored, not stored, or impossible to tell (stop, do not repeat). */
export type WriteOutcome =
    | { result: "SAVED" }
    | { result: "NOT_SAVED"; reason: string }
    | { result: "COULD_NOT_VERIFY"; reason: string };

export type ExpectedEntity = { id: string; orgUnit: string; key: string };

type ReadEntity = {
    trackedEntity?: string;
    trackedEntityType?: string;
    orgUnit?: string;
    attributes?: { attribute?: string; value?: string }[];
    enrollments?: { enrollment?: string; program?: string; orgUnit?: string; events?: StoredStageEvent[] }[];
};

/**
 * Checks the entity read back at the derived uid: its id, type, org unit and key, exactly one enrolment in the
 * submissions program (in that org unit), and a first event of the country stage. Anything else is never overwritten
 * and never trusted.
 */
export function verifyStoredEntity(entity: ReadEntity | undefined, expected: ExpectedEntity): WriteOutcome {
    if (!entity) return { result: "NOT_SAVED", reason: `no tracked entity ${expected.id} is stored` };

    const key = entity.attributes?.find(attribute => attribute.attribute === ids.keyAttribute)?.value;
    const enrollments = (entity.enrollments ?? []).filter(enrollment => enrollment.program === ids.program);
    // A deleted event is not stored: the reads return it (MF-10) flagged `deleted`, and it was invisible before.
    const firstEvent = _.sortBy(
        (enrollments[0]?.events ?? []).filter(event => !event.deleted),
        event => event.occurredAt ?? ""
    )[0];
    const problem =
        entity.trackedEntity !== expected.id
            ? `its id is ${entity.trackedEntity}`
            : entity.trackedEntityType !== ids.trackedEntityType
            ? "its tracked entity type is not the submission type"
            : entity.orgUnit !== expected.orgUnit
            ? `it belongs to organisation unit ${entity.orgUnit}`
            : key !== expected.key
            ? `its key is ${key ?? "missing"}`
            : enrollments.length !== 1
            ? `it has ${enrollments.length} enrolments in the submissions program`
            : enrollments[0]?.orgUnit !== expected.orgUnit
            ? `its enrolment belongs to organisation unit ${enrollments[0]?.orgUnit}`
            : firstEvent?.programStage !== ids.countryStage
            ? "its first event is missing or not a country-stage event"
            : undefined;

    return problem
        ? { result: "COULD_NOT_VERIFY", reason: `the entity stored at ${expected.id} cannot be trusted: ${problem}` }
        : { result: "SAVED" };
}

export type ExpectedStatusEvent = {
    /** The submission's tracked entity and the stored enrolment the event was posted on. */
    id: string;
    enrollment: string;
    /** The event as posted: stage, org unit, date and every data value must be stored as posted. */
    event: Pick<D2TrackerEventToPost, "programStage" | "orgUnit" | "occurredAt" | "dataValues">;
    /** Ids of the events the enrolment held when the change was prepared: only others can be the new one. */
    eventsBefore: ReadonlySet<string>;
};

const occurredAtMs = (occurredAt: string | undefined) => Date.parse((occurredAt ?? "").slice(0, 23) + "Z");

/**
 * After a status change whose answer was lost or a 5xx: is the intended event stored? It is looked for by content,
 * never by the HTTP answer. No new event means NOT_SAVED; the intended one means SAVED; a new event that is not the
 * intended one (another status, stage, org unit, date or user, or a vanished entity or enrolment) is never accepted as
 * ours and never written over: COULD_NOT_VERIFY.
 */
export function verifyStoredStatusEvent(entity: ReadEntity | undefined, expected: ExpectedStatusEvent): WriteOutcome {
    if (entity?.trackedEntity !== expected.id)
        return { result: "COULD_NOT_VERIFY", reason: `the tracked entity ${expected.id} cannot be read any more` };
    const enrollment = entity.enrollments?.find(item => item.enrollment === expected.enrollment);
    if (enrollment?.program !== ids.program)
        return {
            result: "COULD_NOT_VERIFY",
            reason: `the enrolment ${expected.enrollment} is no longer in the submissions program`,
        };

    const added = (enrollment.events ?? []).filter(
        event => !event.deleted && (!event.event || !expected.eventsBefore.has(event.event))
    );
    if (added.length === 0) return { result: "NOT_SAVED", reason: "no new status event is stored" };

    const { event: intended } = expected;
    const isIntended = (event: StoredStageEvent) =>
        event.programStage === intended.programStage &&
        event.status === "COMPLETED" &&
        event.orgUnit === intended.orgUnit &&
        occurredAtMs(event.occurredAt) === occurredAtMs(intended.occurredAt) &&
        (intended.dataValues ?? []).every(wanted =>
            event.dataValues?.some(stored => stored.dataElement === wanted.dataElement && stored.value === wanted.value)
        );

    return added.some(isIntended)
        ? { result: "SAVED" }
        : {
              result: "COULD_NOT_VERIFY",
              reason: `${added.length} new event(s) are stored, but none is the status change that was sent`,
          };
}

export type PostFailure =
    /** DHIS2 refused the whole import (4xx or an ERROR report): with atomicMode ALL nothing was stored by this request. */
    | { kind: "refused"; codes: string[]; message: string }
    /** 5xx, timeout, lost response, any failure with no import report: the write may or may not be stored. */
    | { kind: "ambiguous"; message: string };

type ErrorWithResponse = {
    message?: string;
    response?: {
        status?: number;
        data?: { validationReport?: { errorReports?: { errorCode?: string; message?: string }[] } };
    };
};

/** Never trusts message text: the codes come from the report, in the order DHIS2 listed them. */
export function classifyPostFailure(error: unknown): PostFailure {
    const { response, message } = (error ?? {}) as ErrorWithResponse;
    const reports = response?.data?.validationReport?.errorReports ?? [];
    const reason = _.compact(reports.map(report => report.message)).join("; ") || message || "Unknown error";
    const status = response?.status;
    const definite = status !== undefined && status >= 400 && status < 500 && status !== 408;
    return definite
        ? { kind: "refused", codes: _.compact(reports.map(report => report.errorCode)), message: reason }
        : { kind: "ambiguous", message: reason };
}
