import _ from "lodash";
import { Future, FutureData } from "../../domain/entities/Future";
import {
    BlockedDataSubmission,
    blockedMessage,
    DataSubmissionStatusTypes,
    DataSubmissionsRead,
    GlassDataSubmission,
    pickDataSubmission,
    StatusChange,
    StatusChangedBy,
    statusChangeNotSavedMessage,
    statusChangeUnconfirmedMessage,
    statusConflictMessage,
    submissionNotPreparedMessage,
    withoutModulesWithoutOpenSubmissions,
} from "../../domain/entities/GlassDataSubmission";
import { GlassModule } from "../../domain/entities/GlassModule";
import { GlassDataSubmissionsRepository } from "../../domain/repositories/GlassDataSubmissionRepository";
import { D2Api } from "../../types/d2-api";
import { apiToFuture } from "../../utils/futures";
import { noteDhis2Response } from "../../utils/jobActivity";
import { DataStoreClient } from "../data-store/DataStoreClient";
import { DataStoreKeys } from "../data-store/DataStoreKeys";
import {
    DATA_SUBMISSION_STATUSES,
    dataSubmissionKey,
    dataSubmissionsProgramIds,
    historyFromEvents,
    isWhoStage,
    nextChangedAt,
    problemInEvents,
    problemInKey,
    problemInStatusChain,
    parseDataSubmissionKey,
    stageOfStatusChange,
    StoredStageEvent,
    toStageEvent,
    toTrackedEntity,
    whoStageOfModule,
} from "./utils/dataSubmissionsProgram";
import { submissionEntityId } from "./utils/submissionId";
import {
    classifyPostFailure,
    ExpectedStatusEvent,
    PostFailure,
    verifyStoredEntity,
    verifyStoredStatusEvent,
    WriteOutcome,
} from "./utils/submissionReconciliation";
import { WriteQueue } from "./utils/WriteQueue";
import { TRACKED_ENTITIES_PAGING_ORDER } from "./utils/pagingOrder";
import { readWholeProgram, WholeProgramScope } from "./utils/wholeProgramRead";

const ids = dataSubmissionsProgramIds;

const noWhoStageMessage = (moduleId: string) =>
    `Module ${moduleId} has no WHO decision stage, so no WHO decision can be written for it. Nothing was changed.`;

/** Above the answer of every query below; a full page still makes the read ask for the next one (DHIS2 stops silently). */
const PAGE_SIZE = 500;

/**
 * `deleted`, `createdAt`, `updatedAt` and `updatedBy` let `problemInStatusChain` see a status change a country deleted
 * (MF-10). DHIS2 has no deletion time: a deleted event's `updatedAt` and `updatedBy` are those of the deletion.
 */
const fields = {
    trackedEntity: true,
    trackedEntityType: true,
    orgUnit: true,
    deleted: true,
    attributes: { attribute: true, value: true },
    enrollments: {
        enrollment: true,
        program: true,
        orgUnit: true,
        deleted: true,
        events: {
            event: true,
            orgUnit: true,
            programStage: true,
            occurredAt: true,
            status: true,
            deleted: true,
            createdAt: true,
            updatedAt: true,
            updatedBy: { username: true },
            dataValues: { dataElement: true, value: true },
        },
    },
} as const;

type Query =
    | { orgUnit: string; filter?: string }
    // A status change knows only the submission id, so it asks for that entity among those the user can reach.
    | { trackedEntity: string }
    // The readiness reader (read only): every entity of the program (`readWholeProgram`).
    | { whole: WholeProgramScope };

type StoredEntity = {
    trackedEntity?: string;
    trackedEntityType?: string;
    orgUnit?: string;
    deleted?: boolean;
    attributes?: { attribute?: string; value?: string }[];
    enrollments?: {
        enrollment?: string;
        program?: string;
        orgUnit?: string;
        deleted?: boolean;
        events?: StoredStageEvent[];
    }[];
};

/** `blocked`: the problem is in the status history only, so the entity's key can still be believed (MF-10). */
type ParsedEntity = {
    submission?: GlassDataSubmission;
    enrollment?: string;
    problem?: string;
    blocked?: BlockedDataSubmission;
};

/**
 * The submission an entity holds. An entity that cannot be read as one, or whose key a country may have changed, is
 * named, never skipped or guessed.
 */
