import { ImportSummary, ImportSummaryErrors } from "./data-entry/ImportSummary";
import { Maybe } from "../../utils/ts-utils";
import { Id } from "./Ref";
import { isSecondaryFileType } from "../utils/ModuleProperties";

export type GlassUploadsStatus = "UPLOADED" | "IMPORTED" | "VALIDATED" | "COMPLETED" | "DELETED";

/** IMPORTED means DHIS2 reported errors after the data was saved: such an upload must be deleted, not completed. */
export function canCompleteUpload(status: GlassUploadsStatus): boolean {
    return status === "VALIDATED";
}

/**
 * The AMC calculation writes new calculated events (random ids) and overwrites the upload's list of them, so running
 * it twice for one upload stores every calculated record twice and loses track of the first set.
 */
export const ALREADY_CALCULATED_ERROR =
    "The consumption data of this upload was already calculated. To calculate it again, delete the upload and upload the file again.";

export function hasCalculatedData(
    upload: Pick<GlassUploads, "calculatedEventListFileId" | "calculatedEventListDataDeleted">
): boolean {
    return !!upload.calculatedEventListFileId && !upload.calculatedEventListDataDeleted;
}

/**
 * Whether deleting a SAMPLE-type (secondary) upload must also delete its file's values (a primary upload's always
 * are). An UPLOADED one holds none, except in AMR aggregate (isDryRunReq): its real import runs after the dry run and
 * can stop after writing values but before the status is saved. The stored status is not validated, so the comparison
 * ignores case: a lower-case "uploaded" must not count as holding values.
 */
export function secondaryUploadMayHoldValues(status: GlassUploadsStatus, isDryRunReq: boolean): boolean {
    return status.toUpperCase() !== "UPLOADED" || isDryRunReq;
}

/**
 * Why a queue entry (glass/async-uploads) must not act on this upload, or undefined when it is waiting to be imported.
 * Any logged-in account can write the queue, so the entry says nothing about its upload: only the record does. A record
 * is waiting while its status is UPLOADED and the server has not marked it as failed. A SAMPLE (secondary) import sets
 * its record to IMPORTED before it sends its values, so the record of a SAMPLE entry that is waiting for its retry is
 * also waiting while IMPORTED: `secondary` is true for such an entry. The entry's type is as unreliable as the rest of
 * the entry: a secondary entry is only acted on when the record's file type is its module's secondary file type
 * (`secondaryFileType`, or any secondary file type when the module is not known), so it cannot run a SAMPLE import on
 * another kind of file or mark another kind of upload as failed.
 */
export function getQueuedUploadRefusal(
    upload: Pick<GlassUploads, "status" | "errorAsyncUploading" | "fileType">,
    options: { secondary?: boolean; secondaryFileType?: string } = {}
): Maybe<string> {
    if (
        options.secondary &&
        (options.secondaryFileType === undefined
            ? !isSecondaryFileType(upload.fileType)
            : upload.fileType !== options.secondaryFileType)
    ) {
        return `its file type is "${upload.fileType}", not a secondary (SAMPLE) file type of its module`;
    }
    if (upload.status !== "UPLOADED" && !(options.secondary && upload.status === "IMPORTED")) {
        return `its status is ${upload.status}, not ${options.secondary ? "UPLOADED or IMPORTED" : "UPLOADED"}`;
    }
    if (upload.errorAsyncUploading) return "it was already marked as failed";
    return undefined;
}

export interface DeletionRequest {
    requestedBy: string;
    requestedAt: string;
    reason: string;
}

export interface GlassUploads {
    id: string;
    batchId: string;
    countryCode: string;
    fileType: string;
    fileId: string;
    fileName: string;
    inputLineNb: number;
    outputLineNb: number;
    period: string;
    specimens: string[];
    status: GlassUploadsStatus;
    uploadDate: string;
    uploadedBy?: string;
    dataSubmission: string;
    module: string;
    orgUnit: Id;
    records?: number;
    rows?: number;
    correspondingRisUploadId: string;
    eventListFileId?: string;
    calculatedEventListFileId?: string;
    /** Reads (getById, lists) do not download the summary files: they set hasImportSummary; getImportSummaries fetches them. */
    hasImportSummary?: boolean;
    importSummary?: ImportSummaryErrors;
    eventListDataDeleted?: boolean;
    calculatedEventListDataDeleted?: boolean;
    errorAsyncDeleting?: boolean;
    errorAsyncUploading?: boolean;
    asyncImportSummaries?: ImportSummary[];
    deletionRequest?: DeletionRequest;
    deleted?: boolean;
}
