import _ from "lodash";
import { command, run } from "cmd-ts";
import "dotenv/config";

import { failRun, getEnvVars, getInstance, warmUpSession } from "./common";
import { getD2APiFromInstance } from "../utils/d2-api";
import { DataStoreClient } from "../data/data-store/DataStoreClient";
import { Id } from "../domain/entities/Ref";
import { GlassUploadsRepository } from "../domain/repositories/GlassUploadsRepository";
import { GlassUploadsProgramRepository } from "../data/repositories/GlassUploadsProgramRepository";
import { Future, FutureData } from "../domain/entities/Future";
import { GlassModule } from "../domain/entities/GlassModule";
import { GlassModuleRepository } from "../domain/repositories/GlassModuleRepository";
import { GlassUploads, secondaryUploadMayHoldValues } from "../domain/entities/GlassUploads";
import { GlassModuleDefaultRepository } from "../data/repositories/GlassModuleDefaultRepository";
import { moduleProperties } from "../domain/utils/ModuleProperties";
import { GlassDocumentsRepository } from "../domain/repositories/GlassDocumentsRepository";
import { GlassDocumentsDefaultRepository } from "../data/repositories/GlassDocumentsDefaultRepository";
import { ImportSummary } from "../domain/entities/data-entry/ImportSummary";
import { deletePrimaryAndSecondaryFiles } from "../domain/usecases/data-entry/amr/deleteAmrPairSampleFirst";
import { RISDataCSVDefaultRepository } from "../data/repositories/data-entry/RISDataCSVDefaultRepository";
import { RISIndividualFungalDataCSVDefaultRepository } from "../data/repositories/data-entry/RISIndividualFungalDataCSVDefaultRepository";
import { SampleDataCSVDeafultRepository } from "../data/repositories/data-entry/SampleDataCSVDeafultRepository";
import { RISDataRepository } from "../domain/repositories/data-entry/RISDataRepository";
import { RISIndividualFungalDataRepository } from "../domain/repositories/data-entry/RISIndividualFungalDataRepository";
import { MetadataRepository } from "../domain/repositories/MetadataRepository";
import { DataValuesRepository } from "../domain/repositories/data-entry/DataValuesRepository";
import { Dhis2EventsDefaultRepository } from "../data/repositories/Dhis2EventsDefaultRepository";
import { ExcelRepository } from "../domain/repositories/ExcelRepository";
import { TrackerRepository } from "../domain/repositories/TrackerRepository";
import { InstanceDefaultRepository } from "../data/repositories/InstanceDefaultRepository";
import { ProgramRulesMetadataRepository } from "../domain/repositories/program-rules/ProgramRulesMetadataRepository";
import { GlassATCDefaultRepository } from "../data/repositories/GlassATCDefaultRepository";
import { AMCProductDataRepository } from "../domain/repositories/data-entry/AMCProductDataRepository";
import { AMCSubstanceDataRepository } from "../domain/repositories/data-entry/AMCSubstanceDataRepository";
import { InstanceRepository } from "../domain/repositories/InstanceRepository";
import { GlassDataSubmissionsRepository } from "../domain/repositories/GlassDataSubmissionRepository";
import { getGlassDataSubmissionRepository } from "../data/repositories/GlassDataSubmissionSelectedRepository";
import { GlassATCRepository } from "../domain/repositories/GlassATCRepository";
import { SampleDataRepository } from "../domain/repositories/data-entry/SampleDataRepository";
import { AMCProductDataDefaultRepository } from "../data/repositories/data-entry/AMCProductDataDefaultRepository";
import { AMCSubstanceDataDefaultRepository } from "../data/repositories/data-entry/AMCSubstanceDataDefaultRepository";
import { DataValuesDefaultRepository } from "../data/repositories/data-entry/DataValuesDefaultRepository";
import { ExcelPopulateDefaultRepository } from "../data/repositories/ExcelPopulateDefaultRepository";
import { MetadataDefaultRepository } from "../data/repositories/MetadataDefaultRepository";
import { ProgramRulesMetadataDefaultRepository } from "../data/repositories/program-rule/ProgramRulesMetadataDefaultRepository";
import { TrackerDefaultRepository } from "../data/repositories/TrackerDefaultRepository";
import {
    DeleteDocumentInfoByUploadIdUseCase,
    UploadDeleted,
} from "../domain/usecases/DeleteDocumentInfoByUploadIdUseCase";
import {
    DeletePrimaryFileDataUseCase,
    primaryDeleteReadsFile,
} from "../domain/usecases/data-entry/DeletePrimaryFileDataUseCase";
import { DeleteSecondaryFileDataUseCase } from "../domain/usecases/data-entry/DeleteSecondaryFileDataUseCase";
import { DownloadDocumentAsArrayBufferUseCase } from "../domain/usecases/DownloadDocumentAsArrayBufferUseCase";
import { GlassAsyncDeletionsDefaultRepository } from "../data/repositories/GlassAsyncDeletionsDefaultRepository";
import { GlassAsyncDeletionsRepository } from "../domain/repositories/GlassAsyncDeletionsRepository";
import {
    GlassAsyncDeletion,
    GlassAsyncDeletionStatus,
    isStaleDeletion,
    splitByKnownModule,
} from "../domain/entities/GlassAsyncDeletions";
import {
    GetRequestedAsyncDeletionsUseCase,
    RequestedAsyncDeletions,
} from "../domain/usecases/GetRequestedAsyncDeletionsUseCase";
import { ASYNC_UPLOAD_STALE_AFTER_MS } from "../domain/entities/AsyncUploadProgress";
import { reportSignsOfLife } from "../utils/jobActivity";
import { GeneralInfoDefaultRepository } from "../data/repositories/GeneralInfoDefaultRepository";
import { GeneralInfoRepository } from "../domain/repositories/GeneralInfoRepository";
import { GlassGeneralInfo } from "../domain/entities/GlassGeneralInfo";
import { GetGeneralInformationUseCase } from "../domain/usecases/GetGeneralInformationUseCase";
import { SetMultipleUploadErrorAsyncDeletingUseCase } from "../domain/usecases/SetMultipleUploadErrorAsyncDeletingUseCase";
import { IncrementAsyncDeletionAttemptsAndResetStatusUseCase } from "../domain/usecases/IncrementAsyncDeletionAttemptsAndResetStatusUseCase";
import { RemoveAsyncDeletionsUseCase } from "../domain/usecases/RemoveAsyncDeletionsUseCase";
import consoleLogger from "../utils/consoleLogger";
import { JobResult, JobTimer, withJobTiming } from "../domain/utils/jobTiming";
import {
    AsyncDeletionResult,
    ProcessAsyncDeletionUseCase,
    QueuedDeletion,
    UploadPair,
} from "../domain/usecases/ProcessAsyncDeletionUseCase";
import { getUploadsFormDataBuilder } from "../utils/getUploadsFormDataBuilder";
import { FinishDeletedUploadResult, FinishDeletedUploadUseCase } from "../domain/usecases/FinishDeletedUploadUseCase";