function parseEntity(entity: StoredEntity): ParsedEntity {
    const key = entity.attributes?.find(attribute => attribute.attribute === ids.keyAttribute)?.value;
    const keyParts = key ? parseDataSubmissionKey(key) : undefined;
    const enrollment = entity.enrollments?.find(enrollment => enrollment.program === ids.program);
    const eventProblem =
        problemInEvents(enrollment?.events ?? []) ??
        (key && keyParts ? problemInKey(key, entity.orgUnit, enrollment?.events ?? []) : undefined);
    if (eventProblem) return { problem: `Data submission ${entity.trackedEntity ?? "(no id)"}: ${eventProblem}` };
    // Only after the key passed: a deleted or conflicting status blocks this submission, not the org unit's others.
    const historyProblem =
        key && keyParts ? problemInStatusChain(keyParts.module, entity.orgUnit, enrollment?.events ?? []) : undefined;
    if (historyProblem) {
        const problem = `Data submission ${entity.trackedEntity ?? "(no id)"}: ${historyProblem}`;
        // An entity with no id cannot be shown or quoted: it keeps the wider scope (the read of the org unit fails).
        return keyParts && entity.trackedEntity
            ? { problem, blocked: { id: entity.trackedEntity, ...keyParts, diagnostic: problem } }
            : { problem };
    }
    const statusHistory = historyFromEvents(enrollment?.events ?? [], keyParts?.module);
    const status = _.last(statusHistory)?.to;

    if (!entity.trackedEntity || !keyParts || !status || !DATA_SUBMISSION_STATUSES.includes(status))
        return {
            problem: `Data submission ${
                entity.trackedEntity ?? "(no id)"
            } in the submissions program has no valid key or status`,
        };
    return {
        submission: { id: entity.trackedEntity, ...keyParts, status, statusHistory },
        enrollment: enrollment?.enrollment,
    };
}

/**
 * How a create ended: what it left stored. Never a raw HTTP status. A create is posted once; it is never posted again
 * on the strength of an answer, whatever a read-back finds, because an answer that was lost may still have been stored.
 * `alreadyStored`: DHIS2 refused the create because the uid or key was already held and that submission was read back.
 */
type CreateSettled =
    | { result: "SAVED"; submission: GlassDataSubmission; alreadyStored: boolean }
    | { result: "NOT_SAVED"; reason: string }
    | { result: "NOT_PREPARED" }
    | { result: "COULD_NOT_VERIFY"; reason: string };

/** The end of an explicit create (`createPrepared`), for the operator command. Reads that fail are errors instead. */
export type PreparedCreate =
    | { result: "CREATED"; submission: GlassDataSubmission }
    /** Found stored before the post, or DHIS2 said it was already there and it was read back: nothing new was made. */
    | { result: "EXISTS"; submission: GlassDataSubmission }
    /** DHIS2 refused the account the right to create (E1001). Nothing is stored. */
    | { result: "NO_CREATE_RIGHT" }
    /** A definite refusal: nothing is stored, and the reason says why. */
    | { result: "NOT_SAVED"; reason: string }
    /** The answer was lost or the read-back failed or found something unexpected. Nothing was posted again. */
    | { result: "COULD_NOT_VERIFY"; reason: string };

/** What the key holds in the program, read for the operator command. */
export type KeyRead =
    | { kind: "ABSENT" }
    | { kind: "EXISTS"; submission: GlassDataSubmission }
    | { kind: "DUPLICATE"; ids: string[] }
    /** Stored, but it cannot be trusted or has a problem: the diagnostic is for the operator only. */
    | { kind: "QUARANTINED"; reason: string };

/** What the uid derived from the key holds, deleted entities included. */
export type DerivedRead =
    | { kind: "ABSENT" }
    /** Deleted earlier: DHIS2 never lets the uid be used again (E1114). */
    | { kind: "DELETED" }
    /** A live entity: `outcome` is `verifyStoredEntity` for the expected key and org unit. */
    | { kind: "LIVE"; outcome: WriteOutcome };

/** One stored entity as the readiness reader sees it: what the app's own parser made of it, nothing else. */
export type SnapshotEntity = {
    id: string;
    key?: string;
    type?: string;
    orgUnit?: string;
    /** Live enrolments in the submissions program. */
    enrollmentCount: number;
    /** Live events of a stage this app does not know. */
    unknownStageEvents: number;
    /** `parseEntity` could not read it, or its key cannot be believed: the text is for the operator only. */
    problem?: string;
    /** The key can be believed but the status chain is broken (MF-10): the submission needs a WHO repair. */
    blocked?: string;
};

/** Everything the program holds, read only. `mark` changes when anything is added, changed or deleted. */
export type ProgramSnapshot = { entities: SnapshotEntity[]; deletedIds: string[]; mark: string };

/** One status event as the repair tool needs it. */
export type RepairEvent = { event: string; status: DataSubmissionStatusTypes | undefined; occurredAt: string };

