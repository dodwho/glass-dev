import { TrackerImportResult } from "../entities/data-entry/TrackerImportResult";
import { FutureData } from "../entities/Future";
import { ImportStrategy } from "../entities/data-entry/DataValuesSaveSummary";
import { Id } from "../entities/Ref";
import { TrackerPostRequest } from "../entities/TrackedEntityInstance";

export interface TrackerRepository {
    import(
        req: TrackerPostRequest,
        options: {
            action: ImportStrategy;
            async?: boolean;
            skipSideEffects?: boolean;
            /** Only for payloads whose objects all carry client-generated ids, so that a resend cannot duplicate. */
            retryTransientErrors?: boolean;
        }
    ): FutureData<TrackerImportResult>;
    getProgramMetadata(programID: string, programStageId: string): FutureData<any>;
    getExistingTrackedEntities(
        trackedEntityIds: Id[],
        trackedEntityType: Id
    ): FutureData<{ trackedEntity: Id; orgUnit: Id }[]>;
    /** As getExistingTrackedEntities, with the programs each record is enrolled in (any enrollment date). */
    getExistingTrackedEntitiesWithPrograms(
        trackedEntityIds: Id[],
        trackedEntityType: Id
    ): FutureData<{ trackedEntity: Id; orgUnit: Id; programs: Id[] }[]>;
    /** The listed events of the program that exist, with their org unit and program. Fails on an unreadable answer. */
    getExistingEvents(eventIds: Id[], programId: Id): FutureData<{ event: Id; orgUnit: Id; program: Id }[]>;
}
