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
    /** The stored submission for the candidate's module, orgUnit and period; the candidate is stored only if none exists. */
    getOrCreate(candidate: GlassDataSubmission): FutureData<GlassDataSubmission>;
    saveMultiple(dataSubmission: GlassDataSubmission[]): FutureData<void>;
    /** Fails with `statusConflictMessage` when the stored status is not one of `change.from`. */
    changeStatus(id: string, change: StatusChange, changedBy: StatusChangedBy): FutureData<void>;
}
