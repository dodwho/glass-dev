import { Future, FutureData } from "../../../entities/Future";
import { ImportSummary } from "../../../entities/data-entry/ImportSummary";

export type AmrPairDeleteSummaries = {
    deletePrimaryFileSummary: ImportSummary | undefined;
    deleteSecondaryFileSummary: ImportSummary | undefined;
};

/**
 * The delete of an AMR aggregate RIS file together with its SAMPLE file. The SAMPLE delete goes first because it
 * checks, before it deletes anything, that DHIS2 still holds what the file says (DeleteSampleDataset). If it
 * refuses (status ERROR), the RIS delete is not started, so a refused pair deletes nothing at all. If it succeeds, or
 * there is no SAMPLE delete (undefined), the RIS delete runs as before. There is no rollback: when the RIS delete
 * fails after the SAMPLE values were deleted, both summaries are returned and the caller keeps both records; a retry
 * then finds the SAMPLE cells already gone and goes on to the RIS values.
 *
 * Both arguments are functions, not Futures, so that nothing of the RIS delete is built before the SAMPLE result is known.
 */
export function deleteAmrPairSampleFirst(
    deleteSample: () => FutureData<ImportSummary | undefined>,
    deleteRis: () => FutureData<ImportSummary | undefined>
): FutureData<AmrPairDeleteSummaries> {
    return deleteSample().flatMap(deleteSecondaryFileSummary => {
        if (deleteSecondaryFileSummary?.status === "ERROR") {
            return Future.success({ deletePrimaryFileSummary: undefined, deleteSecondaryFileSummary });
        }
        return deleteRis().map(deletePrimaryFileSummary => ({ deletePrimaryFileSummary, deleteSecondaryFileSummary }));
    });
}

/**
 * The delete of the primary and secondary files of an upload, as the cron server does it. An AMR pair
 * (`isAmrPair`, the module's isSecondaryRelated) goes SAMPLE first; any other module keeps the two deletes in
 * parallel, as before.
 */
export function deletePrimaryAndSecondaryFiles(
    isAmrPair: boolean,
    deleteSecondary: () => FutureData<ImportSummary | undefined>,
    deletePrimary: () => FutureData<ImportSummary | undefined>
): FutureData<AmrPairDeleteSummaries> {
    if (isAmrPair) return deleteAmrPairSampleFirst(deleteSecondary, deletePrimary);
    return Future.joinObj({
        deletePrimaryFileSummary: deletePrimary(),
        deleteSecondaryFileSummary: deleteSecondary(),
    });
}
