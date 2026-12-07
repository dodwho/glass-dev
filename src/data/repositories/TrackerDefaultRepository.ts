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

    // The id lookups use the plural id names joined by "," (and orgUnitMode, not ouMode, for tracked entities): the
    // singular names are ignored by DHIS2 2.43 and refused next to the plural ones by 2.41. Raw `api.get` because
    // d2-api's types do not have these names, and its wrappers turn an answer with no collection into an empty list.
    // orgUnitMode=ALL needs the all-org-units search authority: when the server refuses, the error is passed on, never
    // retried with a narrower scope.
    private getTrackedEntitiesOfType<Found extends { trackedEntity: Id }>(
        trackedEntityIds: Id[],
        trackedEntityType: Id,
        fields: string
    ): FutureData<Found[]> {
        return Future.sequential(
            _.chunk(trackedEntityIds, CHUNKED_SIZE).map(idsChunk =>
                apiToFuture(
                    retryOnTransientError(() =>
                        this.api.get<LookupResponse<Found>>("/tracker/trackedEntities", {
                            trackedEntities: idsChunk.join(","),
                            trackedEntityType,
                            fields,
                            pageSize: CHUNKED_SIZE,
                            orgUnitMode: "ALL",
                        })
                    )
                ).flatMap(response => readLookup(response, "trackedEntities", "trackedEntity", "tracked entities"))
            )
        ).map(_.flatten);
    }

    // No org-unit mode: the events lookup is by id and program only.
    getExistingEvents(eventIds: Id[], programId: Id): FutureData<{ event: Id; orgUnit: Id; program: Id }[]> {
        type Found = { event: Id; orgUnit: Id; program: Id };
        return Future.sequential(
            _.chunk(eventIds, CHUNKED_SIZE).map(idsChunk =>
                apiToFuture(
                    this.api.get<LookupResponse<Found>>("/tracker/events", {
                        events: idsChunk.join(","),
                        fields: "event,orgUnit,program",
                        program: programId,
                        pageSize: CHUNKED_SIZE,
                    })
                ).flatMap(response => readLookup(response, "events", "event", "events"))
            )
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

type LookupResponse<Found> = { instances?: Found[]; trackedEntities?: Found[]; events?: Found[] };

/**
 * The records of a lookup answer. An unexpected answer must never be read as "none of these exist", and neither must an
 * item that cannot be matched to a requested id: every item needs a non-blank text under `idKey`, or the lookup fails.
 */
function readLookup<Found extends { [key in IdKey]: Id }, IdKey extends "trackedEntity" | "event">(
    response: LookupResponse<Found>,
    key: "trackedEntities" | "events",
    idKey: IdKey,
    what: string
): FutureData<Found[]> {
    const found: unknown = response?.[key] ?? response?.instances;
    const hasUsableId = (item: unknown): boolean => {
        const id = (item as Partial<Record<IdKey, unknown>> | null)?.[idKey];
        return typeof id === "string" && id.trim() !== "";
    };
    return Array.isArray(found) && found.every(hasUsableId)
        ? Future.success<Found[], string>(found)
        : Future.error<string, Found[]>(`Unexpected response when looking up ${what}`);
}