/** What the repair tool reads about one entity: events judged by the app's own rules, deleted ones included. */
export type RepairRead =
    | { kind: "ABSENT" }
    | {
          kind: "FOUND";
          id: string;
          key?: string;
          orgUnit?: string;
          enrollment?: string;
          /** undefined when the submission reads fine; the app's text when it is blocked or cannot be trusted. */
          problem?: string;
          blocked: boolean;
          /** The live status events with the newest time (more than one when their order is unknown). */
          tails: RepairEvent[];
          liveEventIds: string[];
      };

/** How a repair append ended: the same three results as a status change. */
export type RepairAppended = StatusSettled;

/** How a status change ended. Only a definite refusal is NOT_SAVED; the event is never posted again. */
type StatusSettled =
    | { result: "SAVED" }
    | { result: "NOT_SAVED"; reason: string }
    | { result: "COULD_NOT_VERIFY"; reason: string };

/** A failed read-back is repeated at most twice (3 reads), never with a write in between. */
const DEFAULT_READ_BACKOFF_MS = [250, 750];

/**
 * Data submissions in the submissions tracker program (roadmap SUB-3): one tracked entity per submission, one event per
 * status change. Chosen instead of the DataStore adapter by the setting in `glass/general`, see
 * `GlassDataSubmissionSelectedRepository`.
 */
export class GlassDataSubmissionProgramRepository implements GlassDataSubmissionsRepository {
    /**
     * `readBackoffMs`: one wait before each repeat of a failed read-back (never a write); 2 waits = 3 reads at most.
     */
    constructor(
        private api: D2Api,
        private dataStoreClient: DataStoreClient,
        private readBackoffMs: number[] = DEFAULT_READ_BACKOFF_MS
    ) {}

    /** Fails closed, with the country-safe text only, when the key is blocked: the diagnostic is on the list reads. */
    getSpecificDataSubmission(module: string, orgUnit: string, period: string): FutureData<GlassDataSubmission[]> {
        const key = dataSubmissionKey({ module, orgUnit, period });
        return this.readSubmissions({ orgUnit, filter: `${ids.keyAttribute}:eq:${key}` }).flatMap(
            ({ submissions, blocked }) =>
                blocked[0] ? Future.error(blockedMessage(blocked[0])) : Future.success(submissions)
        );
    }

    getDataSubmissionsByModuleAndOU(module: string, orgUnit: string): FutureData<DataSubmissionsRead> {
        return this.readSubmissions({ orgUnit, filter: `${ids.keyAttribute}:sw:${module}|` });
    }

    getOpenDataSubmissionsByOU(orgUnit: string, period: string): FutureData<DataSubmissionsRead> {
        return Future.joinObj({
            dataSubmissions: this.readSubmissions({ orgUnit, filter: `${ids.keyAttribute}:ew:|${period}` }),
            modules: this.dataStoreClient.listCollection<GlassModule>(DataStoreKeys.MODULES),
        }).map(({ dataSubmissions, modules }) => withoutModulesWithoutOpenSubmissions(dataSubmissions, modules));
    }

    /**
     * Reads only (decision 7 Dec 2026): a page load never creates a submission. The stored submission is returned; a key
     * that was read and is absent fails with `submissionNotPreparedMessage`. A read that fails, or a stored entity that
     * cannot be trusted, fails with its own text and is never reported as "not prepared". The operator command
     * `createPrepared` is the only way to create one.
     */
    getOrCreate(candidate: GlassDataSubmission): FutureData<GlassDataSubmission> {
        return this.requirePrepared(candidate);
    }

    /** Reads only, like `getOrCreate`: fails with the not-prepared text at the first key that is stored nowhere. */
    saveMultiple(dataSubmissions: GlassDataSubmission[]): FutureData<void> {
        return Future.sequential(dataSubmissions.map(dataSubmission => this.requirePrepared(dataSubmission))).map(
            () => undefined
        );
    }

    /**
     * The one explicit create, for `yarn submissions-prepare-key`: the stored submission if the key is already there,
     * otherwise one POST of the tracked entity under the uid derived from the key, read back by that exact uid. It is
     * never posted again: a lost or 5xx answer is settled by reading the uid (up to 3 reads) and, if that does not
     * settle it, ends as COULD_NOT_VERIFY. A failed read, a blocked or untrusted entity is an error, not a create.
     */
    createPrepared(candidate: GlassDataSubmission): FutureData<PreparedCreate> {
        return this.writes.run(() =>
            this.readStored(candidate).flatMap(existing =>
                existing
                    ? Future.success<PreparedCreate, string>({ result: "EXISTS", submission: existing })
                    : this.refuseBesideUntrustedEntity(candidate).flatMap(() => this.createOnce(candidate))
            )
        );
    }

