import _ from "lodash";
import { getD2APiFromInstance } from "../../utils/d2-api";
import { Instance } from "../entities/Instance";
import { Future, FutureData } from "../../domain/entities/Future";
import { D2Api } from "@eyeseetea/d2-api/2.41";
import { TrackerRepository } from "../../domain/repositories/TrackerRepository";
import { ImportStrategy } from "../../domain/entities/data-entry/DataValuesSaveSummary";
import { apiToFuture } from "../../utils/futures";
import { TrackerPostResponse } from "@eyeseetea/d2-api/api/tracker";
import { importApiTracker, retryOnTransientError } from "./utils/importApiTracker";
import { Id } from "../../domain/entities/Ref";
import { TrackerPostRequest } from "../../domain/entities/TrackedEntityInstance";

const CHUNKED_SIZE = 100;
export class TrackerDefaultRepository implements TrackerRepository {
    private api: D2Api;

    constructor(instance: Instance) {
        this.api = getD2APiFromInstance(instance);
    }

    import(
        req: TrackerPostRequest,
        options: { action: ImportStrategy; async?: boolean; skipSideEffects?: boolean; retryTransientErrors?: boolean }
    ): FutureData<TrackerPostResponse> {
        console.log("Importing tracker data with action:", options.action);
        return importApiTracker(this.api, req, options);
    }

    // Looked up by tracked entity type, not program, so a tracked entity is found even without an enrollment.
    getExistingTrackedEntities(
        trackedEntityIds: Id[],
        trackedEntityType: Id
    ): FutureData<{ trackedEntity: Id; orgUnit: Id }[]> {
        return this.getTrackedEntitiesOfType<{ trackedEntity: Id; orgUnit: Id }>(
            trackedEntityIds,
            trackedEntityType,
            "trackedEntity,orgUnit"
        );
    }

    // No enrollment date filter: a record enrolled in the future or with no enrollment is still found.
    getExistingTrackedEntitiesWithPrograms(
        trackedEntityIds: Id[],
        trackedEntityType: Id
    ): FutureData<{ trackedEntity: Id; orgUnit: Id; programs: Id[] }[]> {
        type Found = { trackedEntity: Id; orgUnit: Id; enrollments?: { program?: Id }[] };
        return this.getTrackedEntitiesOfType<Found>(
            trackedEntityIds,
            trackedEntityType,
            "trackedEntity,orgUnit,enrollments[program]"
        ).flatMap(found =>
            // An enrollment without a program is an unexpected answer, not "no enrollment"
            found.every(({ enrollments }) => (enrollments ?? []).every(({ program }) => program))
                ? Future.success(
                      found.map(({ trackedEntity, orgUnit, enrollments }) => ({
                          trackedEntity,
                          orgUnit,
                          programs: _.compact((enrollments ?? []).map(({ program }) => program)),
                      }))
                  )
                : Future.error("Unexpected response when looking up the programs of tracked entities")
        );
    }

    private getTrackedEntitiesOfType<Found>(
        trackedEntityIds: Id[],
        trackedEntityType: Id,
        fields: string
    ): FutureData<Found[]> {
        type Response = { instances?: Found[]; trackedEntities?: Found[] };

        return Future.sequential(
            _.chunk(trackedEntityIds, CHUNKED_SIZE).map(idsChunk =>
                apiToFuture(
                    retryOnTransientError(() =>
                        this.api.get<Response>("/tracker/trackedEntities", {
                            trackedEntity: idsChunk.join(";"),
                            trackedEntityType,
                            fields,
                            pageSize: CHUNKED_SIZE,
                            ouMode: "ALL",
                        })
                    )
                ).flatMap(response => {
                    // An unexpected answer must never be read as "none of these exist".
                    const found = response.trackedEntities ?? response.instances;
                    return Array.isArray(found)
                        ? Future.success<Found[], string>(found)
                        : Future.error<string, Found[]>("Unexpected response when looking up tracked entities");
                })
            )
        ).map(_.flatten);
    }

    getExistingEvents(eventIds: Id[], programId: Id): FutureData<{ event: Id; orgUnit: Id; program: Id }[]> {
        return Future.sequential(
            _(eventIds)
                .chunk(CHUNKED_SIZE)
                .map(eventIdsChunk =>
                    apiToFuture(
                        this.api.tracker.events.get({
                            event: eventIdsChunk.join(";"),
                            fields: { event: true, orgUnit: true, program: true },
                            program: programId,
                            pageSize: CHUNKED_SIZE,
                        })
                    ).flatMap(response => {
                        // An unexpected answer must never be read as "none of these exist".
                        const instances: unknown = response.instances;
                        return Array.isArray(instances)
                            ? Future.success<{ event: Id; orgUnit: Id; program: Id }[], string>(instances)
                            : Future.error<string, { event: Id; orgUnit: Id; program: Id }[]>(
                                  "Unexpected response when looking up events"
                              );
                    })
                )
                .value()
        ).map(_.flatten);
    }

    public getProgramMetadata(programID: string, programStageId: string): FutureData<any> {
        return apiToFuture(
            this.api.models.programs.get({
                fields: {
                    id: true,
                    programStages: {
                        id: true,
                        name: true,
                        programStageDataElements: {
                            dataElement: {
                                id: true,
                                name: true,
                                code: true,
                                valueType: true,
                                optionSetValue: true,
                                optionSet: { options: { name: true, code: true } },
                            },
                        },
                    },
                    programTrackedEntityAttributes: {
                        trackedEntityAttribute: {
                            id: true,
                            name: true,
                            code: true,
                            valueType: true,
                            optionSetValue: true,
                            optionSet: { options: { name: true, code: true } },
                        },
                    },
                },
                filter: { id: { eq: programID } },
            })
        ).map(response => {
            const programStage = response.objects[0]?.programStages.find(ps => ps.id === programStageId);
            return {
                programAttributes: response.objects[0]?.programTrackedEntityAttributes.map(
                    atr => atr.trackedEntityAttribute
                ),
                programStageDataElements: programStage?.programStageDataElements.map(de => de.dataElement),
            };
        });
    }
}
