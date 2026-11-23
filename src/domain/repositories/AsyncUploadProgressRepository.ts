import { AsyncUploadProgress } from "../entities/AsyncUploadProgress";
import { FutureData } from "../entities/Future";
import { Id } from "../entities/Ref";
import { Maybe } from "../../utils/ts-utils";

/** Usernames of the account that created a DataStore key and the one that last updated it; undefined when unknown. */
export type KeyWriters = { createdBy: Maybe<string>; lastUpdatedBy: Maybe<string> };

export interface AsyncUploadProgressRepository {
    get(uploadId: Id): FutureData<Maybe<AsyncUploadProgress>>;
    getAll(): FutureData<AsyncUploadProgress[]>;
    save(progress: AsyncUploadProgress): FutureData<void>;
    saveTrackedEntityIds(uploadId: Id, chunkIndex: number, trackedEntityIds: Id[]): FutureData<void>;
    getTrackedEntityIds(uploadId: Id, chunkIndex: number): FutureData<Id[]>;
    remove(progress: AsyncUploadProgress): FutureData<void>;
    /** The account this process runs as. */
    getCurrentUsername(): FutureData<string>;
    /** Who wrote the progress key and then each of its id list keys. A key that is not there has no writers. */
    getKeyWriters(progress: AsyncUploadProgress): FutureData<KeyWriters[]>;
}
