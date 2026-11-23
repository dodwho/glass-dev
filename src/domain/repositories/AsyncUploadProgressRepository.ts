import { AsyncUploadProgress, StoredAsyncUploadProgress } from "../entities/AsyncUploadProgress";
import { FutureData } from "../entities/Future";
import { Id } from "../entities/Ref";
import { Maybe } from "../../utils/ts-utils";

/** Usernames of the account that created a DataStore key and the one that last updated it; undefined when unknown. */
export type KeyWriters = { createdBy: Maybe<string>; lastUpdatedBy: Maybe<string> };

export interface AsyncUploadProgressRepository {
    /** Fails when the stored value cannot be read or is not a valid record (see progressRecordProblem). */
    get(uploadId: Id): FutureData<Maybe<AsyncUploadProgress>>;
    /** Every progress key; one that get would fail for is returned as UNKNOWN instead of failing the whole list. */
    getAll(): FutureData<StoredAsyncUploadProgress[]>;
    save(progress: AsyncUploadProgress): FutureData<void>;
    saveTrackedEntityIds(uploadId: Id, chunkIndex: number, trackedEntityIds: Id[]): FutureData<void>;
    getTrackedEntityIds(uploadId: Id, chunkIndex: number): FutureData<Id[]>;
    remove(progress: AsyncUploadProgress): FutureData<void>;
    /** The account this process runs as. */
    getCurrentUsername(): FutureData<string>;
    /** Who wrote the progress key and then each of its id list keys. A key that is not there has no writers. */
    getKeyWriters(progress: AsyncUploadProgress): FutureData<KeyWriters[]>;
}
