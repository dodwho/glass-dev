import { Future, FutureData } from "../../domain/entities/Future";
import {
    DataSubmissionsRead,
    GlassDataSubmission,
    isSameDataSubmissionKey,
    pickDataSubmission,
    StatusChange,
    StatusChangedBy,
    statusChangeUnconfirmedMessage,
    statusConflictMessage,
    withoutModulesWithoutOpenSubmissions,
} from "../../domain/entities/GlassDataSubmission";
import { GlassModule } from "../../domain/entities/GlassModule";
import { GlassDataSubmissionsRepository } from "../../domain/repositories/GlassDataSubmissionRepository";
import { DataStoreClient } from "../data-store/DataStoreClient";
import { DataStoreKeys } from "../data-store/DataStoreKeys";
import { WriteQueue } from "./utils/WriteQueue";

export class GlassDataSubmissionsDefaultRepository implements GlassDataSubmissionsRepository {
    constructor(private dataStoreClient: DataStoreClient) {}

    getSpecificDataSubmission(module: string, orgUnit: string, period: string): FutureData<GlassDataSubmission[]> {
        return this.dataStoreClient.getObjectsFilteredByProps<GlassDataSubmission>(
            DataStoreKeys.DATA_SUBMISSIONS,
            new Map<keyof GlassDataSubmission, unknown>([
                ["module", module],
                ["orgUnit", orgUnit],
                ["period", period],
            ])
        );
    }

    getDataSubmissionsByModuleAndOU(module: string, orgUnit: string): FutureData<DataSubmissionsRead> {
        return this.dataStoreClient
            .getObjectsFilteredByProps<GlassDataSubmission>(
                DataStoreKeys.DATA_SUBMISSIONS,
                new Map<keyof GlassDataSubmission, unknown>([
                    ["module", module],
                    ["orgUnit", orgUnit],
                ])
            )
            .map(submissions => ({ submissions, blocked: [] }));
    }

    getOpenDataSubmissionsByOU(orgUnit: string, period: string): FutureData<DataSubmissionsRead> {
        return Future.joinObj({
            dataSubmissions: this.dataStoreClient.getObjectsFilteredByProps<GlassDataSubmission>(
                DataStoreKeys.DATA_SUBMISSIONS,
                new Map<keyof GlassDataSubmission, unknown>([
                    ["period", period],
                    ["orgUnit", orgUnit],
                ])
            ),
            modules: this.dataStoreClient.listCollection<GlassModule>(DataStoreKeys.MODULES),
        }).map(({ dataSubmissions, modules }) =>
            withoutModulesWithoutOpenSubmissions({ submissions: dataSubmissions, blocked: [] }, modules)
        );
    }

    getOrCreate(candidate: GlassDataSubmission): FutureData<GlassDataSubmission> {
        return this.writes.run(() =>
            this.dataStoreClient
                .listCollection<GlassDataSubmission>(DataStoreKeys.DATA_SUBMISSIONS)
                .flatMap(dataSubmissions => {
                    const existing = pickDataSubmission(
                        dataSubmissions.filter(ds => isSameDataSubmissionKey(ds, candidate))
                    );
                    if (existing) return Future.success(existing);
                    return this.dataStoreClient
                        .saveObject(DataStoreKeys.DATA_SUBMISSIONS, [...dataSubmissions, candidate])
                        .map(() => candidate);
                })
        );
    }

    saveMultiple(dataSubmissions: GlassDataSubmission[]): FutureData<void> {
        return this.writes.run(() =>
            this.dataStoreClient.listCollection(DataStoreKeys.DATA_SUBMISSIONS).flatMap(existingDataSubmissions => {
                //Adding an extra check, to ensure duplicate data submissions are never created.
                //Every data submission should have a unique combination of module, orgUnit and period.
                const newDataSubmissions = dataSubmissions
                    .map(ds => {
                        const typedSubmissions = existingDataSubmissions as GlassDataSubmission[];
                        const alreadyExists = typedSubmissions.find(
                            d => d.module === ds.module && d.orgUnit === ds.orgUnit && d.period === ds.period
                        );
                        if (alreadyExists) return null;
                        else return ds;
                    })
                    .filter(n => n);

                return this.dataStoreClient.saveObject(DataStoreKeys.DATA_SUBMISSIONS, [
                    ...existingDataSubmissions,
                    ...newDataSubmissions,
                ]);
            })
        );
    }

    changeStatus(id: string, change: StatusChange, changedBy: StatusChangedBy): FutureData<void> {
        return this.writes.run(() =>
            this.dataStoreClient
                .listCollection<GlassDataSubmission>(DataStoreKeys.DATA_SUBMISSIONS)
                .flatMap(dataSubmissions => {
                    const dataSubmission = dataSubmissions?.find(ds => ds.id === id);
                    if (!dataSubmission) return Future.error("Data Submission does not exist");
                    if (!change.from.includes(dataSubmission.status))
                        return Future.error(statusConflictMessage(dataSubmission.status, change));

                    dataSubmission.statusHistory.push({
                        from: dataSubmission.status,
                        to: change.to,
                        changedAt: new Date().toISOString(),
                        changedBy,
                    });
                    dataSubmission.status = change.to;
                    // The write was sent: a failure here does not say whether the list was saved.
                    return this.dataStoreClient
                        .saveObject(DataStoreKeys.DATA_SUBMISSIONS, dataSubmissions)
                        .flatMapError(error => Future.error(statusChangeUnconfirmedMessage(id, String(error))));
                })
        );
    }

    /**
     * Each write reads the whole list, changes it and saves it back, so two writes from the same page must not run
     * together (each would save its own copy and lose the other's change). The DataStore has no compare-and-set, so
     * writers in other tabs or on other machines are not covered.
     */
    private writes = new WriteQueue();
}
