import { FutureData } from "../entities/Future";
import { GlassDataSubmission, StatusChange, StatusChangedBy } from "../entities/GlassDataSubmission";

export interface GlassDataSubmissionsRepository {
    /** Every stored entry for the key, duplicates included (scripts refuse to act on duplicates). */
    getSpecificDataSubmission(module: string, orgUnit: string, period: string): FutureData<GlassDataSubmission[]>;
    getDataSubmissionsByModuleAndOU(module: string, orgUnit: string): FutureData<GlassDataSubmission[]>;
    getOpenDataSubmissionsByOU(orgUnit: string, period: string): FutureData<GlassDataSubmission[]>;
    /** The stored submission for the candidate's module, orgUnit and period; the candidate is stored only if none exists. */
    getOrCreate(candidate: GlassDataSubmission): FutureData<GlassDataSubmission>;
    saveMultiple(dataSubmission: GlassDataSubmission[]): FutureData<void>;
    /** Fails with `statusConflictMessage` when the stored status is not one of `change.from`. */
    changeStatus(id: string, change: StatusChange, changedBy: StatusChangedBy): FutureData<void>;
}