const IMPORT_SUMMARY_STATUS_ERROR = "ERROR";
const DEFAULT_MAX_ATTEMPS_FOR_ASYNC_DELETIONS = 3;

// A running deletion records a sign of life this often, while DHIS2 keeps answering it (see isStaleDeletion).
const SIGN_OF_LIFE_INTERVAL_MS = 10 * 60 * 1000;

async function main() {
    const cmd = command({
        name: "Async deletions of uploaded files",
        description:
            "This script takes the ids of uploaded files that are in async-deletions in Datastore and deletes them",
        args: {},
        handler: async () => {
            try {
                const envVars = getEnvVars();

                const instance = getInstance(envVars);
                const api = getD2APiFromInstance(instance);
                await warmUpSession(api);
                const dataStoreClient = new DataStoreClient(instance);
                const runtime: "node" | "browser" = typeof window === "undefined" ? "node" : "browser";
                const uploadsFormDataBuilder = getUploadsFormDataBuilder(runtime);

                const instanceRepository = new InstanceDefaultRepository(instance, dataStoreClient);
                const glassModuleRepository = new GlassModuleDefaultRepository(dataStoreClient);
                const glassUploadsRepository = new GlassUploadsProgramRepository(api, uploadsFormDataBuilder);
                const glassDocumentsRepository = new GlassDocumentsDefaultRepository(dataStoreClient, instance);
                const risDataRepository = new RISDataCSVDefaultRepository();
                const risIndividualFungalRepository = new RISIndividualFungalDataCSVDefaultRepository();
                const sampleDataRepository = new SampleDataCSVDeafultRepository();
                const dataValuesRepository = new DataValuesDefaultRepository(instance);
                const metadataRepository = new MetadataDefaultRepository(instance);
                const dhis2EventsDefaultRepository = new Dhis2EventsDefaultRepository(instance);
                const excelRepository = new ExcelPopulateDefaultRepository();
                const programRulesMetadataDefaultRepository = new ProgramRulesMetadataDefaultRepository(instance);
                const trackerRepository = new TrackerDefaultRepository(instance);
                const amcProductDataRepository = new AMCProductDataDefaultRepository(api);
                const amcSubstanceDataRepository = new AMCSubstanceDataDefaultRepository(api);
                const glassAtcRepository = new GlassATCDefaultRepository(dataStoreClient);
                const atcRepository = new GlassATCDefaultRepository(dataStoreClient);
                const glassAsyncDeletionsRepository = new GlassAsyncDeletionsDefaultRepository(dataStoreClient);
                const glassDataSubmissionRepository = getGlassDataSubmissionRepository(api, dataStoreClient);
                const glassGeneralInfoRepository = new GeneralInfoDefaultRepository(dataStoreClient, instance);

                consoleLogger.debug(`Running asynchronous deletion for URL ${envVars.url}`);
                return getMaxAttemptsForAsyncDeletionsFromDatastore(glassGeneralInfoRepository)
                    .flatMap(generalInfo => {
                        const maxAttemptsForAsyncDeletions =
                            generalInfo?.maxAttemptsForAsyncDeletions ?? DEFAULT_MAX_ATTEMPS_FOR_ASYNC_DELETIONS;

                        return getRequestedAsyncDeletions(
                            glassAsyncDeletionsRepository,
                            glassUploadsRepository
                        ).flatMap(({ asyncUploadsToDelete, queuedUploads }) => {
                            if (!asyncUploadsToDelete || asyncUploadsToDelete.length === 0) {
                                consoleLogger.debug(`There is nothing marked for deletion`);
                                return Future.success(undefined);
                            }

                            // Separate deletions still working from those left by a crashed or hung run.
                            // A stale one is reset to PENDING and counts one attempt, so a deletion that
                            // stops the server every time ends as an error instead of looping for ever.
                            const zombieUploadIds = asyncUploadsToDelete
                                .filter(upload => isStaleDeletion(upload))
                                .map(upload => upload.uploadId);
                            const genuinelyDeletingCount = asyncUploadsToDelete.filter(
                                u => u.status === "DELETING" && !zombieUploadIds.includes(u.uploadId)
                            ).length;

                            if (genuinelyDeletingCount > 0) {
                                consoleLogger.debug(
                                    `Skipping ${genuinelyDeletingCount} uploads currently being deleted (sign of life within the last ${
                                        ASYNC_UPLOAD_STALE_AFTER_MS / 3600000
                                    }h)`
                                );
                            }
                            if (zombieUploadIds.length > 0) {
                                consoleLogger.debug(
                                    `Resetting ${zombieUploadIds.length} uploads stuck in DELETING status back to PENDING for retry, counting one attempt`
                                );
                            }

                            // Update local state so the rest of the logic sees zombies as PENDING
                            const normalizedUploads: GlassAsyncDeletion[] = asyncUploadsToDelete.map(upload =>
                                zombieUploadIds.includes(upload.uploadId)
                                    ? {
                                          ...upload,
                                          status: "PENDING" as GlassAsyncDeletionStatus,
                                          attempts: upload.attempts + 1,
                                      }
                                    : upload
                            );

                            const resetZombiesFuture: FutureData<void> = Future.sequential(
                                zombieUploadIds.map(uploadId =>
                                    new IncrementAsyncDeletionAttemptsAndResetStatusUseCase(
                                        glassAsyncDeletionsRepository
                                    ).execute(uploadId)
                                )
                            ).toVoid();

                            return resetZombiesFuture.flatMap(() => {
                                const exhaustedIds = normalizedUploads
                                    .filter(upload => upload.attempts >= maxAttemptsForAsyncDeletions)
                                    .map(upload => upload.uploadId);
                                // Only an upload this run's read found can carry the error flag. Flagging one it did
                                // not find fails the whole run ("No uploads found"), which used to stop every other
                                // deletion until the entry was removed by hand.
                                const foundUploadIds = new Set(queuedUploads.map(upload => upload.id));
                                const uploadIdsToSetAsyncDeletionErrorStatus = exhaustedIds.filter(id =>
                                    foundUploadIds.has(id)
                                );
                                const exhaustedNotFoundIds = exhaustedIds.filter(id => !foundUploadIds.has(id));

                                const uploadsToContinueAsyncDeletion = normalizedUploads.filter(
                                    upload =>
                                        upload.attempts < maxAttemptsForAsyncDeletions && upload.status === "PENDING"
                                );

                                consoleLogger.debug(
                                    `There are ${uploadsToContinueAsyncDeletion.length} uploads pending deletion and another ${exhaustedIds.length} have reached the maximum number of attempts (${exhaustedNotFoundIds.length} of them not found)`
                                );

                                const exhaustedSweepFuture: FutureData<void> = splitExhaustedNotFound(
                                    glassUploadsRepository,
                                    exhaustedNotFoundIds
                                ).flatMap(({ alreadyDeleted, unconfirmed }) => {
                                    if (unconfirmed.length > 0) {
                                        failRun(
                                            `ERROR - Deletions of uploads ${unconfirmed.join(
                                                ", "
                                            )} used all their attempts, but these uploads cannot be found (they may not exist, or this server's user may not see them): queue entries kept, nothing deleted or marked; check them by hand.`
                                        );
                                    }
                                    return deleteFromDatastoreAndSetDeletionErrorStatusToUploads(
                                        glassUploadsRepository,
                                        glassAsyncDeletionsRepository,
                                        uploadIdsToSetAsyncDeletionErrorStatus
                                    )
                                        .map(() => {
                                            if (uploadIdsToSetAsyncDeletionErrorStatus.length > 0) {
                                                failRun(
                                                    `ERROR - Deletions of uploads ${uploadIdsToSetAsyncDeletionErrorStatus.join(
                                                        ", "
                                                    )} used all their attempts and were marked as failed.`
                                                );
                                            }
                                        })
                                        .flatMap(() =>
                                            alreadyDeleted.length > 0
                                                ? removeAsyncDeletionsFromDatastore(
                                                      alreadyDeleted,
                                                      glassAsyncDeletionsRepository
                                                  )
                                                : Future.success(undefined)
                                        )
                                        .map(() => {
                                            if (alreadyDeleted.length > 0) {
                                                failRun(
                                                    `ERROR - Deletions of uploads ${alreadyDeleted.join(
                                                        ", "
                                                    )} used all their attempts, and DHIS2 shows these uploads as already deleted: queue entries removed, nothing else changed. Their documents may still be stored: finish each with delete_file_by_uploadId.ts.`
                                                );
                                            }
                                        });
                                });

                                return exhaustedSweepFuture.flatMap(() => {
                                    const uploadsIdsToContinueAsyncDeletion = uploadsToContinueAsyncDeletion.map(
                                        ({ uploadId }) => uploadId
                                    );

                                    if (uploadsIdsToContinueAsyncDeletion.length === 0) {
                                        consoleLogger.debug(`END - No uploads to continue async deletion.`);
                                        return Future.success(undefined);
                                    }

                                    return Future.joinObj({
                                        glassModules: getGlassModulesFromDatastore(glassModuleRepository),
                                        glassUploadsToDelete: Future.success(
                                            queuedUploads.filter(upload =>
                                                uploadsIdsToContinueAsyncDeletion.includes(upload.id)
                                            )
                                        ),
                                    }).flatMap(({ glassModules, glassUploadsToDelete }) => {
                                        // The queue read finds live uploads only. An upload it did not return may
                                        // have been deleted by a run that failed on its documents: finish those
                                        // documents before the entry goes (see FinishDeletedUploadUseCase).
                                        const foundIds = new Set(glassUploadsToDelete.map(u => u.id));
                                        const missingIds = uploadsIdsToContinueAsyncDeletion.filter(
                                            id => !foundIds.has(id)
                                        );

                                        const cleanupMissingFuture: FutureData<void> = Future.sequential(
                                            missingIds.map(uploadId =>
                                                new FinishDeletedUploadUseCase(
                                                    { glassAsyncDeletionsRepository, glassUploadsRepository },
                                                    upload =>
                                                        deleteUploadAndDocumentFromDatasoreAndDHIS2(upload, {
                                                            glassDocumentsRepository,
                                                            glassUploadsRepository,
                                                            glassDataSubmissionRepository,
                                                            glassModuleRepository,
                                                            instanceRepository,
                                                        })
                                                )
                                                    .execute(uploadId)
                                                    .map(result => reportFinishDeletedUpload(uploadId, result))
                                            )
                                        ).toVoid();

                                        // An upload of an unknown module cannot be deleted: it leaves the queue and is
                                        // marked as an error, and the other deletions go on.
                                        const { known, unknownModule } = splitByKnownModule(
                                            glassUploadsToDelete,
                                            glassModules
                                        );
                                        deletionRun.tried += unknownModule.length;
                                        deletionRun.failed += unknownModule.length;
                                        unknownModule.forEach(upload =>
                                            consoleLogger.error(
                                                `Module name not found for upload ${upload.id} (module ${upload.module}): removed from the deletion queue, nothing deleted`
                                            )
                                        );

                                        return cleanupMissingFuture
                                            .flatMap(() =>
                                                deleteFromDatastoreAndSetDeletionErrorStatusToUploads(
                                                    glassUploadsRepository,
                                                    glassAsyncDeletionsRepository,
                                                    unknownModule.map(upload => upload.id)
                                                )
                                            )
                                            .flatMap(() => {
                                                const uploadsToDelete: QueuedDeletion[] = known.map(upload => ({
                                                    ...upload,
                                                    attempts:
                                                        uploadsToContinueAsyncDeletion.find(
                                                            uploadAsyncDeletions =>
                                                                uploadAsyncDeletions.uploadId === upload.id
                                                        )?.attempts || 0,
                                                }));

                                                if (uploadsToDelete.length === 0) {
                                                    consoleLogger.debug(`END - No remaining uploads to delete.`);
                                                    return Future.success(undefined);
                                                }

                                                return deleteUploadedDatasets(
                                                    uploadsToDelete,
                                                    maxAttemptsForAsyncDeletions,
                                                    glassModules,
                                                    {
                                                        sampleDataRepository,
                                                        metadataRepository,
                                                        dataValuesRepository,
                                                        excelRepository,
                                                        instanceRepository,
                                                        glassDocumentsRepository,
                                                        glassUploadsRepository,
                                                        dhis2EventsDefaultRepository,
                                                        programRulesMetadataRepository:
                                                            programRulesMetadataDefaultRepository,
                                                        glassAtcRepository,
                                                        risDataRepository,
                                                        risIndividualFungalRepository,
                                                        trackerRepository,
                                                        glassModuleRepository,
                                                        atcRepository,
                                                        amcProductRepository: amcProductDataRepository,
                                                        amcSubstanceDataRepository,
                                                        glassAsyncDeletionsRepository,
                                                        glassDataSubmissionRepository,
                                                    }
                                                );
                                            }); // cleanupMissingFuture.flatMap
                                    });
                                });
                            });
                        });
                    })
                    .run(
                        () => {
                            const { tried, failed, statusWarnings, queueNotRemoved } = deletionRun;
                            if (failed === 0 && statusWarnings === 0 && queueNotRemoved === 0) {
                                consoleLogger.debug(
                                    `SUCCESS - Deleted all uploaded datasets marked for deletion with status PENDING (${tried} tried).`
                                );
                            } else {
                                failRun(
                                    `FINISHED WITH PROBLEMS - ${failed} of ${tried} deletions tried did not complete (each is retried on the next run, or closed with an error: see the ERROR lines); ${statusWarnings} deleted upload(s) left a data submission status to fix by hand (see the STATUS NOT RESET lines); ${queueNotRemoved} deletion(s) left their queue entries (see the QUEUE ENTRY NOT REMOVED lines).`
                                );
                            }
                        },
                        error => failRun(`ERROR - ${error}.`)
                    );
            } catch (e) {
                consoleLogger.error(`Async deletions have stopped with error: ${e}. Please, restart again.`);
                process.exit(1);
            }
        },
    });

    run(cmd, process.argv.slice(2));
}

