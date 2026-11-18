import _ from "lodash";
import { CancelableResponse } from "@eyeseetea/d2-api/repositories/CancelableResponse";
import { Future, FutureData } from "../../domain/entities/Future";
import {
    GlassDataSubmission,
    pickDataSubmission,
    StatusChange,
    StatusChangedBy,
    statusConflictMessage,
    withoutModulesWithoutOpenSubmissions,
} from "../../domain/entities/GlassDataSubmission";
import { GlassModule } from "../../domain/entities/GlassModule";
import { GlassDataSubmissionsRepository } from "../../domain/repositories/GlassDataSubmissionRepository";
import { D2Api } from "../../types/d2-api";
import { apiToFuture } from "../../utils/futures";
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
    parseDataSubmissionKey,
    StoredStageEvent,
    toStageEvent,
    toTrackedEntity,
} from "./utils/dataSubmissionsProgram";
import { WriteQueue } from "./utils/WriteQueue";
import { TRACKED_ENTITIES_PAGING_ORDER } from "./utils/pagingOrder";

const ids = dataSubmissionsProgramIds;

/** Above the answer of every query below; a full page still makes the read ask for the next one (DHIS2 stops silently). */
const PAGE_SIZE = 500;

const fields = {
    trackedEntity: true,
    orgUnit: true,
    attributes: { attribute: true, value: true },
    enrollments: {
        enrollment: true,
        program: true,
        events: { programStage: true, occurredAt: true, status: true, dataValues: { dataElement: true, value: true } },
    },
} as const;

type Query =
    | { orgUnit: string; filter: string }
    // A status change knows only the submission id, so it asks for that entity among those the user can reach.
    | { trackedEntity: string };

type StoredEntity = {
    trackedEntity?: string;
    orgUnit?: string;
    attributes?: { attribute?: string; value?: string }[];
    enrollments?: { enrollment?: string; program?: string; events?: StoredStageEvent[] }[];
};

type ParsedEntity = { submission?: GlassDataSubmission; enrollment?: string; problem?: string };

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

/** DHIS2 puts the reason for a refused import (for example no write access to a stage) in the report, not in `message`. */
function refusalMessage(error: unknown): string | undefined {
    const report = (error as { response?: { data?: { validationReport?: { errorReports?: { message?: string }[] } } } })
        ?.response?.data?.validationReport;
    const messages = _.compact(report?.errorReports?.map(errorReport => errorReport.message));
    return messages.length ? messages.join("; ") : undefined;
}

/**
 * Data submissions in the submissions tracker program (roadmap SUB-3): one tracked entity per submission, one event per
 * status change. Chosen instead of the DataStore adapter by the setting in `glass/general`, see
 * `GlassDataSubmissionSelectedRepository`.
 */
export class GlassDataSubmissionProgramRepository implements GlassDataSubmissionsRepository {
    constructor(private api: D2Api, private dataStoreClient: DataStoreClient) {}

    getSpecificDataSubmission(module: string, orgUnit: string, period: string): FutureData<GlassDataSubmission[]> {
        const key = dataSubmissionKey({ module, orgUnit, period });
        return this.readSubmissions({ orgUnit, filter: `${ids.keyAttribute}:eq:${key}` });
    }

    getDataSubmissionsByModuleAndOU(module: string, orgUnit: string): FutureData<GlassDataSubmission[]> {
        return this.readSubmissions({ orgUnit, filter: `${ids.keyAttribute}:sw:${module}|` });
    }

    getOpenDataSubmissionsByOU(orgUnit: string, period: string): FutureData<GlassDataSubmission[]> {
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

                const { submission, enrollment, problem } = parseEntity(entity);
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
                return this.post({
                    events: [{ ...toStageEvent(submission, statusChange), enrollment, trackedEntity: id }],
                });
            })
        );
    }

    /**
     * A creation that arrives after another tab's is refused by DHIS2 (E1064). Two that arrive together are not: DHIS2
     * checks the key before it saves (DEV, 10 Nov: two parallel creations stored two entities). So after creating, the
     * key is read again and the submission every reader picks is returned (`pickDataSubmission`): both tabs then use
     * the same id for their uploads. A duplicate that slips through stays stored and is left for the data health check.
     */
    private getOrCreateNow(candidate: GlassDataSubmission): FutureData<GlassDataSubmission> {
        const readStored = () =>
            this.getSpecificDataSubmission(candidate.module, candidate.orgUnit, candidate.period).map(
                pickDataSubmission
            );

        return readStored().flatMap(existing => {
            if (existing) return Future.success(existing);
            return this.post({ trackedEntities: [toTrackedEntity(candidate)] })
                .flatMap(() => readStored().map(created => created ?? candidate))
                .flatMapError(error =>
                    readStored().flatMap(created => (created ? Future.success(created) : Future.error(error)))
                );
        });
    }

    private readSubmissions(query: Query): FutureData<GlassDataSubmission[]> {
        return this.readEntities(query).flatMap(entities => {
            const parsed = entities.map(parseEntity);
            const problems = _.compact(parsed.map(({ problem }) => problem));
            return problems.length > 0
                ? Future.error(problems.join("; "))
                : Future.success(_.compact(parsed.map(({ submission }) => submission)));
        });
    }

    /**
     * Always asks with an org unit or an entity id: DHIS2 refuses a search with neither (409), and refuses an org unit
     * the user cannot search (403). That refusal reaches the user as an error; it is not an empty list (decision 10 Nov).
     */
    private readEntities(query: Query, page = 1, read: StoredEntity[] = []): FutureData<StoredEntity[]> {
        const where =
            "trackedEntity" in query
                ? { ouMode: "ACCESSIBLE" as const, trackedEntity: query.trackedEntity }
                : { ouMode: "SELECTED" as const, orgUnit: query.orgUnit, filter: query.filter };

        return apiToFuture(
            this.api.tracker.trackedEntities.get({
                program: ids.program,
                fields,
                page,
                pageSize: PAGE_SIZE,
                order: TRACKED_ENTITIES_PAGING_ORDER,
                ...where,
            })
        ).flatMap(response => {
            const entities = [...read, ...response.instances];
            return response.instances.length < PAGE_SIZE
                ? Future.success(entities)
                : this.readEntities(query, page + 1, entities);
        });
    }

    private post(request: Parameters<D2Api["tracker"]["post"]>[1]): FutureData<void> {
        const response = this.api.tracker.post({ importStrategy: "CREATE", atomicMode: "ALL" }, request);
        const withReason = CancelableResponse.build({
            cancel: response.cancel,
            response: () =>
                response.response().catch(error => {
                    throw new Error(refusalMessage(error) ?? error?.message);
                }),
        });
        return apiToFuture(withReason).flatMap(report =>
            report.status === "ERROR"
                ? Future.error(`Error saving data submission: ${report.message}`)
                : Future.success(undefined)
        );
    }

    private writes = new WriteQueue();
}