    /** Reads only, for the operator command: what the program holds for the key, trusted or not. */
    readKey(candidate: Pick<GlassDataSubmission, "module" | "orgUnit" | "period">): FutureData<KeyRead> {
        const key = dataSubmissionKey(candidate);
        return this.readEntities({ orgUnit: candidate.orgUnit, filter: `${ids.keyAttribute}:eq:${key}` }).flatMap(
            (entities): FutureData<KeyRead> => {
                const parsed = entities.map(parseEntity);
                const problems = _.compact(parsed.map(item => item.problem));
                if (problems.length > 0) return Future.success({ kind: "QUARANTINED", reason: problems.join("; ") });
                const submissions = _.compact(parsed.map(item => item.submission));
                if (submissions.length > 1)
                    return Future.success({ kind: "DUPLICATE", ids: submissions.map(s => s.id) });
                const [only] = submissions;
                if (only) return Future.success({ kind: "EXISTS", submission: only });
                // Nothing under the key: an entity of the org unit with an edited key may still be this submission.
                return this.untrustedBeside(candidate).map(
                    (reason): KeyRead => (reason ? { kind: "QUARANTINED", reason } : { kind: "ABSENT" })
                );
            }
        );
    }

    /** Reads only, for the operator command: the entity at the derived uid, deleted ones included (E1114 predicted). */
    readDerivedUid(candidate: Pick<GlassDataSubmission, "module" | "orgUnit" | "period">): FutureData<DerivedRead> {
        const key = dataSubmissionKey(candidate);
        const id = submissionEntityId(key);
        return this.readPages({ trackedEntity: id }).map((entities): DerivedRead => {
            const entity = entities.find(item => item.trackedEntity === id);
            if (!entity) return { kind: "ABSENT" };
            if (entity.deleted) return { kind: "DELETED" };
            const live = { ...entity, enrollments: entity.enrollments?.filter(item => !item.deleted) };
            return { kind: "LIVE", outcome: verifyStoredEntity(live, { id, orgUnit: candidate.orgUnit, key }) };
        });
    }

    /**
     * Reads only, for `yarn submissions-readiness`: every entity of the program, deleted ones included, judged by the
     * app's own parser. A page that fails fails the whole read: there is no partial answer.
     */
    readSnapshot(): FutureData<ProgramSnapshot> {
        return readWholeProgram(this.api, whole => this.readPages({ whole })).map((raw): ProgramSnapshot => {
            const stamps = _.compact(
                raw.flatMap(entity =>
                    (entity.enrollments ?? []).flatMap(enrollment =>
                        (enrollment.events ?? []).flatMap(event => [event.updatedAt, event.createdAt])
                    )
                )
            );
            const live = raw
                .filter(entity => !entity.deleted)
                .map(entity => ({ ...entity, enrollments: entity.enrollments?.filter(item => !item.deleted) }));
            const entities = live.map((entity): SnapshotEntity => {
                const { problem, blocked } = parseEntity(entity);
                const enrollments = (entity.enrollments ?? []).filter(item => item.program === ids.program);
                const events = enrollments.flatMap(item => item.events ?? []).filter(event => !event.deleted);
                return {
                    id: entity.trackedEntity ?? "",
                    key: entity.attributes?.find(attribute => attribute.attribute === ids.keyAttribute)?.value,
                    type: entity.trackedEntityType,
                    orgUnit: entity.orgUnit,
                    enrollmentCount: enrollments.length,
                    unknownStageEvents: events.filter(
                        event =>
                            event.programStage &&
                            event.programStage !== ids.countryStage &&
                            !isWhoStage(event.programStage)
                    ).length,
                    // A blocked entity has both texts: it is reported as blocked only.
                    ...(problem && !blocked ? { problem } : {}),
                    ...(blocked ? { blocked: blocked.diagnostic } : {}),
                };
            });
            const deletedIds = _.compact(raw.filter(entity => entity.deleted).map(entity => entity.trackedEntity));
            return { entities, deletedIds, mark: `${raw.length}|${stamps.length}|${_.max(stamps) ?? ""}` };
        });
    }