/** What this run did, for its closing message and exit code. */
const deletionRun = { tried: 0, failed: 0, statusWarnings: 0, queueNotRemoved: 0 };

function getMaxAttemptsForAsyncDeletionsFromDatastore(
    glassGeneralInfoRepository: GeneralInfoRepository
): FutureData<GlassGeneralInfo> {
    return new GetGeneralInformationUseCase(glassGeneralInfoRepository).execute();
}

function deleteFromDatastoreAndSetDeletionErrorStatusToUploads(
    glassUploadsRepository: GlassUploadsRepository,
    glassAsyncDeletionsRepository: GlassAsyncDeletionsRepository,
    uploadIdsToSetAsyncDeletionErrorStatus: Id[]
): FutureData<void> {
    if (uploadIdsToSetAsyncDeletionErrorStatus.length === 0) {
        return Future.success(undefined);
    } else {
        consoleLogger.debug(
            `Setting errorAsyncDeleting to uploads ${uploadIdsToSetAsyncDeletionErrorStatus.join(
                ", "
            )} and removing from async-deletions in Datastore`
        );
        // Flag first: if removing the entries then fails, the queue reader still drops them (closedUploads).
        return new SetMultipleUploadErrorAsyncDeletingUseCase(glassUploadsRepository)
            .execute(uploadIdsToSetAsyncDeletionErrorStatus)
            .flatMap(() =>
                removeAsyncDeletionsFromDatastore(uploadIdsToSetAsyncDeletionErrorStatus, glassAsyncDeletionsRepository)
            );
    }
}

