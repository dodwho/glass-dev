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

/**
 * An earlier upload for the same module, org unit and period whose data is in DHIS2 or is queued to be imported.
 * With rule "same-file" it must be the same file (same name, type and row count), because uploading it again would
 * import the same records twice; a browser copy suffix such as "file (1).csv" is ignored in the name.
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
    const fileName = withoutCopySuffix(file.fileName);
    return uploads.find(
        upload =>
            (rule === "one-per-period" ||
                (withoutCopySuffix(upload.fileName) === fileName &&
                    upload.fileType === file.fileType &&
                    upload.rows === file.rows)) &&
            ((STATUSES_WITH_DATA_IN_DHIS2.includes(upload.status) &&
                // AMC deletes the raw events first and the calculated ones after: stopped in between, the upload
                // is still live with only its calculated events left.
                (!upload.eventListDataDeleted || hasCalculatedData(upload))) ||
                (upload.status === "UPLOADED" && queuedUploadIds.has(upload.id)) ||
                isStartedImport(upload))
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
