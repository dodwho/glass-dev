import i18n from "../../../../locales";
import { Future, FutureData } from "../../../entities/Future";
import { Id } from "../../../entities/Ref";

/**
 * An import that records what it wrote saves that list on its own upload; without the upload's id the data could not
 * be found or deleted later, so the import refuses before it writes anything. The id is always passed in: browser tabs
 * share their storage, so an id read from there may belong to another tab's upload.
 */
export function noUploadIdMessage(): string {
    return i18n.t(
        "This file has no upload record, so nothing was imported. Please upload the file again. If an upload of this file was already saved, delete it from the list of uploads first."
    );
}

/** For the server import paths: an empty id is a bug in the caller, so it is logged as well as refused. */
export function refuseImportWithoutUploadId(
    importName: string,
    action: string,
    uploadId: Id | undefined
): FutureData<never> | undefined {
    if (action !== "CREATE_AND_UPDATE" || uploadId) return undefined;
    console.error(`${importName} refused: no upload id was given, so nothing was read or written`);
    return Future.error(noUploadIdMessage());
}