    /** Reads only, for the repair tool: the live status events of one entity, deleted ones judged but not listed. */
    readForRepair(id: string): FutureData<RepairRead> {
        return this.readEntities({ trackedEntity: id }).map((entities): RepairRead => {
            const entity = entities.find(item => item.trackedEntity === id);
            if (!entity) return { kind: "ABSENT" };
            const { problem, blocked } = parseEntity(entity);
            const enrollment = entity.enrollments?.find(item => item.program === ids.program);
            const key = entity.attributes?.find(attribute => attribute.attribute === ids.keyAttribute)?.value;
            // The repair follows on from the newest event that counts: a decision in a wrong stage is never the tail.
            const whoStage = whoStageOfModule(key ? parseDataSubmissionKey(key)?.module : undefined);
            const live = (enrollment?.events ?? []).filter(
                event =>
                    !event.deleted &&
                    (event.programStage === ids.countryStage || (!!whoStage && event.programStage === whoStage))
            );
            const timeOf = (event: StoredStageEvent) => Date.parse((event.occurredAt ?? "").slice(0, 23) + "Z");
            const newest = _.max(live.map(timeOf));
            const statusOf = (event: StoredStageEvent) =>
                event.dataValues?.find(
                    value =>
                        value.dataElement === (isWhoStage(event.programStage) ? ids.whoDecision : ids.countryStatus)
                )?.value as DataSubmissionStatusTypes | undefined;
            return {
                kind: "FOUND",
                id,
                key,
                orgUnit: entity.orgUnit,
                enrollment: enrollment?.enrollment,
                problem: problem ?? blocked?.diagnostic,
                blocked: !!blocked,
                tails: live
                    .filter(event => timeOf(event) === newest)
                    .map(event => ({
                        event: event.event ?? "",
                        status: statusOf(event),
                        occurredAt: event.occurredAt ?? "",
                    })),
                liveEventIds: _.compact(live.map(event => event.event)),
            };
        });
    }

    /**
     * The repair: ONE event appended after the newest live one, `from` that event's status (the chain then follows on and
     * the block clears, MF-10 D1). One POST, then a bounded read-back (`reconcileStatusEvent`). Never posted again: only a
     * definite refusal is NOT_SAVED, anything unknown is COULD_NOT_VERIFY. The caller has checked the tail and the rights.
     */
    appendRepairStatus(repair: {
        id: string;
        key: string;
        enrollment: string;
        from: DataSubmissionStatusTypes;
        to: DataSubmissionStatusTypes;
        changedBy: StatusChangedBy;
    }): FutureData<RepairAppended> {
        const keyParts = parseDataSubmissionKey(repair.key);
        if (!keyParts) return Future.error(`The key ${repair.key} cannot be read`);
        return this.writes.run(() =>
            this.readEntities({ trackedEntity: repair.id }).flatMap(entities => {
                const entity = entities.find(item => item.trackedEntity === repair.id);
                const enrollment = entity?.enrollments?.find(item => item.enrollment === repair.enrollment);
                if (!entity || !enrollment) return Future.error("Data Submission or its enrolment does not exist");
                const events = enrollment.events ?? [];
                const history = historyFromEvents(events, keyParts.module);
                const submission: GlassDataSubmission = {
                    id: repair.id,
                    ...keyParts,
                    status: repair.to,
                    statusHistory: history,
                };
                const statusChange = {
                    from: repair.from,
                    to: repair.to,
                    changedAt: nextChangedAt(history),
                    changedBy: repair.changedBy,
                };
                if (stageOfStatusChange(statusChange) === "WHO" && !whoStageOfModule(keyParts.module))
                    return Future.error(noWhoStageMessage(keyParts.module));
                const event = {
                    ...toStageEvent(submission, statusChange),
                    enrollment: repair.enrollment,
                    trackedEntity: repair.id,
                };
                const eventsBefore = new Set(_.compact(events.map(item => item.event)));
                return this.postStatusEvent(
                    { events: [event] },
                    { id: repair.id, enrollment: repair.enrollment, event, eventsBefore }
                );
            })
        );
    }

    changeStatus(id: string, change: StatusChange, changedBy: StatusChangedBy): FutureData<void> {
        return this.writes.run(() =>
            this.readEntities({ trackedEntity: id }).flatMap(entities => {
                const entity = entities.find(e => e.trackedEntity === id);
                if (!entity) return Future.error("Data Submission does not exist");

                const { submission, enrollment, problem, blocked } = parseEntity(entity);
                if (blocked) return Future.error(blockedMessage(blocked));
                if (!submission) return Future.error(problem ?? `Data submission ${id} could not be read`);
                if (!enrollment)
                    return Future.error(`Data submission ${id} has no enrolment in the submissions program`);
                if (!change.from.includes(submission.status))
                    return Future.error(statusConflictMessage(submission.status, change));

                const statusChange = {
                    from: submission.status,
                    to: change.to,
                    changedAt: nextChangedAt(submission.statusHistory),
                    changedBy,
                };
                // A decision goes to the WHO stage of the submission's module, and only that module's admin group can write
                // it (server sharing: a country group or another module's admin is refused and nothing is stored). A module
                // with no stage cannot be decided at all.
                if (stageOfStatusChange(statusChange) === "WHO" && !whoStageOfModule(submission.module))
                    return Future.error(noWhoStageMessage(submission.module));
                const event = { ...toStageEvent(submission, statusChange), enrollment, trackedEntity: id };
                const eventsBefore = new Set(
                    _.compact(
                        entity.enrollments
                            ?.find(item => item.enrollment === enrollment)
                            ?.events?.map(storedEvent => storedEvent.event)
                    )
                );
                return this.postStatusEvent({ events: [event] }, { id, enrollment, event, eventsBefore }).flatMap(
                    settled => {
                        switch (settled.result) {
                            case "SAVED":
                                return Future.success(undefined);
                            case "NOT_SAVED":
                                return Future.error(statusChangeNotSavedMessage(id, settled.reason));
                            case "COULD_NOT_VERIFY":
                                return Future.error(statusChangeUnconfirmedMessage(id, settled.reason));
                        }
                    }
                );
            })
        );
    }

