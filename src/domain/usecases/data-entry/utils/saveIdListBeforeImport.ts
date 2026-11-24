import { Future, FutureData } from "../../../entities/Future";
import { Id } from "../../../entities/Ref";
import { GlassDocumentsRepository } from "../../../repositories/GlassDocumentsRepository";
import { GlassUploadsRepository } from "../../../repositories/GlassUploadsRepository";
import { Maybe } from "../../../../utils/ts-utils";

export const NO_UPLOAD_TO_IMPORT_INTO =
    "The upload of this file could not be found, so nothing was imported. Reload the page and upload the file again.";
export const EARLIER_IMPORT_STARTED =
    "An earlier import of this file was started and some of its data may have been saved, so nothing was imported again (it would be saved twice). Delete this upload in the list of uploads, then upload the file again.";
export const IMPORT_ALREADY_RUNNING = "This file is already being imported. Wait for that import to finish.";
export const ID_LIST_NOT_SAVED =
    "The list of records to import could not be saved, so nothing was imported. Please try again.";
export const IMPORT_STOPPED_AFTER_ID_LIST =
    "The import stopped and some data may have been saved. Delete this upload in the list of uploads, then upload the file again.";

/** Uploads with an import running in this browser tab: a second click must not start a second import. */
const importsInFlight = new Set<Id>();

/**
 * Browser imports (AMC product and substance, EGASP, Individual and Fungal files small enough for the browser).
 * Every record already carries the id the browser gave it; the list of those ids is what a later delete of the
 * upload removes. The steps, each only after the one before it succeeded:
 *
 * 1. Refuse if this upload is already being imported in this tab, or has an id list from an earlier attempt:
 *    posting again with new ids could store the records twice, while deleting the upload removes the first ones.
 * 2. Save the id list as a document and link it to the upload. If either fails, nothing is posted.
 * 3. Post the records. Whatever DHIS2 answers or however the post fails, the list is already on the upload, so a
 *    delete finds every record that was stored (deletes skip listed ids that DHIS2 does not hold).
 *
 * There is no transaction across the document, the upload record and the data: this order only makes every
 * interruption leave records that a delete of the upload can find. The upload's status is not set here: the
 * caller sets it from the returned summary.
 */
export function saveIdListBeforeImport<Result>(params: {
    uploadId: Maybe<Id>;
    recordIds: Id[];
    moduleName: string;
    glassDocumentsRepository: GlassDocumentsRepository;
    glassUploadsRepository: GlassUploadsRepository;
    importRecords: () => FutureData<Result>;
}): FutureData<Result> {
    const { uploadId, recordIds, moduleName, glassDocumentsRepository, glassUploadsRepository, importRecords } = params;
    if (!uploadId) return Future.error(NO_UPLOAD_TO_IMPORT_INTO);

    const saveIdList = (): FutureData<void> => {
        const idListBlob = new Blob([JSON.stringify(recordIds)], { type: "text/plain" });
        const idListFile = new File([idListBlob], `${uploadId}_eventIdsFile`);
        return glassDocumentsRepository
            .save(idListFile, moduleName)
            .flatMap(fileId => glassUploadsRepository.setEventListFileId(uploadId, fileId))
            .mapError(error => `${ID_LIST_NOT_SAVED} (${error})`);
    };

    return oneImportPerUpload(uploadId, () =>
        glassUploadsRepository
            .getById(uploadId)
            .mapError(error => `${NO_UPLOAD_TO_IMPORT_INTO} (${error})`)
            .flatMap(upload =>
                upload.eventListFileId ? Future.error<string, void>(EARLIER_IMPORT_STARTED) : saveIdList()
            )
            .flatMap(() => importRecords().mapError(error => `${IMPORT_STOPPED_AFTER_ID_LIST} (${error})`))
    );
}

function oneImportPerUpload<Result>(uploadId: Id, run: () => FutureData<Result>): FutureData<Result> {
    return Future.fromComputation<string, Result>((resolve, reject) => {
        if (importsInFlight.has(uploadId)) {
            reject(IMPORT_ALREADY_RUNNING);
            return Future.noCancel;
        }

        importsInFlight.add(uploadId);
        const release = () => importsInFlight.delete(uploadId);
        const cancel = run().run(
            result => {
                release();
                resolve(result);
            },
            error => {
                release();
                reject(error);
            }
        );
        return () => {
            release();
            cancel();
        };
    });
}
