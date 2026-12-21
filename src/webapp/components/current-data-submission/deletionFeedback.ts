import i18n from "../../../locales";
import { ImportSummary } from "../../../domain/entities/data-entry/ImportSummary";
import { DELETE_NOT_ALLOWED_FOR_ACCOUNT } from "../../../domain/usecases/data-entry/utils/deleteTrackerData";
import { Maybe } from "../../../utils/ts-utils";

/**
 * The text of a delete refusal that the user can act on (the account may not delete these records), taken from the summaries; undefined for any other error, which keeps its generic message.
 */
export function getDeleteRefusalText(...summaries: Maybe<ImportSummary>[]): Maybe<string> {
    const errors = summaries.flatMap(summary => summary?.blockingErrors ?? []).map(({ error }) => error);
    return errors.find(error => error.startsWith(DELETE_NOT_ALLOWED_FOR_ACCOUNT));
}

/**
 * What the success message says was deleted for one file: the count DHIS2 confirmed for this delete
 * (importCount.deleted), never the file's row count. A delete that found nothing stored says so.
 */
export function getDeletedCountText(fileType: Maybe<string>, summary: Maybe<ImportSummary>): string {
    const deleted = summary?.importCount.deleted ?? 0;
    return deleted === 0
        ? i18n.t("No stored records were found to delete for the {{fileType}} file.", { fileType })
        : i18n.t("{{deleted}} stored records deleted for the {{fileType}} file.", { deleted, fileType });
}

/**
 * The data of the upload was deleted, then removing the upload itself failed. filesLeft: its record is already deleted
 * (it leaves the list), so only its stored file and lists are left; queued: they were handed to the deletion server.
 * The file name and the error are added outside the translated text, so they are shown as they are.
 */
export function getUploadNotRemovedText(params: {
    fileName: string;
    error: string;
    filesLeft: boolean;
    queued: boolean;
}): string {
    const { fileName, error, filesLeft, queued } = params;
    const what = !filesLeft
        ? i18n.t(
              "Its data was deleted, but the upload itself could not be removed. It is still in the list: delete it again to finish."
          )
        : queued
        ? i18n.t(
              "Its data and the upload were deleted, but its stored file could not be removed. GLASS will remove the file automatically; nothing else is needed."
          )
        : i18n.t(
              "Its data and the upload were deleted, but its stored file could not be removed. Please contact the GLASS team so they can remove it."
          );
    return `${fileName}: ${what} (${error})`;
}
