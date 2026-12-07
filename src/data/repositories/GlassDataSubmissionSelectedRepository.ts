import { Future, FutureData } from "../../domain/entities/Future";
import {
    DataSubmissionsRead,
    GlassDataSubmission,
    StatusChange,
    StatusChangedBy,
} from "../../domain/entities/GlassDataSubmission";
import { GlassGeneralInfo } from "../../domain/entities/GlassGeneralInfo";
import { GlassDataSubmissionsRepository } from "../../domain/repositories/GlassDataSubmissionRepository";
import { D2Api } from "../../types/d2-api";
import { DataStoreClient } from "../data-store/DataStoreClient";
import { DataStoreKeys } from "../data-store/DataStoreKeys";
import { GlassDataSubmissionsDefaultRepository } from "./GlassDataSubmissionDefaultRepository";
import { GlassDataSubmissionProgramRepository } from "./GlassDataSubmissionProgramRepository";

/**
 * The one place that builds the data submissions repository. The app and every script use it, so none of them can pick
 * a store of its own and miss the `dataSubmissionsStore` setting.
 */
export function getGlassDataSubmissionRepository(api: D2Api, dataStoreClient: DataStoreClient) {
    return new GlassDataSubmissionSelectedRepository(
        dataStoreClient,
        new GlassDataSubmissionsDefaultRepository(dataStoreClient),
        new GlassDataSubmissionProgramRepository(api, dataStoreClient)
    );
}

/**
 * Sends each call to the DataStore adapter or the program adapter, as `dataSubmissionsStore` in `glass/general` says
 * (missing means the DataStore). The setting is read on every call, not once per page: after the cutover (SUB-7) a tab
 * opened before it must not go on writing to the old store. An unknown value is an error, never a silent default.
 */
export class GlassDataSubmissionSelectedRepository implements GlassDataSubmissionsRepository {
    constructor(
        private dataStoreClient: DataStoreClient,
        private dataStoreRepository: GlassDataSubmissionsRepository,
        private programRepository: GlassDataSubmissionsRepository
    ) {}

    getSpecificDataSubmission(module: string, orgUnit: string, period: string): FutureData<GlassDataSubmission[]> {
        return this.use(repository => repository.getSpecificDataSubmission(module, orgUnit, period));
    }

    getDataSubmissionsByModuleAndOU(module: string, orgUnit: string): FutureData<DataSubmissionsRead> {
        return this.use(repository => repository.getDataSubmissionsByModuleAndOU(module, orgUnit));
    }

    getOpenDataSubmissionsByOU(orgUnit: string, period: string): FutureData<DataSubmissionsRead> {
        return this.use(repository => repository.getOpenDataSubmissionsByOU(orgUnit, period));
    }

    getOrCreate(candidate: GlassDataSubmission): FutureData<GlassDataSubmission> {
        return this.use(repository => repository.getOrCreate(candidate));
    }

    saveMultiple(dataSubmissions: GlassDataSubmission[]): FutureData<void> {
        return this.use(repository => repository.saveMultiple(dataSubmissions));
    }

    changeStatus(id: string, change: StatusChange, changedBy: StatusChangedBy): FutureData<void> {
        return this.use(repository => repository.changeStatus(id, change, changedBy));
    }

    private use<T>(call: (repository: GlassDataSubmissionsRepository) => FutureData<T>): FutureData<T> {
        return this.dataStoreClient.getObject<GlassGeneralInfo>(DataStoreKeys.GENERAL).flatMap(general => {
            const store = general?.dataSubmissionsStore ?? "datastore";
            if (store === "datastore") return call(this.dataStoreRepository);
            if (store === "program") return call(this.programRepository);
            return Future.error(`Unknown dataSubmissionsStore "${store}" in the general settings`);
        });
    }
}
