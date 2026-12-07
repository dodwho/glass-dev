import { UseCase } from "../UseCase";
import { Future, FutureData } from "../entities/Future";
import { GlassUploads, GlassUploadsStatus, hasCalculatedData } from "../entities/GlassUploads";
import { Id } from "../entities/Ref";
import { GlassAsyncUploadsRepository } from "../repositories/GlassAsyncUploadsRepository";
import { GlassUploadsRepository } from "../repositories/GlassUploadsRepository";
import { Maybe } from "../../utils/ts-utils";
import { DuplicateUploadRule } from "../utils/ModuleProperties";

export type FileToUpload = { fileName: string; fileType: string; rows: number };

const STATUSES_WITH_DATA_IN_DHIS2: GlassUploadsStatus[] = ["IMPORTED", "VALIDATED", "COMPLETED"];

// Browsers add " (1)", " (2)"... to a file saved or downloaded again. Only 1-2 digits, so "(2024)" stays part of the name.
function withoutCopySuffix(fileName: string): string {
    return fileName.replace(/ \(\d{1,2}\)(?=\.[^.]*$|$)/, "");
}

/**
 * The id list is saved before any record is posted (B-15), so an upload still UPLOADED with an undeleted list started
 * an import whose outcome its status does not record: rejected, partly stored, or still saving after the page gave up.
 */
export function isStartedImport(upload: GlassUploads): boolean {
    return upload.status === "UPLOADED" && Boolean(upload.eventListFileId) && !upload.eventListDataDeleted;
}

/** Same name (ignoring a browser copy suffix), type and row count: uploading it again would import the same records twice. */
export function isSameFile(upload: GlassUploads, file: FileToUpload): boolean {
    return (
        withoutCopySuffix(upload.fileName) === withoutCopySuffix(file.fileName) &&
        upload.fileType === file.fileType &&
        upload.rows === file.rows
    );
}

/**
 * An upload that may still hold data and cannot be treated as a healthy one: imported with errors (only deleting it
 * can follow), an import started with an unknown outcome, or a closed failed deletion that left its data. Each ends
 * only when its data is deleted (`eventListDataDeleted`) and the upload is removed.
 */
export function isUnresolvedUpload(upload: GlassUploads): boolean {
    return (
        !upload.eventListDataDeleted &&
        (upload.status === "IMPORTED" || isStartedImport(upload) || Boolean(upload.errorAsyncDeleting))
    );
}

/**
 * An earlier upload for the same module, org unit and period whose data is in DHIS2 or is queued to be imported.
 * With rule "same-file" it must be the same file (`isSameFile`), because uploading it again would import the same
 * records twice. It must also be refused, whatever its name and rows, when an earlier upload of the same file type is
 * unresolved (`isUnresolvedUpload`): its data may be in DHIS2, a renamed or recounted copy would double it, and the
 * upload has to be deleted first anyway. Healthy VALIDATED and COMPLETED uploads only block the same file, so a
 * country can still add a different file (known gap: a renamed corrected file beside a healthy upload gets through).
 * With rule "one-per-period" any such upload counts, whatever its file.
 * A started import counts as well (`isStartedImport`): its data may be in DHIS2 although its status does not say so.
 * Deleted uploads and failed uploads that are not queued and never started an import do not count, so a file can
 * still be replaced or retried. Not a lock: two tabs checking at the same moment can both pass.
 */
export function findAlreadyImportedUpload(
    uploads: GlassUploads[],
    queuedUploadIds: Set<Id>,
    file: FileToUpload,
    rule: DuplicateUploadRule = "same-file"
): Maybe<GlassUploads> {
    return uploads.find(
        upload =>
            ((rule === "one-per-period" || isSameFile(upload, file)) &&
                ((STATUSES_WITH_DATA_IN_DHIS2.includes(upload.status) &&
                    // AMC deletes the raw events first and the calculated ones after: stopped in between, the upload
                    // is still live with only its calculated events left.
                    (!upload.eventListDataDeleted || hasCalculatedData(upload))) ||
                    (upload.status === "UPLOADED" && queuedUploadIds.has(upload.id)) ||
                    isStartedImport(upload))) ||
            (rule === "same-file" && upload.fileType === file.fileType && isUnresolvedUpload(upload))
    );
}

export class GetAlreadyImportedUploadUseCase implements UseCase {
    constructor(
        private repositories: {
            glassUploadsRepository: GlassUploadsRepository;
            glassAsyncUploadsRepository: GlassAsyncUploadsRepository;
        }
    ) {}

    public execute(params: {
        moduleId: Id;
        orgUnit: Id;
        period: string;
        file: FileToUpload;
        rule: DuplicateUploadRule;
    }): FutureData<Maybe<GlassUploads>> {
        const { moduleId, orgUnit, period, file, rule } = params;

        return Future.joinObj({
            uploads: this.repositories.glassUploadsRepository.getUploadsByModuleOUPeriod({ moduleId, orgUnit, period }),
            queued: this.repositories.glassAsyncUploadsRepository.getAsyncUploads(),
        }).map(({ uploads, queued }) =>
            findAlreadyImportedUpload(uploads, new Set(queued.map(({ uploadId }) => uploadId)), file, rule)
        );
    }
}
