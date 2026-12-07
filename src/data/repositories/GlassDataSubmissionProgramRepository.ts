import _ from "lodash";
import { Future, FutureData } from "../../domain/entities/Future";
import {
    BlockedDataSubmission,
    blockedMessage,
    DataSubmissionsRead,
    GlassDataSubmission,
    pickDataSubmission,
    StatusChange,
    StatusChangedBy,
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
    nextChangedAt,
    problemInEvents,
    problemInKey,
    problemInStatusChain,
    parseDataSubmissionKey,
    StoredStageEvent,
    toStageEvent,
    toTrackedEntity,
} from "./utils/dataSubmissionsProgram";
import { submissionEntityId } from "./utils/submissionId";
import {
    classifyPostFailure,
    ExpectedStatusEvent,
    PostFailure,
    verifyStoredEntity,
    verifyStoredStatusEvent,
} from "./utils/submissionReconciliation";
import { WriteQueue } from "./utils/WriteQueue";
import { TRACKED_ENTITIES_PAGING_ORDER } from "./utils/pagingOrder";

const ids = dataSubmissionsProgramIds;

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
    | { trackedEntity: string };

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
    const historyProblem = key && keyParts ? problemInStatusChain(entity.orgUnit, enrollment?.events ?? []) : undefined;
    if (historyProblem) {
        const problem = `Data submission ${entity.trackedEntity ?? "(no id)"}: ${historyProblem}`;
        // An entity with no id cannot be shown or quoted: it keeps the wider scope (the read of the org unit fails).
        return keyParts && entity.trackedEntity
            ? { problem, blocked: { id: entity.trackedEntity, ...keyParts, diagnostic: problem } }
            : { problem };
    }
    const statusHistory = historyFromEvents(enrollment?.events ?? []);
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

/** How a create ended: what it left stored, and whether doing it again can help. Never a raw HTTP status. */
type CreateSettled =
    | { result: "SAVED"; submission: GlassDataSubmission }
    | { result: "NOT_SAVED"; reason: string; retry: boolean }
    | { result: "NOT_PREPARED" }
    | { result: "COULD_NOT_VERIFY"; reason: string };

/** How a status change ended; `retry` says whether posting the same event again can help. */
type StatusSettled =
    | { result: "SAVED" }
    | { result: "NOT_SAVED"; reason: string; retry: boolean }
    | { result: "COULD_NOT_VERIFY"; reason: string };

/** A create is posted once and retried at most this many times, and only when it is known not to be stored. */
const DEFAULT_RETRY_BACKOFF_MS = [250, 750];

/** A failed read-back is repeated at most twice (3 reads), never with a write in between. */
const DEFAULT_READ_BACKOFF_MS = [250, 750];

/**
 * Data submissions in the submissions tracker program (roadmap SUB-3): one tracked entity per submission, one event per
 * status change. Chosen instead of the DataStore adapter by the setting in `glass/general`, see
 * `GlassDataSubmissionSelectedRepository`.
 */