    /**
     * One POST, then the submission is read back whatever the answer was. Never posted again: a status change is not
     * idempotent for the user (a second event with a new uid would follow on the same status and block the submission),
     * and a lost answer or a 5xx proves nothing. Only a definite refusal is NOT_SAVED.
     */
    private postStatusEvent(
        request: Parameters<D2Api["tracker"]["post"]>[1],
        expected: ExpectedStatusEvent
    ): FutureData<StatusSettled> {
        return this.tryPost(request).flatMap(failure => this.reconcileStatusEvent(expected, failure));
    }

    private reconcileStatusEvent(
        expected: ExpectedStatusEvent,
        failure: PostFailure | undefined
    ): FutureData<StatusSettled> {
        return this.readWithRetry(() => this.readEntities({ trackedEntity: expected.id }))
            .map((entities): StatusSettled => {
                const verdict = verifyStoredStatusEvent(
                    entities.find(item => item.trackedEntity === expected.id),
                    expected
                );
                if (verdict.result !== "NOT_SAVED") return verdict;
                // Nothing stored after a refusal is certain; after a lost answer or a 5xx the write may still land.
                if (!failure)
                    return { result: "COULD_NOT_VERIFY", reason: "DHIS2 accepted the change but nothing is stored" };
                return failure.kind === "refused"
                    ? { result: "NOT_SAVED", reason: failure.message }
                    : {
                          result: "COULD_NOT_VERIFY",
                          reason: `the answer was lost or failed (${failure.message}) and the status change is not stored yet`,
                      };
            })
            .flatMapError(error =>
                Future.success<StatusSettled, string>({
                    result: "COULD_NOT_VERIFY",
                    reason: `the stored state could not be read back: ${error}`,
                })
            );
    }

    /** The stored submission, or the not-prepared error for a key that was read and is absent. Never posts. */
    private requirePrepared(candidate: GlassDataSubmission): FutureData<GlassDataSubmission> {
        return this.readStored(candidate).flatMap(existing => {
            if (existing) return Future.success(existing);
            // Absent. An entity of the org unit with an edited key may be this submission: that is named, not "not prepared".
            return this.refuseBesideUntrustedEntity(candidate).flatMap(() =>
                Future.error<string, GlassDataSubmission>(submissionNotPreparedMessage())
            );
        });
    }

    private readStored(candidate: GlassDataSubmission): FutureData<GlassDataSubmission | undefined> {
        return this.getSpecificDataSubmission(candidate.module, candidate.orgUnit, candidate.period).map(
            pickDataSubmission
        );
    }

    /**
     * One POST, then the derived uid is read back whatever the answer was. Nothing is ever posted a second time.
     * The tracked entity of a submission gets the uid derived from its key (`submissionEntityId`), so two creations
     * that arrive together ask for one id and DHIS2 stores only one: the other is refused (409 E1002) or fails at the
     * database (500, DHIS2 2.41, T1 lab 3 Dec: 271 of 850 requests, always with one complete entity stored). After any
     * answer the derived uid is read back and the result is SAVED, NOT_SAVED or COULD_NOT_VERIFY (`reconcile`).
     * Enrolment and event uids stay random: a caller that loses uses the stored ones (they are read back each time).
     */
    private createOnce(candidate: GlassDataSubmission): FutureData<PreparedCreate> {
        const key = dataSubmissionKey(candidate);
        const id = submissionEntityId(key);
        // `toTrackedEntity` throws on a WHO change of a module with no WHO stage, and this runs inside a Future mapper
        // (a throw there kills the cron server): answer with an error value first.
        if (
            candidate.statusHistory.some(change => stageOfStatusChange(change) === "WHO") &&
            !whoStageOfModule(candidate.module)
        )
            return Future.error(noWhoStageMessage(candidate.module));
        const request = { trackedEntities: [toTrackedEntity({ ...candidate, id })] };

        return this.tryPost(request)
            .flatMap(failure => this.reconcile(candidate, key, id, failure))
            .map((settled): PreparedCreate => {
                switch (settled.result) {
                    case "SAVED":
                        return {
                            result: settled.alreadyStored ? "EXISTS" : "CREATED",
                            submission: settled.submission,
                        };
                    case "NOT_SAVED":
                        return { result: "NOT_SAVED", reason: settled.reason };
                    case "NOT_PREPARED":
                        return { result: "NO_CREATE_RIGHT" };
                    case "COULD_NOT_VERIFY":
                        return { result: "COULD_NOT_VERIFY", reason: settled.reason };
                }
            });
    }

