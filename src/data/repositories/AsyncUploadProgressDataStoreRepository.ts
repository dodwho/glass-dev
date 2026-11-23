import {
    AsyncUploadProgress,
    progressRecordProblem,
    StoredAsyncUploadProgress,
} from "../../domain/entities/AsyncUploadProgress";
import { Future, FutureData } from "../../domain/entities/Future";
import { Id } from "../../domain/entities/Ref";
import { AsyncUploadProgressRepository, KeyWriters } from "../../domain/repositories/AsyncUploadProgressRepository";
import { D2Api, DataStore } from "../../types/d2-api";
import { apiToFuture } from "../../utils/futures";
import { Maybe } from "../../utils/ts-utils";

// Own namespace with one key per upload, so progress writes never race with the shared "async-uploads" list.
// Missing keys and a missing namespace are answered as "not found" by d2-api, not as errors.
const NAMESPACE = "glass-async-upload-progress";
const ID_CHUNK_SEPARATOR = "-ids-";
// DataStore keys are public read/write by default, and only the upload server ever uses this namespace.
const PRIVATE_SHARING = { publicAccess: "--------", externalAccess: false, userAccesses: [], userGroupAccesses: [] };

// The metaData of a key names the accounts that created and last updated it (verified on PREPROD, 18 Nov 2026).
type KeyMetadata = { id: string; createdBy?: { username?: string }; lastUpdatedBy?: { username?: string } };

export class AsyncUploadProgressDataStoreRepository implements AsyncUploadProgressRepository {
    private dataStore: DataStore;
    private currentUsername: Maybe<string>;

    constructor(private api: D2Api) {
        this.dataStore = api.dataStore(NAMESPACE);
    }

    get(uploadId: Id): FutureData<Maybe<AsyncUploadProgress>> {
        return apiToFuture(this.dataStore.get<unknown>(uploadId)).flatMap(value => {
            if (value === undefined || value === null) return Future.success(undefined);
            const problem = progressRecordProblem(uploadId, value);
            return problem
                ? Future.error(`The progress record of upload ${uploadId} cannot be used: ${problem}`)
                : Future.success(value as AsyncUploadProgress);
        });
    }

    // A key that cannot be read or used is returned as UNKNOWN, so it does not stop the uploads of every other country.
    getAll(): FutureData<StoredAsyncUploadProgress[]> {
        return apiToFuture(this.dataStore.getKeys())
            .flatMap(keys =>
                Future.sequential(
                    keys
                        .filter(key => !key.includes(ID_CHUNK_SEPARATOR))
                        .map(key =>
                            this.get(key)
                                .map((progress): StoredAsyncUploadProgress[] => (progress ? [progress] : []))
                                .flatMapError(problem =>
                                    Future.success<StoredAsyncUploadProgress[], string>([
                                        { uploadId: key, state: "UNKNOWN", problem: String(problem) },
                                    ])
                                )
                        )
                )
            )
            .map(progresses => progresses.flat());
    }

    save(progress: AsyncUploadProgress): FutureData<void> {
        return this.saveKey(progress.uploadId, progress);
    }

    saveTrackedEntityIds(uploadId: Id, chunkIndex: number, trackedEntityIds: Id[]): FutureData<void> {
        return this.saveKey(idChunkKey(uploadId, chunkIndex), trackedEntityIds);
    }

    getTrackedEntityIds(uploadId: Id, chunkIndex: number): FutureData<Id[]> {
        return apiToFuture(this.dataStore.get<Id[]>(idChunkKey(uploadId, chunkIndex))).map(ids => ids ?? []);
    }

    getCurrentUsername(): FutureData<string> {
        if (this.currentUsername) return Future.success(this.currentUsername);

        return apiToFuture(this.api.get<{ username?: string }>("/me", { fields: "username" })).flatMap(me => {
            if (!me.username) return Future.error("GET /me did not return a username");
            this.currentUsername = me.username;
            return Future.success(me.username);
        });
    }

    getKeyWriters(progress: AsyncUploadProgress): FutureData<KeyWriters[]> {
        const idKeys = Array.from({ length: progress.savedIdChunks }, (_, index) =>
            idChunkKey(progress.uploadId, index)
        );

        return Future.sequential(
            [progress.uploadId, ...idKeys].map(key =>
                this.getKeyMetadata(key).map(metadata => ({
                    createdBy: metadata?.createdBy?.username,
                    lastUpdatedBy: metadata?.lastUpdatedBy?.username,
                }))
            )
        );
    }

    // Id lists go first and the record last, so an interrupted removal still leaves the record to retry from.
    remove(progress: AsyncUploadProgress): FutureData<void> {
        const keys = Array.from({ length: progress.savedIdChunks }, (_, index) => idChunkKey(progress.uploadId, index));
        return Future.sequential([...keys, progress.uploadId].map(key => apiToFuture(this.dataStore.delete(key)))).map(
            () => undefined
        );
    }

    private getKeyMetadata(key: string): FutureData<Maybe<KeyMetadata>> {
        return apiToFuture(this.dataStore.getMetadata(key)).map(metadata => metadata as unknown as Maybe<KeyMetadata>);
    }

    // A new key is made private right after it is created. If the server refuses, the import goes on with a warning:
    // the undo checks (createdBy and lastUpdatedBy must be the server account) are the real protection.
    // The key is public for the moment between the two calls.
    private saveKey(key: string, value: object): FutureData<void> {
        return this.getKeyMetadata(key).flatMap(existing =>
            apiToFuture(this.dataStore.save(key, value)).flatMap(() =>
                existing ? Future.success<void, string>(undefined) : this.makePrivate(key)
            )
        );
    }

    private makePrivate(key: string): FutureData<void> {
        return this.getKeyMetadata(key).flatMap(created =>
            created
                ? this.setSharing(key, created.id)
                : Future.error<string, void>(`DataStore key ${key} was not found after it was saved`)
        );
    }

    // Never fails: a refused sharing call is logged (key, namespace, HTTP status) and the import continues.
    private setSharing(key: string, id: string): FutureData<void> {
        return Future.fromComputation<string, void>(resolve => {
            const res = this.api.sharing.post({ type: "dataStore", id }, PRIVATE_SHARING);
            res.getData()
                .then(() => resolve(undefined))
                .catch(err => {
                    console.warn(
                        `Could not restrict the sharing of DataStore key ${key} in namespace ${NAMESPACE}: ` +
                            `status=${err?.response?.status ?? "none"}: ${
                                err?.response?.data?.message || err?.message || "Unknown error"
                            }. ` +
                            "The import continues; the undo checks on who wrote the key still apply."
                    );
                    resolve(undefined);
                });
            return res.cancel;
        });
    }
}

function idChunkKey(uploadId: Id, chunkIndex: number): string {
    return `${uploadId}${ID_CHUNK_SEPARATOR}${chunkIndex}`;
}
