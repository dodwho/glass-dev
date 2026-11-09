import { Future, FutureData } from "../../domain/entities/Future";
import {
    GlassDataSubmission,
    isSameDataSubmissionKey,
    pickDataSubmission,
    StatusChange,
    StatusChangedBy,
    statusConflictMessage,
} from "../../domain/entities/GlassDataSubmission";
import { GlassModule } from "../../domain/entities/GlassModule";
import { GlassDataSubmissionsRepository } from "../../domain/repositories/GlassDataSubmissionRepository";
import { DataStoreClient } from "../data-store/DataStoreClient";
import { DataStoreKeys } from "../data-store/DataStoreKeys";

const DISALLOWED_OPEN_DATA_SUBMISSIONS_MODULES = ["EGASP"];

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

    getDataSubmissionsByModuleAndOU(module: string, orgUnit: string): FutureData<GlassDataSubmission[]> {
        return this.dataStoreClient.getObjectsFilteredByProps<GlassDataSubmission>(
            DataStoreKeys.DATA_SUBMISSIONS,
            new Map<keyof GlassDataSubmission, unknown>([
                ["module", module],
                ["orgUnit", orgUnit],
            ])
        );
    }

    getOpenDataSubmissionsByOU(orgUnit: string, period: string): FutureData<GlassDataSubmission[]> {
        return Future.joinObj({
            dataSubmissions: this.dataStoreClient.getObjectsFilteredByProps<GlassDataSubmission>(
                DataStoreKeys.DATA_SUBMISSIONS,
                new Map<keyof GlassDataSubmission, unknown>([
                    ["period", period],
                    ["orgUnit", orgUnit],
                ])
            ),
            modules: this.dataStoreClient.listCollection<GlassModule>(DataStoreKeys.MODULES),
        }).flatMap(({ dataSubmissions, modules }) => {
            const disallowedModulesIds = modules
                .filter(module => DISALLOWED_OPEN_DATA_SUBMISSIONS_MODULES.includes(module.name))
                .map(module => module.id);
            const filteredDataSubmissions = dataSubmissions.filter(
                ({ module }) => !disallowedModulesIds.includes(module)
            );

            return Future.success(filteredDataSubmissions);
        });
    }

    getOrCreate(candidate: GlassDataSubmission): FutureData<GlassDataSubmission> {
        return this.oneWriteAtATime(() =>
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
        return this.oneWriteAtATime(() =>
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
        return this.oneWriteAtATime(() =>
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
                    return this.dataStoreClient.saveObject(DataStoreKeys.DATA_SUBMISSIONS, dataSubmissions);
                })
        );
    }

    /**
     * Each write reads the whole list, changes it and saves it back. Two writes from the same page running together
     * would each save their own copy and lose the other's change (or both create the same submission), so they run
     * one after another. Writers in other tabs or on other machines are not covered: the DataStore has no
     * compare-and-set.
     */
    private oneWriteAtATime<T>(write: () => FutureData<T>): FutureData<T> {
        return Future.fromComputation((resolve, reject) => {
            const result = this.writes.then(() => write().toPromise());
            this.writes = result.catch(() => undefined);
            result.then(resolve, error => reject(typeof error === "string" ? error : String(error)));
            return Future.noCancel;
        });
    }

    private writes: Promise<unknown> = Promise.resolve();
}