/**
 * Exhausted queue entries whose upload the run's read did not find. That read cannot tell a deleted upload from one
 * that never existed or that this server's user cannot see, so each is read again including deleted events: only an
 * upload DHIS2 shows as deleted is gone. Any other entry is kept. A failed read fails the run before anything is written.
 */
function splitExhaustedNotFound(
    glassUploadsRepository: GlassUploadsRepository,
    ids: Id[]
): FutureData<{ alreadyDeleted: Id[]; unconfirmed: Id[] }> {
    return Future.sequential(
        ids.map(id =>
            glassUploadsRepository
                .getByIdIncludingDeleted(id)
                .map(upload => ({ id, deleted: upload?.deleted === true }))
        )
    ).map(results => ({
        alreadyDeleted: results.filter(result => result.deleted).map(result => result.id),
        unconfirmed: results.filter(result => !result.deleted).map(result => result.id),
    }));
}

/** Reads the queue and drops the entries whose upload carries no deletion request (see splitByDeletionRequest). */
function getRequestedAsyncDeletions(
    glassAsyncDeletionsRepository: GlassAsyncDeletionsRepository,
    glassUploadsRepository: GlassUploadsRepository
): FutureData<RequestedAsyncDeletions> {
    return new GetRequestedAsyncDeletionsUseCase({ glassAsyncDeletionsRepository, glassUploadsRepository })
        .execute()
        .map(result => {
            result.malformedEntries.forEach(entry =>
                consoleLogger.error(
                    `Deletion queue entry ${JSON.stringify(
                        entry
                    )} has no valid upload id: removed from the deletion queue, nothing deleted`
                )
            );
            result.refusedUploads.forEach(upload =>
                consoleLogger.error(
                    `Upload ${upload.id} (org unit ${upload.orgUnit}, module ${upload.module}, period ${upload.period}, file ${upload.fileName}) has no recorded deletion request: removed from the deletion queue, nothing deleted`
                )
            );
            result.closedUploads.forEach(upload =>
                consoleLogger.error(
                    `Upload ${upload.id} (org unit ${upload.orgUnit}, module ${upload.module}, period ${upload.period}, file ${upload.fileName}) was queued again but its deletion was already closed with an error: removed from the deletion queue, nothing deleted`
                )
            );
            return result;
        });
}

