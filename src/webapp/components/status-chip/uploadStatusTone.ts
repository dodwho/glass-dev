import { UploadDisplayState } from "../current-data-submission/uploadStatusDisplay";

/** The colour family of a status chip. The words stay the signal; the colour only supports them. */
export type UploadStatusTone = "info" | "positive" | "warning" | "negative" | "neutral";

/**
 * Every state the upload list can show. A state added later without a line here fails the type check; a stored status
 * the code does not know (state OTHER, or a history row) gets the neutral tone.
 */
export function toneOfDisplayState(state: UploadDisplayState): UploadStatusTone {
    switch (state) {
        case "UPLOADED":
        case "VALIDATED":
        case "WAITING":
        case "IMPORTING":
            return "info";
        case "IMPORTED":
        case "COMPLETED":
            return "positive";
        case "IMPORTED_NO_SUMMARY":
        case "IMPORT_NOT_CONFIRMED":
            return "warning";
        case "IMPORTED_WITH_ERRORS":
        case "DELETE_FAILED":
            return "negative";
        case "DELETE_QUEUED":
        case "DELETING":
        case "OTHER":
            return "neutral";
    }
}

/**
 * The history table shows only the stored status. IMPORTED is a normal AMC step, but in the other modules it is what
 * an upload is left with when DHIS2 saved data with errors or the check did not finish, so only AMC gets green.
 */
export function toneOfStoredStatus(status: string, moduleName: string): UploadStatusTone {
    switch (status.toUpperCase()) {
        case "UPLOADED":
        case "VALIDATED":
            return "info";
        case "COMPLETED":
            return "positive";
        case "IMPORTED":
            return moduleName === "AMC" ? "positive" : "warning";
        default:
            return "neutral";
    }
}
