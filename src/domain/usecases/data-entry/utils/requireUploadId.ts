import i18n from "../../../../locales";

/**
 * An import that records what it wrote saves that list on its own upload; without the upload's id the data could not
 * be found or deleted later, so the import refuses before it writes anything. The id is always passed in: browser tabs
 * share their storage, so an id read from there may belong to another tab's upload.
 */
export function noUploadIdMessage(): string {
    return i18n.t("This file has no upload record, so nothing was imported. Please upload the file again.");
}