function removeAsyncDeletionsFromDatastore(
    uploadIdsToRemove: Id[],
    glassAsyncDeletionsRepository: GlassAsyncDeletionsRepository
): FutureData<void> {
    return new RemoveAsyncDeletionsUseCase(glassAsyncDeletionsRepository).execute(uploadIdsToRemove);
}

/**
 * Runs the data deletion of an upload while recording signs of life on its queue entry. The reports have
 * stopped before the deletion's result is used, so they never overwrite the entry's own final update.
 */
function withSignsOfLife<Data>(
    glassAsyncDeletionsRepository: GlassAsyncDeletionsRepository,
    uploadId: Id,
    deletion: () => FutureData<Data>
): FutureData<Data> {
    return Future.success<void, string>(undefined).flatMap(() => {
        const stopReports = reportSignsOfLife(
            () =>
                glassAsyncDeletionsRepository
                    .setLastSeenAt(uploadId, new Date().toISOString())
                    .toPromise()
                    .catch(error => {
                        consoleLogger.error(
                            `Could not record that deletion of upload ${uploadId} is running: ${error}`
                        );
                        throw error;
                    }),
            SIGN_OF_LIFE_INTERVAL_MS
        );
        const stopped = () => Future.fromPromise(stopReports());

        return deletion()
            .flatMap(result => stopped().map(() => result))
            .flatMapError(error => stopped().flatMap(() => Future.error<string, Data>(error)));
    });
}

