import { ImportSummary } from "../../../entities/data-entry/ImportSummary";
import { DELETE_NOT_ALLOWED_FOR_ACCOUNT } from "./deleteTrackerData";

export type DeleteFailure = {
    /** DHIS2 refused because the account lacks an authority (E1100); getDeleteImportSummary marks it with a fixed lead. */
    noPermission: boolean;
    /** No summary reports a record deleted: the upload and everything under it is still there. */
    nothingDeleted: boolean;
    /** Our own sentence "N of M records could not be deleted. Delete the upload again to retry.", when present. */
    retryLead?: string;
};

// The lead line written by getDeleteImportSummary: our own text, safe to show, and the only actionable one.
const RETRY_LEAD = /^\d+ of \d+ records could not be deleted\. Delete the upload again to retry\.$/;

/**
 * What went wrong when a delete came back with an ERROR, or undefined when no summary is an ERROR. Reads only
 * the summaries, so the same answer holds for the browser and the server.
 */
export function getDeleteFailure(summaries: Array<ImportSummary | undefined>): DeleteFailure | undefined {
    const given = summaries.flatMap(summary => (summary ? [summary] : []));
    const failed = given.filter(({ status }) => status === "ERROR");
    if (failed.length === 0) return undefined;

    const errors = failed.flatMap(({ blockingErrors }) => blockingErrors.map(({ error }) => error));
    return {
        noPermission: errors.some(error => error.startsWith(DELETE_NOT_ALLOWED_FOR_ACCOUNT)),
        nothingDeleted: given.every(({ importCount }) => importCount.deleted === 0),
        retryLead: errors.find(error => RETRY_LEAD.test(error)),
    };
}