    /**
     * Re-reads the derived uid and checks it (`verifyStoredEntity`), then reads the key as every reader does, so the
     * submission returned is the one all tabs use. `failure` is why the post did not simply succeed, if it did not.
     */
    private reconcile(
        candidate: GlassDataSubmission,
        key: string,
        id: string,
        failure: PostFailure | undefined
    ): FutureData<CreateSettled> {
        const expected = { id, orgUnit: candidate.orgUnit, key };
        const codes = failure?.kind === "refused" ? failure.codes : [];

        return this.readWithRetry(() =>
            this.readEntities({ trackedEntity: id }).flatMap((entities): FutureData<CreateSettled> => {
                const entity = entities.find(item => item.trackedEntity === id);
                const verdict = verifyStoredEntity(entity, expected);
                if (verdict.result === "COULD_NOT_VERIFY") return Future.success(verdict);

                return this.readStored(candidate).map((picked): CreateSettled => {
                    const stored = picked ?? (entity ? parseEntity(entity).submission : undefined);
                    // A refusal that names the uid or key as held means this submission was there before our post.
                    if (stored)
                        return {
                            result: "SAVED",
                            submission: stored,
                            alreadyStored: codes.includes("E1002") || codes.includes("E1064"),
                        };
                    if (codes.includes("E1114"))
                        return {
                            result: "COULD_NOT_VERIFY",
                            reason: `the uid ${id} derived from this key was deleted earlier and cannot be used again`,
                        };
                    if (codes.includes("E1002") || codes.includes("E1064"))
                        return {
                            result: "COULD_NOT_VERIFY",
                            reason: `DHIS2 says the uid or the key is in use, but no matching submission can be read: ${failure?.message}`,
                        };
                    // The account may not create submissions (a country under metadata-first) and none was prepared.
                    if (codes.includes("E1001")) return { result: "NOT_PREPARED" };
                    if (!failure)
                        return {
                            result: "COULD_NOT_VERIFY",
                            reason: "DHIS2 accepted the create but nothing is stored",
                        };
                    // A refusal stores nothing: NOT_SAVED. An answer that was lost or a 5xx proves nothing, and an
                    // empty read does not either (the write may still land): never NOT_SAVED, never posted again.
                    return failure.kind === "refused"
                        ? { result: "NOT_SAVED", reason: failure.message }
                        : {
                              result: "COULD_NOT_VERIFY",
                              reason: `the answer was lost or failed (${failure.message}) and nothing is stored at ${id} yet`,
                          };
                });
            })
        ).flatMapError(error =>
            Future.success<CreateSettled, string>({
                result: "COULD_NOT_VERIFY",
                reason: `the stored state could not be read back: ${error}`,
            })
        );
    }

    /**
     * Runs a read-back up to `1 + readBackoffMs.length` times (3 by default), waiting the listed time before each repeat,
     * and only when the read itself failed. It never posts: while the state is unknown nothing is written again, and the
     * last error is returned for the caller to turn into COULD_NOT_VERIFY.
     */
    private readWithRetry<T>(read: () => FutureData<T>, attempt = 0): FutureData<T> {
        return read().flatMapError(error => {
            const wait = this.readBackoffMs[attempt];
            return wait === undefined
                ? Future.error<string, T>(error)
                : delay(wait).flatMap(() => this.readWithRetry(read, attempt + 1));
        });
    }

    /**
     * A country account may edit the key of its own entity (R-27), so the search for the exact key finds nothing and a
     * second submission would be created beside the edited one. Before creating, every entity registered in the org
     * unit is read (only on this path), and an untrusted one stops the creation: it may be this submission. An edit that
     * keeps the org unit and has no WHO decision cannot be told from a real record and is not caught here.
     */
    private refuseBesideUntrustedEntity(
        candidate: Pick<GlassDataSubmission, "module" | "orgUnit" | "period">
    ): FutureData<void> {
        return this.untrustedBeside(candidate).flatMap(refusal =>
            refusal ? Future.error<string, void>(refusal) : Future.success(undefined)
        );
    }