// TODO: send notification to users

function getGlassModulesFromDatastore(glassModuleRepository: GlassModuleRepository): FutureData<GlassModule[]> {
    return glassModuleRepository.getAll();
}

function getArrayBufferOfFile(
    fileId: Id,
    repositories: { glassDocumentsRepository: GlassDocumentsRepository }
): FutureData<ArrayBuffer> {
    return new DownloadDocumentAsArrayBufferUseCase(repositories.glassDocumentsRepository).execute(fileId);
}

function deleteUploadAndDocumentFromDatasoreAndDHIS2(
    upload: GlassUploads,
    repositories: {
        glassDocumentsRepository: GlassDocumentsRepository;
        glassUploadsRepository: GlassUploadsRepository;
        glassDataSubmissionRepository: GlassDataSubmissionsRepository;
        glassModuleRepository: GlassModuleRepository;
        instanceRepository: InstanceRepository;
    }
): FutureData<UploadDeleted> {
    return new DeleteDocumentInfoByUploadIdUseCase(
        repositories.glassDocumentsRepository,
        repositories.glassUploadsRepository,
        repositories.glassDataSubmissionRepository,
        repositories.glassModuleRepository,
        repositories.instanceRepository
    )
        .execute(upload.id)
        .map(deleted => {
            consoleLogger.debug(`Upload and document ${upload.fileName} deleted in Datastore and from DHIS2 documents`);
            return deleted;
        });
}

function deleteDatasetValuesOrEventsFromPrimaryUploaded(
    currentModule: GlassModule,
    upload: GlassUploads,
    arrayBuffer: ArrayBuffer | undefined,
    repositories: {
        risDataRepository: RISDataRepository;
        metadataRepository: MetadataRepository;
        dataValuesRepository: DataValuesRepository;
        dhis2EventsDefaultRepository: Dhis2EventsDefaultRepository;
        excelRepository: ExcelRepository;
        glassDocumentsRepository: GlassDocumentsRepository;
        instanceRepository: InstanceRepository;
        glassUploadsRepository: GlassUploadsRepository;
        trackerRepository: TrackerRepository;
        amcSubstanceDataRepository: AMCSubstanceDataRepository;
        glassModuleRepository: GlassModuleRepository;
    }
): FutureData<ImportSummary> {
    consoleLogger.debug(`Deleting data from primary file ${upload.id}`);
    return new DeletePrimaryFileDataUseCase(repositories).execute(currentModule, upload, arrayBuffer, true);
}

function deleteDatasetValuesOrEventsFromSecondaryUploaded(
    currentModule: GlassModule,
    upload: GlassUploads,
    arrayBuffer: ArrayBuffer,
    repositories: {
        sampleDataRepository: SampleDataRepository;
        dataValuesRepository: DataValuesRepository;
        dhis2EventsDefaultRepository: Dhis2EventsDefaultRepository;
        excelRepository: ExcelRepository;
        glassDocumentsRepository: GlassDocumentsRepository;
        metadataRepository: MetadataRepository;
        instanceRepository: InstanceRepository;
        glassUploadsRepository: GlassUploadsRepository;
        trackerRepository: TrackerRepository;
        glassModuleRepository: GlassModuleRepository;
    }
): FutureData<ImportSummary> {
    consoleLogger.debug(`Deleting data from secondary file ${upload.id}`);
    return new DeleteSecondaryFileDataUseCase(repositories).execute(currentModule, upload, arrayBuffer, true);
}

function deleteDatasetValuesOrEvents(
    primaryFileToDelete: GlassUploads | undefined,
    secondaryFileToDelete: GlassUploads | undefined,
    primaryArrayBuffer: ArrayBuffer | undefined,
    secondaryArrayBuffer: ArrayBuffer | undefined,
    currentModule: GlassModule,
    repositories: DeletionRepositories
): FutureData<{
    deletePrimaryFileSummary: ImportSummary | undefined;
    deleteSecondaryFileSummary: ImportSummary | undefined;
}> {
    const isDryRunReq = !!moduleProperties.get(currentModule.name)?.isDryRunReq;
    const deletePrimary = (): FutureData<ImportSummary | undefined> =>
        primaryFileToDelete
            ? deleteDatasetValuesOrEventsFromPrimaryUploaded(
                  currentModule,
                  primaryFileToDelete,
                  primaryArrayBuffer,
                  repositories
              )
            : Future.success(undefined);
    const deleteSecondary = (): FutureData<ImportSummary | undefined> =>
        secondaryArrayBuffer &&
        secondaryFileToDelete &&
        secondaryUploadMayHoldValues(secondaryFileToDelete.status, isDryRunReq)
            ? deleteDatasetValuesOrEventsFromSecondaryUploaded(
                  currentModule,
                  secondaryFileToDelete,
                  secondaryArrayBuffer,
                  repositories
              )
            : Future.success(undefined);

    // An AMR RIS file and its SAMPLE file: SAMPLE first, so that a refused SAMPLE delete leaves the RIS values too.
    return deletePrimaryAndSecondaryFiles(
        !!moduleProperties.get(currentModule.name)?.isSecondaryRelated,
        deleteSecondary,
        deletePrimary
    );
}

