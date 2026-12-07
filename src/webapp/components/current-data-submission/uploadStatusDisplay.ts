import i18n from "../../../locales";
import { GlassAsyncDeletionStatus } from "../../../domain/entities/GlassAsyncDeletions";
import { isStartedImport } from "../../../domain/usecases/GetAlreadyImportedUploadUseCase";
import { UploadsDataItem } from "../../entities/uploads";

/**
 * What the Status column says about an upload. Only the words are derived: the stored status (UPLOADED, IMPORTED,
 * VALIDATED, COMPLETED) is never changed, and filters and sorting keep reading it. IMPORTED is an AMC step before the
 * calculation, but in the other modules it is only left behind when DHIS2 reported errors after it saved some data.
 */
export type UploadDisplayState =
    | "UPLOADED"
    | "VALIDATED"
    | "COMPLETED"
    | "IMPORTED"
    | "IMPORTED_NO_SUMMARY"
    | "IMPORTED_WITH_ERRORS"
    | "WAITING"
    | "IMPORTING"
    | "IMPORT_NOT_CONFIRMED"
    | "DELETE_QUEUED"
    | "DELETING"
    | "DELETE_FAILED"
    | "OTHER";

export type UploadActivity = {
    moduleName: string;
    /** In the asynchronous import queue, not started. */
    waitingToImport: boolean;
    /** The asynchronous import is running. */
    importing: boolean;
    /** Status of the upload's entry in the deletion queue, when it has one. */
    deletion?: GlassAsyncDeletionStatus;
    /** The deletion queue gave up on this upload. */
    deleteFailed: boolean;
};

export function getUploadDisplayState(
    upload: Pick<UploadsDataItem, "status" | "hasImportSummary" | "eventListFileId" | "eventListDataDeleted">,
    activity: UploadActivity
): UploadDisplayState {
    if (activity.deleteFailed) return "DELETE_FAILED";
    if (activity.deletion === "DELETING") return "DELETING";
    if (activity.deletion === "PENDING") return "DELETE_QUEUED";
    if (activity.waitingToImport) return "WAITING";
    if (activity.importing) return "IMPORTING";

    // The stored status is not validated when it is read, so its case is not trusted.
    switch (upload.status.toUpperCase()) {
        case "UPLOADED":
            return isStartedImport(upload as Parameters<typeof isStartedImport>[0])
                ? "IMPORT_NOT_CONFIRMED"
                : "UPLOADED";
        case "IMPORTED":
            if (activity.moduleName === "AMC") return "IMPORTED";
            return upload.hasImportSummary ? "IMPORTED_WITH_ERRORS" : "IMPORTED_NO_SUMMARY";
        case "VALIDATED":
            return "VALIDATED";
        case "COMPLETED":
            return "COMPLETED";
        default:
            return "OTHER";
    }
}

export type UploadStatusText = { label: string; description?: string };

/** The visible label and its tooltip. The tooltip starts with the label, so the two always say the same thing. */
export function getUploadStatusText(state: UploadDisplayState, storedStatus: string): UploadStatusText {
    switch (state) {
        case "UPLOADED":
            return {
                label: i18n.t("UPLOADED"),
                description: i18n.t(
                    "UPLOADED - The file has been uploaded, but its data may not have been imported, or may be incomplete: the upload was discarded in Step 1, had errors in Step 2 or in async uploads, or its import could not be confirmed."
                ),
            };
        case "WAITING":
            return {
                label: i18n.t("MARKED TO BE UPLOADED"),
                description: i18n.t(
                    "MARKED TO BE UPLOADED - The file has been uploaded, but data has not been imported as data is waiting to be uploaded asynchronously."
                ),
            };
        case "IMPORTING":
            return {
                label: i18n.t("UPLOADING ASYNC IN PROGRESS"),
                description: i18n.t(
                    "UPLOADING ASYNC IN PROGRESS - The file has been uploaded, but the data has not been imported because it is being uploaded asynchronously."
                ),
            };
        case "IMPORT_NOT_CONFIRMED":
            return {
                label: i18n.t("IMPORT NOT CONFIRMED"),
                description: i18n.t(
                    "IMPORT NOT CONFIRMED - An import of this file was started but its result was not recorded, so some of its data may be in GLASS. Do not upload the file again yet. If that import showed its result, delete this upload; if you were told its outcome could not be confirmed, contact the GLASS team."
                ),
            };
        case "IMPORTED":
            return {
                label: i18n.t("IMPORTED"),
                description: i18n.t(
                    "IMPORTED - The data has been imported, but validations(if applicable) were not run successfully in Step 2 or in async uploads."
                ),
            };
        case "IMPORTED_NO_SUMMARY":
            return {
                label: i18n.t("IMPORTED - DATA MAY BE IN GLASS"),
                description: i18n.t(
                    "IMPORTED - DATA MAY BE IN GLASS - The data has been imported but its validation did not finish, so the upload was not marked VALIDATED and cannot be completed. Some of its data may already be in GLASS: delete this upload before uploading the file again."
                ),
            };
        case "IMPORTED_WITH_ERRORS":
            return {
                label: i18n.t("IMPORTED WITH ERRORS - DATA MAY BE IN GLASS"),
                description: i18n.t(
                    "IMPORTED WITH ERRORS - DATA MAY BE IN GLASS - DHIS2 saved the data of this file with errors. Some of it may already be in GLASS, so the same file cannot be uploaded again until this upload is deleted. Open the row to see the errors, then delete this upload and upload a corrected file."
                ),
            };
        case "VALIDATED":
            return {
                label: i18n.t("VALIDATED"),
                description: i18n.t(
                    "VALIDATED - The data has been imported and automatically validated, but the data was not reviewed by user in Step 3 or has been imported asynchronously."
                ),
            };
        case "COMPLETED":
            return {
                label: i18n.t("COMPLETED"),
                description: i18n.t("COMPLETED - The data has been imported, validated and reviewed successfully."),
            };
        case "DELETE_QUEUED":
            return {
                label: i18n.t("DELETE QUEUED"),
                description: i18n.t(
                    "DELETE QUEUED - The deletion of this upload is waiting its turn. Its data stays in GLASS until the deletion has finished."
                ),
            };
        case "DELETING":
            return {
                label: i18n.t("DELETING"),
                description: i18n.t("DELETING - The data of this upload is being deleted."),
            };
        case "DELETE_FAILED":
            return {
                label: i18n.t("DELETE FAILED - CONTACT GLASS TEAM"),
                description: i18n.t(
                    "DELETE FAILED - CONTACT GLASS TEAM - The data of this upload could not be fully deleted. Nothing was marked as deleted, and deleting is switched off for this upload. Contact the GLASS team."
                ),
            };
        case "OTHER":
            return { label: i18n.t(storedStatus).toUpperCase() };
    }
}

/** Shown above the errors when a row in this state is opened. */
export function getUploadStatusNotice(state: UploadDisplayState): string | undefined {
    return state === "IMPORTED_WITH_ERRORS"
        ? i18n.t(
              "Some data from this file may already be in GLASS. Delete this upload before uploading the file again."
          )
        : undefined;
}