export class GlassDataSubmissionProgramRepository implements GlassDataSubmissionsRepository {
    /**
     * `retryBackoffMs`: one wait before each retry of a create known not to be stored; its length is the retry limit.
     * `readBackoffMs`: one wait before each repeat of a failed read-back (never a write); 2 waits = 3 reads at most.
     */
    constructor(
        private api: D2Api,
        private dataStoreClient: DataStoreClient,
        private retryBackoffMs: number[] = DEFAULT_RETRY_BACKOFF_MS,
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

    getOrCreate(candidate: GlassDataSubmission): FutureData<GlassDataSubmission> {
        return this.writes.run(() => this.getOrCreateNow(candidate));
    }

    saveMultiple(dataSubmissions: GlassDataSubmission[]): FutureData<void> {
        return this.writes.run(() =>
            Future.sequential(dataSubmissions.map(dataSubmission => this.getOrCreateNow(dataSubmission))).map(
                () => undefined
            )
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
                const event = { ...toStageEvent(submission, statusChange), enrollment, trackedEntity: id };
                const eventsBefore = new Set(
                    _.compact(
                        entity.enrollments
                            ?.find(item => item.enrollment === enrollment)
                            ?.events?.map(storedEvent => storedEvent.event)
                    )
                );
                return this.postStatusEvent({ events: [event] }, { id, enrollment, event, eventsBefore }, 0).flatMap(
                    settled => {
                        switch (settled.result) {
                            case "SAVED":
                                return Future.success(undefined);
                            case "NOT_SAVED":
                                return Future.error(
                                    `Data submission ${id}: the status change was not saved: ${settled.reason}`
                                );
                            case "COULD_NOT_VERIFY":
                                return Future.error(
                                    `Data submission ${id} could not be confirmed (${settled.reason}). Reload the page ` +
                                        `and check its status before trying again; do not repeat the action.`
                                );
                        }
                    }
                );
            })
        );
    }

    /**
     * Posts the status event, reads the submission back whatever the answer was, and posts the SAME event again only
     * when the read proves it is not stored and the answer was ambiguous (5xx, timeout, lost response). The event uid is
     * kept, so a duplicate is refused by DHIS2 (E1030) instead of stored twice. Same bounds as the create.
     */
    private postStatusEvent(
        request: Parameters<D2Api["tracker"]["post"]>[1],
        expected: ExpectedStatusEvent,
        retriesDone: number
    ): FutureData<StatusSettled> {
        return this.tryPost(request).flatMap(failure =>
            this.reconcileStatusEvent(expected, failure).flatMap(settled => {
                const wait = this.retryBackoffMs[retriesDone];
                return settled.result === "NOT_SAVED" && settled.retry && wait !== undefined
                    ? delay(wait).flatMap(() => this.postStatusEvent(request, expected, retriesDone + 1))
                    : Future.success(settled);
            })
        );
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
                return failure
                    ? { result: "NOT_SAVED", reason: failure.message, retry: failure.kind === "ambiguous" }
                    : { result: "COULD_NOT_VERIFY", reason: "DHIS2 accepted the change but nothing is stored" };
            })
            .flatMapError(error =>
                Future.success<StatusSettled, string>({
                    result: "COULD_NOT_VERIFY",
                    reason: `the stored state could not be read back: ${error}`,
                })
            );
    }

    /**
     * The tracked entity of a submission gets the uid derived from its key (`submissionEntityId`), so two creations
     * that arrive together ask for one id and DHIS2 stores only one: the other is refused (409 E1002) or fails at the
     * database (500, DHIS2 2.41, T1 lab 3 Dec: 271 of 850 requests, always with one complete entity stored). After any
     * answer the derived uid is read back and the result is SAVED, NOT_SAVED or COULD_NOT_VERIFY (`createOnce`).
     * Enrolment and event uids stay random: a caller that loses uses the stored ones (they are read back each time).
     */
    private getOrCreateNow(candidate: GlassDataSubmission): FutureData<GlassDataSubmission> {
        return this.readStored(candidate).flatMap(existing => {
            if (existing) return Future.success(existing);
            return this.refuseBesideUntrustedEntity(candidate).flatMap(() => this.createOnce(candidate));
        });
    }

    private readStored(candidate: GlassDataSubmission): FutureData<GlassDataSubmission | undefined> {
        return this.getSpecificDataSubmission(candidate.module, candidate.orgUnit, candidate.period).map(
            pickDataSubmission
        );
    }

    private createOnce(candidate: GlassDataSubmission): FutureData<GlassDataSubmission> {
        const key = dataSubmissionKey(candidate);
        const id = submissionEntityId(key);
        const request = { trackedEntities: [toTrackedEntity({ ...candidate, id })] };

        return this.postAndReconcile(request, candidate, key, id, 0).flatMap(settled => {
            switch (settled.result) {
                case "SAVED":
                    return Future.success(settled.submission);
                case "NOT_SAVED":
                    return Future.error(`Data submission ${key} was not saved: ${settled.reason}`);
                case "NOT_PREPARED":
                    return Future.error(submissionNotPreparedMessage());
                case "COULD_NOT_VERIFY":
                    return Future.error(
                        `Data submission ${key} could not be confirmed (${settled.reason}). Reload the page and check ` +
                            `it before trying again; do not repeat the action.`
                    );
            }
        });
    }

    /** Posts the create, reads the derived uid back whatever the answer was, and retries only a create that is NOT_SAVED. */
    private postAndReconcile(
        request: Parameters<D2Api["tracker"]["post"]>[1],
        candidate: GlassDataSubmission,
        key: string,
        id: string,
        retriesDone: number
    ): FutureData<CreateSettled> {
        return this.tryPost(request).flatMap(failure =>
            this.reconcile(candidate, key, id, failure).flatMap(settled => {
                const wait = this.retryBackoffMs[retriesDone];
                return settled.result === "NOT_SAVED" && settled.retry && wait !== undefined
                    ? delay(wait).flatMap(() => this.postAndReconcile(request, candidate, key, id, retriesDone + 1))
                    : Future.success(settled);
            })
        );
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
                    if (stored) return { result: "SAVED", submission: stored };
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
                    return {
                        result: "NOT_SAVED",
                        reason: failure.message,
                        // A refusal stores nothing and would be refused again: only an ambiguous answer is worth a retry.
                        retry: failure.kind === "ambiguous",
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
    private refuseBesideUntrustedEntity(candidate: GlassDataSubmission): FutureData<void> {
        const candidateKey = dataSubmissionKey(candidate);
        const candidateId = submissionEntityId(candidateKey);
        return this.readEntities({ orgUnit: candidate.orgUnit }).flatMap(entities => {
            const parsed = entities.map(parseEntity);
            // A blocked submission of this very key, or the entity this key's uid belongs to (its key was edited), is
            // this submission: never a second identity beside it. Other blocked submissions have a key to believe.
            const sameSubmission = parsed.find(
                ({ blocked }) => blocked && (blocked.id === candidateId || dataSubmissionKey(blocked) === candidateKey)
            )?.blocked;
            if (sameSubmission) return Future.error(blockedMessage(sameSubmission));
            const problems = _.compact(parsed.map(({ problem, blocked }) => (blocked ? undefined : problem)));
            return problems.length > 0
                ? Future.error(
                      `No data submission was created: a stored submission of this organisation unit cannot be trusted and may be this one with a changed key. ${problems.join(
                          "; "
                      )}`
                  )
                : Future.success(undefined);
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
            "trackedEntity" in query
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