type DeletionRepositories = {
    sampleDataRepository: SampleDataRepository;
    metadataRepository: MetadataRepository;
    dataValuesRepository: DataValuesRepository;
    excelRepository: ExcelRepository;
    instanceRepository: InstanceRepository;
    glassDocumentsRepository: GlassDocumentsRepository;
    glassUploadsRepository: GlassUploadsRepository;
    dhis2EventsDefaultRepository: Dhis2EventsDefaultRepository;
    programRulesMetadataRepository: ProgramRulesMetadataRepository;
    glassAtcRepository: GlassATCRepository;
    risDataRepository: RISDataRepository;
    risIndividualFungalRepository: RISIndividualFungalDataRepository;
    trackerRepository: TrackerRepository;
    glassModuleRepository: GlassModuleRepository;
    atcRepository: GlassATCRepository;
    amcProductRepository: AMCProductDataRepository;
    amcSubstanceDataRepository: AMCSubstanceDataRepository;
    glassAsyncDeletionsRepository: GlassAsyncDeletionsRepository;
    glassDataSubmissionRepository: GlassDataSubmissionsRepository;
};

/**
 * Downloads the files the deletion reads (see primaryDeleteReadsFile) and deletes the values or events of each file
 * that may hold any (secondaryUploadMayHoldValues). False when DHIS2 reported an error or a needed file is missing.
 */
function deleteDataOfPair(
    queued: QueuedDeletion,
    { primary, secondary }: UploadPair,
    glassModules: GlassModule[],
    repositories: DeletionRepositories,
    timer: JobTimer
): FutureData<boolean> {
    const currentModule = glassModules.find(module => module.name === queued.moduleName);
    if (!currentModule) return Future.error(`Module ${queued.moduleName} not found`);

    const primaryFileToDownload = primary && primaryDeleteReadsFile(currentModule.name) ? primary : undefined;
    consoleLogger.debug(`Downloading files to delete: ${primaryFileToDownload?.fileId}, ${secondary?.fileId}`);

    return timer
        .time(
            "download",
            Future.joinObj({
                primaryArrayBuffer: primaryFileToDownload
                    ? getArrayBufferOfFile(primaryFileToDownload.fileId, repositories)
                    : Future.success(undefined),
                secondaryArrayBuffer: secondary
                    ? getArrayBufferOfFile(secondary.fileId, repositories)
                    : Future.success(undefined),
            })
        )
        .flatMap(({ primaryArrayBuffer, secondaryArrayBuffer }) => {
            const { glassAsyncDeletionsRepository } = repositories;

            if (primary) {
                return withSignsOfLife(glassAsyncDeletionsRepository, queued.id, () =>
                    // The delete requests and the read that confirms which records are gone happen inside this step.
                    timer.time(
                        "delete and confirm",
                        deleteDatasetValuesOrEvents(
                            primary,
                            secondary,
                            primaryArrayBuffer,
                            secondaryArrayBuffer,
                            currentModule,
                            repositories
                        )
                    )
                ).map(({ deletePrimaryFileSummary, deleteSecondaryFileSummary }) => {
                    timer.recordSummaries(_.compact([deletePrimaryFileSummary, deleteSecondaryFileSummary]));
                    if (deletePrimaryFileSummary) {
                        consoleLogger.debug(
                            `Delete data from primary file summary: ${JSON.stringify(deletePrimaryFileSummary)}`
                        );
                    }
                    if (deleteSecondaryFileSummary) {
                        consoleLogger.debug(
                            `Delete data from secondary file summary: ${JSON.stringify(deleteSecondaryFileSummary)}`
                        );
                    }
                    if (
                        deletePrimaryFileSummary?.status === IMPORT_SUMMARY_STATUS_ERROR ||
                        deleteSecondaryFileSummary?.status === IMPORT_SUMMARY_STATUS_ERROR
                    ) {
                        consoleLogger.error(
                            `An error occured while deleting the data. Primary file: ${primary.fileName}, secondary file: ${secondary?.fileName}`
                        );
                        return false;
                    }
                    if (deletePrimaryFileSummary)
                        consoleLogger.debug(`Data from primary file ${primary.fileName} deleted`);
                    if (secondary && deleteSecondaryFileSummary) {
                        consoleLogger.debug(`Data from secondary file ${secondary.fileName} deleted`);
                    }
                    return true;
                });
            }

            if (secondary && secondaryArrayBuffer) {
                const isDryRunReq = !!moduleProperties.get(currentModule.name)?.isDryRunReq;
                if (!secondaryUploadMayHoldValues(secondary.status, isDryRunReq)) return Future.success(true);

                consoleLogger.debug(`Delete only secondary uploaded dataset`);
                return withSignsOfLife(glassAsyncDeletionsRepository, queued.id, () =>
                    timer.time(
                        "delete and confirm",
                        deleteDatasetValuesOrEventsFromSecondaryUploaded(
                            currentModule,
                            secondary,
                            secondaryArrayBuffer,
                            repositories
                        )
                    )
                ).map(deleteSecondaryFileSummary => {
                    timer.recordSummaries(_.compact([deleteSecondaryFileSummary]));
                    if (deleteSecondaryFileSummary) {
                        consoleLogger.debug(
                            `Delete data from secondary file summary: ${JSON.stringify(deleteSecondaryFileSummary)}`
                        );
                    }
                    if (
                        deleteSecondaryFileSummary &&
                        deleteSecondaryFileSummary.status !== IMPORT_SUMMARY_STATUS_ERROR
                    ) {
                        consoleLogger.debug(`Data from secondary file ${secondary.fileName} deleted`);
                        return true;
                    }
                    consoleLogger.error(
                        `An error occured while deleting the data. Secondary file: ${secondary.fileName}`
                    );
                    return false;
                });
            }

            consoleLogger.error(
                `An error occured while deleting file, file not found. Upload selected to delete: ${queued.id}`
            );
            return Future.success(false);
        });
}

