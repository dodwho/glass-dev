import { Future, FutureData } from "../../../entities/Future";
import { Id } from "../../../entities/Ref";
import { isMissingJobSummary, TrackerImportResult } from "../../../entities/data-entry/TrackerImportResult";
import { GlassDocumentsRepository } from "../../../repositories/GlassDocumentsRepository";
import { GlassUploadsRepository } from "../../../repositories/GlassUploadsRepository";
import { Maybe } from "../../../../utils/ts-utils";

export const NO_UPLOAD_TO_IMPORT_INTO =
    "The upload of this file could not be found, so nothing was imported. Reload the page and upload the file again.";
export const EARLIER_IMPORT_STARTED =
    "An import of this file was already started, so it was not imported again (its data could be saved twice). Do not upload the file again yet. If that import showed its result, delete this upload in the list of uploads (this also deletes any data it saved), then upload the file again. If you were told its outcome could not be confirmed, contact the GLASS team first.";
export const IMPORT_ALREADY_RUNNING = "This file is already being imported. Wait for that import to finish.";
export const ID_LIST_NOT_SAVED =
    "The list of records to import could not be saved, so nothing was imported. Please try again.";
export const IMPORT_OUTCOME_UNKNOWN =
    "We could not confirm whether this import finished. Some data may have been saved, or may still be saving. Do not delete this upload and do not upload the file again yet: contact the GLASS team with the file name and upload date. They will tell you when it is safe to delete it and upload the file again.";
export const IMPORT_RESULT_UNREADABLE =
    "The import finished, but its result could not be read, so we cannot tell what was saved. Do not upload the file again yet. Delete this upload in the list of uploads (this also deletes any data it saved), then upload the file again.";
/** Remove file (X) on the upload page: an upload with an id list holds, or may hold, data the X would not delete. */
export const REMOVE_REFUSED_IMPORT_STARTED =
    "An import of this file was started, so the file cannot be removed here: that would lose the list needed to delete any data the import saved. Do not upload the file again yet. If the import showed its result, delete this upload in the list of uploads (this also deletes its data). If you were told its outcome could not be confirmed, contact the GLASS team.";
export const REMOVE_REFUSED_UPLOAD_NOT_READ =
    "We could not check whether this file's import was started, so the file was not removed. Try again. If this keeps failing, contact the GLASS team.";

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
 * The three outcomes of step 3 are kept apart, because only DHIS2's own report says what was stored:
 * - DHIS2's report (the job completed): summarise turns it into the page's summary, rejections included.
 * - The job completed but its summary could not be read (the stand-in report): IMPORT_RESULT_UNREADABLE, never a
 *   rejection or zero counts. The job has ended, so deleting the upload then removes all it stored.
 * - The post or the wait failed (no answer, status checks failing, job lost or too slow, tab closed): the job may be
 *   queued, running or done, and a delete now could run before DHIS2 writes, leaving those records with no list.
 *   IMPORT_OUTCOME_UNKNOWN: neither delete nor upload again until the GLASS team confirms the job has ended.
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
    postRecords: () => FutureData<TrackerImportResult>;
    summarise: (report: TrackerImportResult) => FutureData<Result>;
}): FutureData<Result> {
    const { uploadId, recordIds, moduleName, glassDocumentsRepository, glassUploadsRepository } = params;
    const { postRecords, summarise } = params;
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
            .flatMap(() => postRecords().mapError(error => `${IMPORT_OUTCOME_UNKNOWN} (${error})`))
            .flatMap(report =>
                isMissingJobSummary(report) ? Future.error<string, Result>(IMPORT_RESULT_UNREADABLE) : summarise(report)
            )
    );
}

/** Why Remove file (X) must not delete this upload, or undefined when it may: see REMOVE_REFUSED_IMPORT_STARTED. */
export function refuseRemovalOfStartedImport(upload: {
    eventListFileId?: Id;
    calculatedEventListFileId?: Id;
}): Maybe<string> {
    return upload.eventListFileId || upload.calculatedEventListFileId ? REMOVE_REFUSED_IMPORT_STARTED : undefined;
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
