import { FutureData } from "../entities/Future";
import {
    DataSubmissionsRead,
    GlassDataSubmission,
    StatusChange,
    StatusChangedBy,
} from "../entities/GlassDataSubmission";

export interface GlassDataSubmissionsRepository {
    /**
     * Every stored entry for the key, duplicates included (scripts refuse to act on duplicates). Fails closed, with the
     * country-safe text and a reference only, when the key is blocked (MF-10): there is no status to act on.
     */
    getSpecificDataSubmission(module: string, orgUnit: string, period: string): FutureData<GlassDataSubmission[]>;
    /** The two list reads return a blocked submission beside the readable ones, never instead of the whole list. */
    getDataSubmissionsByModuleAndOU(module: string, orgUnit: string): FutureData<DataSubmissionsRead>;
    getOpenDataSubmissionsByOU(orgUnit: string, period: string): FutureData<DataSubmissionsRead>;
    /**
     * The stored submission for the candidate's module, orgUnit and period. DataStore adapter: the candidate is stored
     * if none exists. Tracker adapter: never stores (decision 7 Dec 2026); a key that was read and is absent fails with
     * `submissionNotPreparedMessage`, and a failed read fails with its own text.
     */
    getOrCreate(candidate: GlassDataSubmission): FutureData<GlassDataSubmission>;
    /** As `getOrCreate`, for several candidates: the Tracker adapter fails at the first key that is not prepared. */
    saveMultiple(dataSubmission: GlassDataSubmission[]): FutureData<void>;
    /** Fails with `statusConflictMessage` when the stored status is not one of `change.from`. */
    changeStatus(id: string, change: StatusChange, changedBy: StatusChangedBy): FutureData<void>;
}