// Each queue entry goes through ProcessAsyncDeletionUseCase, which re-reads it, decides and records the outcome;
// the steps that delete data and records are the server's own (deleteDataOfPair, the shared record delete).
function deleteUploadedDatasets(
    uploadsToDelete: QueuedDeletion[],
    maxAttemptsForAsyncDeletions: number,
    glassModules: GlassModule[],
    repositories: DeletionRepositories
): FutureData<void> {
    return Future.sequential(
        uploadsToDelete.map(uploadToDelete =>
            Future.fromPromise(new Promise(resolve => setTimeout(resolve, 500))).flatMap(() => {
                const timer = new JobTimer({
                    kind: "delete",
                    module: uploadToDelete.moduleName,
                    fileType: uploadToDelete.fileType,
                    uploadId: uploadToDelete.id,
                    rows: uploadToDelete.rows,
                });
                return withJobTiming(
                    timer,
                    new ProcessAsyncDeletionUseCase(repositories, {
                        deleteData: pair => deleteDataOfPair(uploadToDelete, pair, glassModules, repositories, timer),
                        deleteUploadRecord: upload => deleteUploadAndDocumentFromDatasoreAndDHIS2(upload, repositories),
                    }).execute(uploadToDelete, maxAttemptsForAsyncDeletions),
                    getDeletionTimingResult
                ).map(result => reportDeletion(uploadToDelete, result));
            })
        )
    ).toVoid();
}

/** How the run ended for the timing line; undefined when the queue entry was skipped, so nothing ran. */
function getDeletionTimingResult(result: AsyncDeletionResult): JobResult | undefined {
    switch (result.kind) {
        case "skipped":
            return undefined;
        case "deleted":
            return "SUCCESS";
        case "retry":
        case "closed":
            return "ERROR";
    }
}

/** A queue entry whose upload the queue read did not return (see FinishDeletedUploadUseCase). */
function reportFinishDeletedUpload(uploadId: Id, result: FinishDeletedUploadResult): void {
    switch (result.kind) {
        case "skipped":
            return;
        case "dropped":
            consoleLogger.error(
                `Upload ${uploadId}: ${result.reason}. Removed from the deletion queue, nothing deleted`
            );
            return;
        case "finished":
            deletionRun.tried++;
            consoleLogger.debug(
                `SUCCESS - Upload ${uploadId} was already deleted; the documents a failed run had left are now deleted`
            );
            if (result.statusWarning) {
                deletionRun.statusWarnings++;
                failRun(`STATUS NOT RESET - ${result.statusWarning}`);
            }
            if (result.queueNotRemoved) {
                deletionRun.queueNotRemoved++;
                failRun(`QUEUE ENTRY NOT REMOVED - ${result.queueNotRemoved}. Its documents are deleted.`);
            }
            return;
        case "retry":
            deletionRun.tried++;
            deletionRun.failed++;
            consoleLogger.error(
                `Deletion of upload ${uploadId} did not complete and will be retried: ${result.reason}`
            );
            return;
        case "kept":
            deletionRun.tried++;
            deletionRun.failed++;
            consoleLogger.error(`Deletion of upload ${uploadId} kept in the queue for the next run: ${result.reason}`);
            return;
    }
}

/** Deletion and status reset are reported on separate lines: a reset that failed never hides behind the deletion. */
function reportDeletion(queued: QueuedDeletion, result: AsyncDeletionResult): void {
    switch (result.kind) {
        case "skipped":
            return;
        case "deleted":
            deletionRun.tried++;
            consoleLogger.debug(`SUCCESS - Deleted uploads ${result.uploadIds.join(", ")} (queued ${queued.id})`);
            result.statusWarnings.forEach(warning => {
                deletionRun.statusWarnings++;
                failRun(`STATUS NOT RESET - ${warning}`);
            });
            if (result.queueNotRemoved) {
                deletionRun.queueNotRemoved++;
                failRun(
                    `QUEUE ENTRY NOT REMOVED - ${
                        result.queueNotRemoved
                    }. The uploads are deleted: do not delete them again; the entries are dropped after the stale reset (${
                        ASYNC_UPLOAD_STALE_AFTER_MS / 3600000
                    }h).`
                );
            }
            return;
        case "retry":
            deletionRun.tried++;
            deletionRun.failed++;
            consoleLogger.error(
                `Deletion of upload ${queued.id} did not complete and will be retried (attempt ${
                    queued.attempts + 1
                }): ${result.reason}`
            );
            return;
        case "closed":
            deletionRun.tried++;
            deletionRun.failed++;
            failRun(
                `ERROR - Deletion of uploads ${result.uploadIds.join(", ")} closed, ${
                    result.reason
                }. errorAsyncDeleting set, deletion request kept: an admin must check them.`
            );
            return;
    }
}

main();