    /** The text of the refusal when an entity of the org unit may be this submission, or undefined. A failed read fails. */
    private untrustedBeside(
        candidate: Pick<GlassDataSubmission, "module" | "orgUnit" | "period">
    ): FutureData<string | undefined> {
        const candidateKey = dataSubmissionKey(candidate);
        const candidateId = submissionEntityId(candidateKey);
        return this.readEntities({ orgUnit: candidate.orgUnit }).map(entities => {
            const parsed = entities.map(parseEntity);
            // A blocked submission of this very key, or the entity this key's uid belongs to (its key was edited), is
            // this submission: never a second identity beside it. Other blocked submissions have a key to believe.
            const sameSubmission = parsed.find(
                ({ blocked }) => blocked && (blocked.id === candidateId || dataSubmissionKey(blocked) === candidateKey)
            )?.blocked;
            if (sameSubmission) return blockedMessage(sameSubmission);
            const problems = _.compact(parsed.map(({ problem, blocked }) => (blocked ? undefined : problem)));
            return problems.length > 0
                ? `No data submission was created: a stored submission of this organisation unit cannot be trusted and may be this one with a changed key. ${problems.join(
                      "; "
                  )}`
                : undefined;
        });
    }

    /**
     * A blocked submission (trusted key) is returned beside the others; a key that cannot be believed still fails the
     * whole read and names the entity (R-27). A key with a blocked entity is blocked even if a duplicate reads fine.
     */
    private readSubmissions(query: Query): FutureData<DataSubmissionsRead> {
        return this.readEntities(query).flatMap(entities => {
            const parsed = entities.map(parseEntity);
            const problems = _.compact(parsed.map(({ problem, blocked }) => (blocked ? undefined : problem)));
            if (problems.length > 0) return Future.error(problems.join("; "));
            const blocked = _.compact(parsed.map(item => item.blocked));
            const blockedKeys = new Set(blocked.map(dataSubmissionKey));
            const submissions = _.compact(parsed.map(({ submission }) => submission)).filter(
                submission => !blockedKeys.has(dataSubmissionKey(submission))
            );
            return Future.success({ submissions, blocked });
        });
    }

    /**
     * Always asks with an org unit or an entity id: DHIS2 refuses a search with neither (409), and refuses an org unit
     * the user cannot search (403). That refusal reaches the user as an error; it is not an empty list (decision 10 Nov).
     */
    private readEntities(query: Query): FutureData<StoredEntity[]> {
        return this.readPages(query).map(entities =>
            entities
                .filter(entity => !entity.deleted)
                .map(entity => ({ ...entity, enrollments: entity.enrollments?.filter(item => !item.deleted) }))
        );
    }

    /**
     * Deleted rows are asked for (MF-10) and kept only as events: a deleted entity or enrolment is dropped, as it was
     * when DHIS2 hid it, so an admin-deleted duplicate never comes back as a second submission.
     */
    private readPages(query: Query, page = 1, read: StoredEntity[] = []): FutureData<StoredEntity[]> {
        const where =
            "whole" in query
                ? query.whole
                : "trackedEntity" in query
                ? { ouMode: "ACCESSIBLE" as const, trackedEntity: query.trackedEntity }
                : {
                      ouMode: "SELECTED" as const,
                      orgUnit: query.orgUnit,
                      ...(query.filter ? { filter: query.filter } : {}),
                  };

        return apiToFuture(
            this.api.tracker.trackedEntities.get({
                program: ids.program,
                fields,
                includeDeleted: true,
                page,
                pageSize: PAGE_SIZE,
                order: TRACKED_ENTITIES_PAGING_ORDER,
                ...where,
            })
        ).flatMap(response => {
            const entities = [...read, ...response.instances];
            return response.instances.length < PAGE_SIZE
                ? Future.success(entities)
                : this.readPages(query, page + 1, entities);
        });
    }

    /** Posts and reports how it ended instead of failing, so the caller can tell a refusal from an unknown outcome. */
    private tryPost(request: Parameters<D2Api["tracker"]["post"]>[1]): FutureData<PostFailure | undefined> {
        const response = this.api.tracker.post({ importStrategy: "CREATE", atomicMode: "ALL" }, request);
        return Future.fromComputation<string, PostFailure | undefined>(resolve => {
            response
                .getData()
                .then(report => {
                    noteDhis2Response();
                    resolve(
                        report.status === "ERROR"
                            ? {
                                  kind: "refused",
                                  codes: [],
                                  message: `Error saving data submission: ${report.message}`,
                              }
                            : undefined
                    );
                })
                .catch(error => {
                    const failure = classifyPostFailure(error);
                    // Never log the request itself: its headers carry the credentials or access token.
                    console.error(
                        `API request failed: tracker post status=${error?.response?.status ?? "none"}: ${
                            failure.message
                        }`
                    );
                    resolve(failure);
                });
            return response.cancel;
        });
    }

    private writes = new WriteQueue();
}

function delay(ms: number): FutureData<void> {
    return Future.fromComputation<string, void>(resolve => {
        const timer = setTimeout(() => resolve(undefined), ms);
        return () => clearTimeout(timer);
    });
}
