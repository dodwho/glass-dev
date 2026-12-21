import { command, run } from "cmd-ts";
import "dotenv/config";

import { failRun, getEnvVars, getInstance, getUploadDocumentsInstance, warmUpSession } from "./common";
import { getD2APiFromInstance } from "../utils/d2-api";
import { DataStoreClient } from "../data/data-store/DataStoreClient";
import { GeneralInfoRepository } from "../domain/repositories/GeneralInfoRepository";
import { GlassGeneralInfo } from "../domain/entities/GlassGeneralInfo";
import { Future, FutureData } from "../domain/entities/Future";
import { GetGeneralInformationUseCase } from "../domain/usecases/GetGeneralInformationUseCase";
import { GeneralInfoDefaultRepository } from "../data/repositories/GeneralInfoDefaultRepository";
import { GlassAsyncUploadsRepository } from "../domain/repositories/GlassAsyncUploadsRepository";
import { GlassAsyncUpload, GlassAsyncUploadStatus } from "../domain/entities/GlassAsyncUploads";
import { GetAsyncUploadsUseCase } from "../domain/usecases/GetAsyncUploadsUseCase";
import { GlassAsyncUploadsDefaultRepository } from "../data/repositories/GlassAsyncUploadsDefaultRepository";
import { Id } from "../domain/entities/Ref";
import { GlassUploadsRepository } from "../domain/repositories/GlassUploadsRepository";
import { RemoveAsyncUploadsUseCase } from "../domain/usecases/RemoveAsyncUploadsUseCase";
import { SetMultipleUploadErrorAsyncUploadingUseCase } from "../domain/usecases/SetMultipleUploadErrorAsyncUploadingUseCase";
import { GlassUploadsProgramRepository } from "../data/repositories/GlassUploadsProgramRepository";
import { GlassModuleRepository } from "../domain/repositories/GlassModuleRepository";
import { GlassModule } from "../domain/entities/GlassModule";
import { GlassModuleDefaultRepository } from "../data/repositories/GlassModuleDefaultRepository";
import { getQueuedUploadRefusal, GlassUploads, GlassUploadsStatus } from "../domain/entities/GlassUploads";
import { SetUploadStatusUseCase } from "../domain/usecases/SetUploadStatusUseCase";
import { GetGlassUploadByIdUseCase } from "../domain/usecases/GetGlassUploadByIdUseCase";
import { AsyncImportPrimaryFileUseCase } from "../domain/usecases/data-entry/AsyncImportPrimaryFileUseCase";
import { Country } from "../domain/entities/Country";
import { CountryRepository } from "../domain/repositories/CountryRepository";
import { GetAllCountriesUseCase } from "../domain/usecases/GetAllCountriesUseCase";
import { CountryDefaultRepository } from "../data/repositories/CountryDefaultRepository";
import { Maybe } from "../utils/ts-utils";
import { CustomDataColumns } from "../domain/entities/data-entry/amr-individual-fungal-external/RISIndividualFungalData";
import { RISIndividualFungalDataRepository } from "../domain/repositories/data-entry/RISIndividualFungalDataRepository";
import { ImportSummary } from "../domain/entities/data-entry/ImportSummary";
import { GlassDocumentsRepository } from "../domain/repositories/GlassDocumentsRepository";
import { DownloadDocumentUseCase } from "../domain/usecases/DownloadDocumentUseCase";
import { toNamedFile } from "./utils/namedFile";
import { GlassDocumentsDefaultRepository } from "../data/repositories/GlassDocumentsDefaultRepository";
import { RISIndividualFungalDataCSVDefaultRepository } from "../data/repositories/data-entry/RISIndividualFungalDataCSVDefaultRepository";
import { SampleDataRepository } from "../domain/repositories/data-entry/SampleDataRepository";
import { AsyncImportSecondaryFileUseCase } from "../domain/usecases/data-entry/AsyncImportSecondaryFileUseCase";
import { runAsyncSampleImport } from "../domain/usecases/data-entry/amr/runAsyncSampleImport";
import { SampleDataCSVDeafultRepository } from "../data/repositories/data-entry/SampleDataCSVDeafultRepository";
import { MetadataRepository } from "../domain/repositories/MetadataRepository";
import { TrackerRepository } from "../domain/repositories/TrackerRepository";
import { AsyncUploadProgressRepository } from "../domain/repositories/AsyncUploadProgressRepository";
import { StoredAsyncUploadProgress } from "../domain/entities/AsyncUploadProgress";
import { TrackerDefaultRepository } from "../data/repositories/TrackerDefaultRepository";
import { AsyncUploadProgressDataStoreRepository } from "../data/repositories/AsyncUploadProgressDataStoreRepository";
import {
    findStuckAsyncUploads,
    importProgressOf,
    recoverInterruptedAsyncUploads,
    removeCompletedProgress,
    COMPLETED_RETRY_FACTOR,
    splitByMaxAttempts,
} from "../domain/usecases/data-entry/utils/AsyncUploadProgressTracker";
import { MetadataDefaultRepository } from "../data/repositories/MetadataDefaultRepository";
import { DataValuesDefaultRepository } from "../data/repositories/data-entry/DataValuesDefaultRepository";
import { DataValuesRepository } from "../domain/repositories/data-entry/DataValuesRepository";
import { RemoveAsyncUploadByIdUseCase } from "../domain/usecases/RemoveAsyncUploadByIdUseCase";
import { IncrementAsyncUploadAttemptsAndResetStatusUseCase } from "../domain/usecases/IncrementAsyncUploadAttemptsAndResetStatusUseCase";
import { GetAsyncUploadByIdUseCase } from "../domain/usecases/GetAsyncUploadByIdUseCase";
import { SetAsyncUploadStatusUseCase } from "../domain/usecases/SetAsyncUploadStatusUseCase";
import consoleLogger from "../utils/consoleLogger";
import { JobTimer, withJobTiming } from "../domain/utils/jobTiming";
import { moduleProperties } from "../domain/utils/ModuleProperties";
import { getGlassDataSubmissionRepository } from "../data/repositories/GlassDataSubmissionSelectedRepository";
import { GlassDataSubmissionsRepository } from "../domain/repositories/GlassDataSubmissionRepository";
import { decideQueuedImport, readEditModeForQueuedWork } from "../domain/usecases/queuedWorkLock";
import { getUploadsFormDataBuilder } from "../utils/getUploadsFormDataBuilder";

const DEFAULT_MAX_ATTEMPS_FOR_ASYNC_UPLOADS = 3;
// A failing upload does not stop the queue, but this many failures in a row do: the cause is probably DHIS2, and
// trying the rest would use up one of their attempts each.
const MAX_UPLOAD_FAILURES_IN_A_ROW = 2;
/** How the import of a queue entry ends when the entry is refused (see getQueuedUploadRefusal). */
const REFUSED_ENTRY = "refused entry";

async function main() {
    const cmd = command({
        name: "Async uploads of files for AMR - Individual and AMR - Fungal Datasets",
        description: "This script takes the upload in Datastore and uploads the data to DHIS2 asynchronously.",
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

                const glassGeneralInfoRepository = new GeneralInfoDefaultRepository(dataStoreClient, instance);
                const glassAsyncUploadsRepository = new GlassAsyncUploadsDefaultRepository(dataStoreClient);
                const glassUploadsRepository = new GlassUploadsProgramRepository(api, uploadsFormDataBuilder);
                const glassModuleRepository = new GlassModuleDefaultRepository(dataStoreClient);
                const countryRepository = new CountryDefaultRepository(api);
                const documentsInstance = getUploadDocumentsInstance(envVars);
                const glassDocumentsRepository = new GlassDocumentsDefaultRepository(
                    dataStoreClient,
                    instance,
                    documentsInstance
                );
                const risIndividualFungalRepository = new RISIndividualFungalDataCSVDefaultRepository();
                const sampleDataRepository = new SampleDataCSVDeafultRepository();
                const trackerRepository = new TrackerDefaultRepository(instance);
                const asyncUploadProgressRepository = new AsyncUploadProgressDataStoreRepository(api);
                const metadataRepository = new MetadataDefaultRepository(instance);
                const dataValuesRepository = new DataValuesDefaultRepository(instance);
                const glassDataSubmissionRepository = getGlassDataSubmissionRepository(api, dataStoreClient);

                consoleLogger.debug(`Running asynchronous upload for URL ${envVars.url}`);
                return getMaxAttemptsForAsyncUploadsFromDatastore(glassGeneralInfoRepository).run(
                    generalInfo => {
                        const maxAttemptsForAsyncUploads =
                            generalInfo?.maxAttemptsForAsyncUploads ?? DEFAULT_MAX_ATTEMPS_FOR_ASYNC_UPLOADS;

                        return recoverInterruptedImports({
                            asyncUploadProgressRepository,
                            trackerRepository,
                            glassUploadsRepository,
                            glassAsyncUploadsRepository,
                        })
                            .flatMap(() =>
                                Future.joinObj({
                                    asyncUploads: getAsyncUploadsFromDatastore(glassAsyncUploadsRepository),
                                    progresses: asyncUploadProgressRepository.getAll(),
                                })
                            )
                            .run(
                                ({ asyncUploads, progresses }) => {
                                    reportUnknownProgress(progresses);
                                    if (asyncUploads && asyncUploads.length > 0) {
                                        // An upload whose import finished is never marked failed (see splitByMaxAttempts).
                                        const {
                                            toFail: uploadIdsToSetAsyncUploadErrorStatus,
                                            toDrop: uploadIdsToDrop,
                                            toContinue: uploadsToContinueAsyncUpload,
                                        } = splitByMaxAttempts(asyncUploads, progresses, maxAttemptsForAsyncUploads);

                                        consoleLogger.debug(
                                            `There are ${asyncUploads.length} uploads marked for being imported. ${uploadIdsToSetAsyncUploadErrorStatus.length} of them have reached the maximum number of attempts and will be marked as error`
                                        );
                                        const queueRepositories = {
                                            glassAsyncUploadsRepository,
                                            glassUploadsRepository,
                                        };
                                        const dropFinishedButUnsaved =
                                            uploadIdsToDrop.length > 0
                                                ? removeAsyncUploadsFromDatastore(
                                                      queueRepositories,
                                                      uploadIdsToDrop
                                                  ).toVoid()
                                                : Future.success<void, string>(undefined);

                                        return dropFinishedButUnsaved
                                            .flatMap(() =>
                                                deleteAsyncUploadsAndSetAsyncUploadErrorStatusToUploads(
                                                    queueRepositories,
                                                    uploadIdsToSetAsyncUploadErrorStatus,
                                                    asyncUploads
                                                        .filter(({ type }) => type === "secondary")
                                                        .map(({ uploadId }) => uploadId)
                                                )
                                            )
                                            .run(
                                                () => {
                                                    if (uploadIdsToDrop.length > 0) {
                                                        failRun(
                                                            `ERROR - Uploads ${uploadIdsToDrop.join(
                                                                ", "
                                                            )} finished importing, or have a progress record that cannot be used, and their final status could not be saved after ${
                                                                maxAttemptsForAsyncUploads * COMPLETED_RETRY_FACTOR
                                                            } attempts (upload deleted, summary unreadable or record UNKNOWN): removed from async-uploads, not marked as failed, progress record kept. Check them by hand.`
                                                        );
                                                    }
                                                    if (uploadIdsToSetAsyncUploadErrorStatus.length > 0) {
                                                        failRun(
                                                            `ERROR - Uploads ${uploadIdsToSetAsyncUploadErrorStatus.join(
                                                                ", "
                                                            )} used all their attempts and were marked as failed.`
                                                        );
                                                    }
                                                    if (uploadsToContinueAsyncUpload.length > 0) {
                                                        return getGlassModulesFromDatastore(glassModuleRepository).run(
                                                            glassModules => {
                                                                return getAllCountries(countryRepository).run(
                                                                    allCountries => {
                                                                        return uploadDatasets(
                                                                            {
                                                                                glassUploadsRepository,
                                                                                glassDocumentsRepository,
                                                                                risIndividualFungalRepository,
                                                                                sampleDataRepository,
                                                                                trackerRepository,
                                                                                asyncUploadProgressRepository,
                                                                                metadataRepository,
                                                                                dataValuesRepository,
                                                                                glassAsyncUploadsRepository,
                                                                                glassDataSubmissionRepository,
                                                                            },
                                                                            maxAttemptsForAsyncUploads,
                                                                            uploadsToContinueAsyncUpload,
                                                                            glassModules,
                                                                            allCountries
                                                                        ).run(
                                                                            () => {
                                                                                consoleLogger.debug(
                                                                                    `SUCCESS - Imported all datasets marked for async importing with status PENDING.`
                                                                                );
                                                                            },
                                                                            error => {
                                                                                failRun(
                                                                                    `ERROR - An error occured while importing: ${error}`
                                                                                );
                                                                            }
                                                                        );
                                                                    },
                                                                    error =>
                                                                        failRun(
                                                                            `ERROR - Error while getting all countries: ${error}.`
                                                                        )
                                                                );
                                                            },
                                                            error =>
                                                                failRun(
                                                                    `ERROR - Error while getting GLASS modules from Datastore: ${error}.`
                                                                )
                                                        );
                                                    } else {
                                                        consoleLogger.debug(
                                                            `There is nothing marked for async upload in Datastore.`
                                                        );
                                                    }
                                                },
                                                error =>
                                                    failRun(
                                                        `ERROR - Error while setting errorAsyncUploading in Datastore: ${error}.`
                                                    )
                                            );
                                    } else {
                                        consoleLogger.debug(`There is nothing marked for async upload in Datastore.`);
                                    }
                                },
                                error => failRun(`ERROR - Error while getting async uploads from Datastore: ${error}.`)
                            );
                    },
                    error => failRun(`ERROR - Error while getting general info from Datastore: ${error}.`)
                );
            } catch (e) {
                consoleLogger.error(`Async uploads have stopped with error: ${e}. Please, restart again.`);
                process.exit(1);
            }
        },
    });

    run(cmd, process.argv.slice(2));
}

/** Every run that finds an UNKNOWN progress record fails, naming it, until an operator has looked at it. */
function reportUnknownProgress(progresses: StoredAsyncUploadProgress[]): void {
    progresses.forEach(progress => {
        if (progress.state !== "UNKNOWN") return;
        failRun(
            `ERROR - Progress of upload ${progress.uploadId} is UNKNOWN: ${progress.problem}. Nothing is undone, imported or marked failed from it; check the key in the glass-async-upload-progress namespace by hand.`
        );
    });
}

/**
 * Undoes imports left behind by a crashed or failed earlier run and puts their uploads back in the queue.
 * Never stops the run: a failure is logged and retried by the next run.
 */
function recoverInterruptedImports(repositories: {
    asyncUploadProgressRepository: AsyncUploadProgressRepository;
    trackerRepository: TrackerRepository;
    glassUploadsRepository: GlassUploadsRepository;
    glassAsyncUploadsRepository: GlassAsyncUploadsRepository;
}): FutureData<void> {
    const { glassAsyncUploadsRepository } = repositories;

    return recoverInterruptedAsyncUploads(repositories)
        .flatMap(recoveredUploadIds =>
            getAsyncUploadsFromDatastore(glassAsyncUploadsRepository).flatMap(asyncUploads =>
                Future.sequential(
                    asyncUploads
                        .filter(upload => upload.status === "UPLOADING" && recoveredUploadIds.includes(upload.uploadId))
                        .map(upload => {
                            consoleLogger.debug(`Interrupted import of upload ${upload.uploadId} undone: queued again`);
                            return new IncrementAsyncUploadAttemptsAndResetStatusUseCase(
                                glassAsyncUploadsRepository
                            ).execute(upload.uploadId);
                        })
                )
            )
        )
        .toVoid()
        .flatMapError(error => {
            consoleLogger.error(`Recovery of interrupted imports failed, will retry on the next run: ${error}`);
            return Future.success<void, string>(undefined);
        })
        .flatMap(() => requeueStuckUploads(repositories));
}

/** Puts back in the queue the uploads left UPLOADING by a run that stopped before or after its import. */
function requeueStuckUploads(repositories: {
    asyncUploadProgressRepository: AsyncUploadProgressRepository;
    glassAsyncUploadsRepository: GlassAsyncUploadsRepository;
}): FutureData<void> {
    const { glassAsyncUploadsRepository } = repositories;

    return Future.joinObj({
        asyncUploads: getAsyncUploadsFromDatastore(glassAsyncUploadsRepository),
        progresses: repositories.asyncUploadProgressRepository.getAll(),
    })
        .flatMap(({ asyncUploads, progresses }) => {
            const { retry, finish, stamp } = findStuckAsyncUploads(asyncUploads, progresses);

            return Future.sequential([
                ...retry.map(uploadId => {
                    consoleLogger.debug(`Upload ${uploadId} stopped before its import: queued again`);
                    return new IncrementAsyncUploadAttemptsAndResetStatusUseCase(glassAsyncUploadsRepository).execute(
                        uploadId
                    );
                }),
                ...finish.map(uploadId => {
                    consoleLogger.debug(`Upload ${uploadId} was imported but its status was not saved: queued again`);
                    return setAsyncUploadStatus(glassAsyncUploadsRepository, uploadId, "PENDING");
                }),
                ...stamp.map(uploadId => {
                    consoleLogger.debug(`Upload ${uploadId} has no start time: recorded now`);
                    return setAsyncUploadStatus(glassAsyncUploadsRepository, uploadId, "UPLOADING");
                }),
            ]);
        })
        .toVoid()
        .flatMapError(error => {
            consoleLogger.error(`Recovery of stuck uploads failed, will retry on the next run: ${error}`);
            return Future.success<void, string>(undefined);
        });
}

function getMaxAttemptsForAsyncUploadsFromDatastore(
    glassGeneralInfoRepository: GeneralInfoRepository
): FutureData<GlassGeneralInfo> {
    return new GetGeneralInformationUseCase(glassGeneralInfoRepository).execute();
}

function getAsyncUploadsFromDatastore(
    glassAsyncUploadsRepository: GlassAsyncUploadsRepository
): FutureData<GlassAsyncUpload[]> {
    return new GetAsyncUploadsUseCase(glassAsyncUploadsRepository).execute();
}

function removeAsyncUploadsFromDatastore(
    repositories: {
        glassAsyncUploadsRepository: GlassAsyncUploadsRepository;
        glassUploadsRepository: GlassUploadsRepository;
    },
    uploadIdsToRemove: Id[],
    secondaryUploadIds: Id[] = []
): FutureData<Id[]> {
    return new RemoveAsyncUploadsUseCase(repositories).execute(uploadIdsToRemove, secondaryUploadIds);
}

function deleteAsyncUploadsAndSetAsyncUploadErrorStatusToUploads(
    repositories: {
        glassAsyncUploadsRepository: GlassAsyncUploadsRepository;
        glassUploadsRepository: GlassUploadsRepository;
    },
    uploadIdsToSetAsyncUploadsErrorStatus: Id[],
    secondaryUploadIds: Id[] = []
): FutureData<void> {
    if (uploadIdsToSetAsyncUploadsErrorStatus.length === 0) {
        return Future.success(undefined);
    } else {
        consoleLogger.debug(
            `Setting errorAsyncUploading to uploads ${uploadIdsToSetAsyncUploadsErrorStatus.join(
                ", "
            )} and removing from async-uploads in Datastore`
        );
        // Only uploads that are waiting to be imported are marked: a queue entry never changes a finished upload.
        return removeAsyncUploadsFromDatastore(
            repositories,
            uploadIdsToSetAsyncUploadsErrorStatus,
            secondaryUploadIds
        ).flatMap(waitingUploadIds => {
            if (waitingUploadIds.length === 0) return Future.success(undefined);
            return new SetMultipleUploadErrorAsyncUploadingUseCase(repositories.glassUploadsRepository)
                .execute(waitingUploadIds)
                .flatMap(() => {
                    return Future.success(undefined);
                });
        });
    }
}

function getGlassModulesFromDatastore(glassModuleRepository: GlassModuleRepository): FutureData<GlassModule[]> {
    return glassModuleRepository.getAll();
}

function getAllCountries(countryRepository: CountryRepository): FutureData<Country[]> {
    return new GetAllCountriesUseCase(countryRepository).execute();
}

function getUploadById(glassUploadsRepository: GlassUploadsRepository, uploadId: Id): FutureData<GlassUploads> {
    return new GetGlassUploadByIdUseCase(glassUploadsRepository).execute(uploadId).flatMap(upload => {
        return Future.success(upload);
    });
}

function setUploadStatus(
    glassUploadsRepository: GlassUploadsRepository,
    uploadId: Id,
    status: GlassUploadsStatus
): FutureData<void> {
    return new SetUploadStatusUseCase(glassUploadsRepository).execute({
        id: uploadId,
        status: status,
    });
}

function setAsyncUploadStatus(
    glassAsyncUploadsRepository: GlassAsyncUploadsRepository,
    uploadId: Id,
    status: GlassAsyncUploadStatus
): FutureData<void> {
    return new SetAsyncUploadStatusUseCase(glassAsyncUploadsRepository).execute(uploadId, status);
}

/**
 * The stored document as a File named like the upload: the readers name the file in their errors and treat a name
 * ending in .csv as CSV even when DHIS2 served another content type.
 */
function downloadFile(
    glassDocumentsRepository: GlassDocumentsRepository,
    fileId: Id,
    fileName: string
): FutureData<File> {
    return new DownloadDocumentUseCase(glassDocumentsRepository)
        .execute(fileId)
        .flatMap(blob => toNamedFile(blob, fileName));
}

function removeAsyncUploadByIdFromDatastore(
    glassAsyncUploadsRepository: GlassAsyncUploadsRepository,
    glassUploadsRepository: GlassUploadsRepository,
    uploadIdToRemove: Id
): FutureData<void> {
    console.debug(`[${new Date().toISOString()}] Removing upload ${uploadIdToRemove} from async-uploads in Datastore`);
    return new RemoveAsyncUploadByIdUseCase({ glassAsyncUploadsRepository }).execute(uploadIdToRemove);
}

function incrementAsyncUploadsOrDeleteIfMaxAttemptAndSetErrorStatus(
    repositories: {
        glassAsyncUploadsRepository: GlassAsyncUploadsRepository;
        glassUploadsRepository: GlassUploadsRepository;
        asyncUploadProgressRepository: AsyncUploadProgressRepository;
    },
    asyncUpload: GlassAsyncUpload,
    maxAttemptsForAsyncDeletions: number
): FutureData<void> {
    const { glassAsyncUploadsRepository } = repositories;
    const retry = () =>
        new IncrementAsyncUploadAttemptsAndResetStatusUseCase(glassAsyncUploadsRepository).execute(
            asyncUpload.uploadId
        );

    if (asyncUpload.attempts + 1 < maxAttemptsForAsyncDeletions) return retry();

    return importProgressOf(repositories.asyncUploadProgressRepository, asyncUpload.uploadId).flatMap(progress => {
        if (progress.state === "COMPLETED") {
            consoleLogger.error(
                `Upload ${asyncUpload.uploadId} has used its attempts but its import finished: it is not marked as failed and is tried again to save its final status`
            );
            return retry();
        }
        if (progress.state === "UNKNOWN") {
            failRun(
                `ERROR - Upload ${asyncUpload.uploadId} has used its attempts and its progress is UNKNOWN (${progress.problem}): it is not marked as failed, because its import may have stored data, and is tried again (the retry imports nothing).`
            );
            return retry();
        }

        consoleLogger.debug(
            `Upload ${asyncUpload.uploadId} has reached the maximum number of attempts (${maxAttemptsForAsyncDeletions}). Setting errorAsyncUploading in upload and removing from async-uploads in Datastore.`
        );
        return deleteAsyncUploadsAndSetAsyncUploadErrorStatusToUploads(
            repositories,
            [asyncUpload.uploadId],
            asyncUpload.type === "secondary" ? [asyncUpload.uploadId] : []
        );
    });
}

function setFinalStatus(
    glassUploadsRepository: GlassUploadsRepository,
    uploadId: Id,
    hasBlockingErrors: boolean,
    hasImportedValues: boolean
): FutureData<void> {
    if (hasBlockingErrors) {
        const status: GlassUploadsStatus = hasImportedValues ? "IMPORTED" : "UPLOADED";
        consoleLogger.debug(`Setting status to ${status} for upload ${uploadId} with blocking errors`);
        return setUploadStatus(glassUploadsRepository, uploadId, status).flatMap(() => {
            return Future.success(undefined);
        });
    } else {
        consoleLogger.debug(`Setting status to VALIDATED for upload ${uploadId} without blocking errors`);
        return setUploadStatus(glassUploadsRepository, uploadId, "VALIDATED").flatMap(() => {
            return Future.success(undefined);
        });
    }
}

function isPendingUpload(glassAsyncUploadsRepository: GlassAsyncUploadsRepository, uploadId: Id): FutureData<boolean> {
    return new GetAsyncUploadByIdUseCase(glassAsyncUploadsRepository).execute(uploadId).flatMap(upload => {
        return Future.success(upload?.status === "PENDING");
    });
}

// STEP 2: Import data & Consistency checks
function asyncPrimaryFileSubmission(
    repositories: {
        risIndividualFungalRepository: RISIndividualFungalDataRepository;
        trackerRepository: TrackerRepository;
        asyncUploadProgressRepository: AsyncUploadProgressRepository;
        glassDocumentsRepository: GlassDocumentsRepository;
        glassUploadsRepository: GlassUploadsRepository;
        metadataRepository: MetadataRepository;
        glassAsyncUploadsRepository: GlassAsyncUploadsRepository;
    },
    params: {
        primaryUploadId: Id;
        inputBlob: Blob;
        glassModule: GlassModule;
        orgUnitId: Id;
        countryCode: string;
        period: string;
        program: Maybe<{
            id: Id;
            programStageId: string;
        }>;
        dataColumns: CustomDataColumns;
        allCountries: Country[];
        timer: JobTimer;
    }
): FutureData<ImportSummary[]> {
    consoleLogger.debug(
        `Importing primary file ${params.primaryUploadId} for module ${params.glassModule.name}, org unit ${params.orgUnitId} and period ${params.period}`
    );
    return new AsyncImportPrimaryFileUseCase(repositories).execute(params);
}

// STEP 2: Import data & Consistency checks
function asyncSecondaryFileSubmission(
    repositories: {
        metadataRepository: MetadataRepository;
        sampleDataRepository: SampleDataRepository;
        dataValuesRepository: DataValuesRepository;
        glassUploadsRepository: GlassUploadsRepository;
        glassAsyncUploadsRepository: GlassAsyncUploadsRepository;
    },
    params: {
        secondaryUploadId: Id;
        inputBlob: Blob;
        batchId: string;
        glassModule: GlassModule;
        period: string;
        orgUnitId: Id;
        countryCode: string;
        dryRun: boolean;
    }
): FutureData<ImportSummary[]> {
    consoleLogger.debug(
        `Importing secondary file ${params.secondaryUploadId} for module ${params.glassModule.name}, org unit ${params.orgUnitId} and period ${params.period}`
    );
    return new AsyncImportSecondaryFileUseCase(repositories).execute(params);
}

function manageAsyncUploadPrimaryFile(
    repositories: {
        risIndividualFungalRepository: RISIndividualFungalDataRepository;
        trackerRepository: TrackerRepository;
        asyncUploadProgressRepository: AsyncUploadProgressRepository;
        glassDocumentsRepository: GlassDocumentsRepository;
        glassUploadsRepository: GlassUploadsRepository;
        metadataRepository: MetadataRepository;
        glassAsyncUploadsRepository: GlassAsyncUploadsRepository;
    },
    primaryUpload: GlassUploads,
    asyncUpload: GlassAsyncUpload,
    module: GlassModule,
    allCountries: Country[],
    timer: JobTimer
): FutureData<void> {
    timer.describe({ module: module.name, fileType: primaryUpload.fileType, rows: primaryUpload.rows });
    consoleLogger.debug(
        `Importing ${primaryUpload.id} from module ${module.name}, org unit ${primaryUpload.orgUnit} and period ${primaryUpload.period}`
    );

    return timer
        .time(
            "status",
            setAsyncUploadStatus(repositories.glassAsyncUploadsRepository, asyncUpload.uploadId, "UPLOADING")
        )
        .flatMap(() => {
            return timer
                .time(
                    "download",
                    downloadFile(repositories.glassDocumentsRepository, primaryUpload.fileId, primaryUpload.fileName)
                )
                .flatMap(inputBlob => {
                    consoleLogger.debug(`Downloaded blob for primary upload ${primaryUpload.id}`);
                    return asyncPrimaryFileSubmission(repositories, {
                        primaryUploadId: primaryUpload.id,
                        inputBlob: inputBlob,
                        glassModule: module,
                        orgUnitId: primaryUpload.orgUnit,
                        countryCode: primaryUpload.countryCode,
                        period: primaryUpload.period,
                        program: module.programs?.[0],
                        dataColumns: module.customDataColumns || [],
                        allCountries: allCountries,
                        timer,
                    }).flatMap(importSummaries => {
                        timer.recordSummaries(importSummaries);
                        const hasBlockingErrors = importSummaries.some(summary => summary.blockingErrors.length > 0);
                        const hasImportedValues = importSummaries.some(summary => summary.importCount.imported > 0);
                        if (hasImportedValues) {
                            consoleLogger.debug(
                                `Data has been imported from upload ${primaryUpload.id} from module ${
                                    module.name
                                }, org unit ${primaryUpload.orgUnit} and period ${primaryUpload.period} ${
                                    hasBlockingErrors ? "with blocking errors" : "without blocking errors"
                                }`
                            );
                        } else {
                            consoleLogger.debug(
                                `Data NOT imported from upload ${primaryUpload.id} from module ${module.name}, org unit ${primaryUpload.orgUnit} and period ${primaryUpload.period} due to blocking errors`
                            );
                        }

                        return timer.time(
                            "finalise",
                            setFinalStatus(
                                repositories.glassUploadsRepository,
                                primaryUpload.id,
                                hasBlockingErrors,
                                hasImportedValues
                            )
                                .flatMap(() => {
                                    return removeAsyncUploadByIdFromDatastore(
                                        repositories.glassAsyncUploadsRepository,
                                        repositories.glassUploadsRepository,
                                        asyncUpload.uploadId
                                    );
                                })
                                .flatMap(() =>
                                    removeCompletedProgress(
                                        repositories.asyncUploadProgressRepository,
                                        primaryUpload.id
                                    )
                                        // Only housekeeping: a leftover COMPLETED record is never acted on.
                                        .flatMapError(error => {
                                            consoleLogger.error(
                                                `Could not remove progress of upload ${primaryUpload.id}: ${error}`
                                            );
                                            return Future.success<void, string>(undefined);
                                        })
                                )
                        );
                    });
                });
        });
}

function manageAsyncUploadSecondaryFile(
    repositories: {
        metadataRepository: MetadataRepository;
        sampleDataRepository: SampleDataRepository;
        dataValuesRepository: DataValuesRepository;
        glassUploadsRepository: GlassUploadsRepository;
        glassAsyncUploadsRepository: GlassAsyncUploadsRepository;
        glassDocumentsRepository: GlassDocumentsRepository;
    },
    secondaryUpload: GlassUploads,
    asyncUpload: GlassAsyncUpload,
    module: GlassModule,
    timer: JobTimer
): FutureData<void> {
    timer.describe({ module: module.name, fileType: secondaryUpload.fileType, rows: secondaryUpload.rows });
    consoleLogger.debug(
        `Importing ${secondaryUpload.id} from module ${module.name}, org unit ${secondaryUpload.orgUnit} and period ${secondaryUpload.period}`
    );

    return timer
        .time(
            "status",
            setAsyncUploadStatus(repositories.glassAsyncUploadsRepository, asyncUpload.uploadId, "UPLOADING")
        )
        .flatMap(() => {
            return timer
                .time(
                    "download",
                    downloadFile(
                        repositories.glassDocumentsRepository,
                        secondaryUpload.fileId,
                        secondaryUpload.fileName
                    )
                )
                .flatMap(inputBlob => {
                    consoleLogger.debug(`Downloaded blob for secondary upload ${secondaryUpload.id}`);

                    return runAsyncSampleImport({
                        applyDryRun: module.name === "AMR - Individual",
                        // The SAMPLE import reads, checks and sends in one step: only the dry run (checks only)
                        // and the real run can be told apart.
                        importFile: dryRun =>
                            timer
                                .time(
                                    dryRun ? "validate" : "import",
                                    asyncSecondaryFileSubmission(repositories, {
                                        secondaryUploadId: secondaryUpload.id,
                                        inputBlob: inputBlob,
                                        glassModule: module,
                                        orgUnitId: secondaryUpload.orgUnit,
                                        countryCode: secondaryUpload.countryCode,
                                        period: secondaryUpload.period,
                                        batchId: secondaryUpload.batchId,
                                        dryRun,
                                    })
                                )
                                .map(summaries => {
                                    // A dry run that passed writes nothing: its counts are not the job's records.
                                    if (!dryRun || summaries.some(summary => summary.blockingErrors.length > 0)) {
                                        timer.recordSummaries(summaries);
                                    }
                                    return summaries;
                                }),
                        setStatus: status =>
                            timer.time(
                                "status",
                                setUploadStatus(repositories.glassUploadsRepository, secondaryUpload.id, status)
                            ),
                    }).flatMap(result => {
                        consoleLogger.debug(
                            `Secondary upload ${secondaryUpload.id} from module ${module.name}, org unit ${
                                secondaryUpload.orgUnit
                            } and period ${secondaryUpload.period}: ${
                                result === "NOT_IMPORTED" ? "NOT imported due to blocking errors" : result
                            }`
                        );
                        return timer.time(
                            "finalise",
                            removeAsyncUploadByIdFromDatastore(
                                repositories.glassAsyncUploadsRepository,
                                repositories.glassUploadsRepository,
                                asyncUpload.uploadId
                            )
                        );
                    });
                });
        });
}

// Async upload only for AMR - Individual and AMR - Fungal modules has the following steps:
// 0. Check if the upload is status "PENDING" importing and set status to "UPLOADING"
// 1. Download the file from the Datastore
// 2. Validate data and import chunked data to DHIS2
// 3. Save all import summaries to Datastore uploads and Event List File Ids if apply
// 4. Set status to "IMPORTED" if there are blocking errors or "VALIDATED" if there are not
// 5. Remove upload from Datastore async-uploads
// *If some error occurs while importing the data, increment the attempts and set errorAsyncUploading in upload if max attempts reached
function uploadDatasets(
    repositories: {
        risIndividualFungalRepository: RISIndividualFungalDataRepository;
        trackerRepository: TrackerRepository;
        asyncUploadProgressRepository: AsyncUploadProgressRepository;
        glassDocumentsRepository: GlassDocumentsRepository;
        glassUploadsRepository: GlassUploadsRepository;
        metadataRepository: MetadataRepository;
        sampleDataRepository: SampleDataRepository;
        dataValuesRepository: DataValuesRepository;
        glassAsyncUploadsRepository: GlassAsyncUploadsRepository;
        glassDataSubmissionRepository: GlassDataSubmissionsRepository;
    },
    maxAttemptsForAsyncUploads: number,
    uploadsToAsyncUpload: GlassAsyncUpload[],
    glassModules: GlassModule[],
    allCountries: Country[]
): FutureData<void> {
    return Future.sequentialUntilConsecutiveFailures(
        uploadsToAsyncUpload.map(asyncUpload => {
            try {
                return Future.fromPromise(new Promise(resolve => setTimeout(resolve, 500)))
                    .flatMap(() => {
                        return isPendingUpload(repositories.glassAsyncUploadsRepository, asyncUpload.uploadId).flatMap(
                            isPending => {
                                if (isPending) {
                                    consoleLogger.debug(
                                        `Processing upload ${asyncUpload.uploadId} of type ${asyncUpload.type} and upload id ${asyncUpload.uploadId}`
                                    );
                                    const timer = new JobTimer({ kind: "import", uploadId: asyncUpload.uploadId });
                                    // One timing line per upload, also when it fails: the failure is passed on to the
                                    // attempts handling below. A refused entry imported nothing and writes no line.
                                    return withJobTiming(
                                        timer,
                                        timer
                                            .time(
                                                "read upload record",
                                                Future.joinObj({
                                                    primaryUpload:
                                                        asyncUpload.type === "primary"
                                                            ? getUploadById(
                                                                  repositories.glassUploadsRepository,
                                                                  asyncUpload.uploadId
                                                              )
                                                            : Future.success(undefined),
                                                    secondaryUpload:
                                                        asyncUpload.type === "secondary"
                                                            ? getUploadById(
                                                                  repositories.glassUploadsRepository,
                                                                  asyncUpload.uploadId
                                                              )
                                                            : Future.success(undefined),
                                                })
                                            )
                                            .flatMap(
                                                ({
                                                    primaryUpload,
                                                    secondaryUpload,
                                                }): FutureData<void | typeof REFUSED_ENTRY> => {
                                                    // The queue entry says nothing about the upload: only a record that is
                                                    // waiting to be imported may be imported (see getQueuedUploadRefusal).
                                                    const upload = primaryUpload ?? secondaryUpload;
                                                    const uploadModule = glassModules.find(
                                                        module => module.id === upload?.module
                                                    );
                                                    const refusal =
                                                        upload &&
                                                        getQueuedUploadRefusal(upload, {
                                                            secondary: asyncUpload.type === "secondary",
                                                            secondaryFileType: uploadModule
                                                                ? moduleProperties.get(uploadModule.name)
                                                                      ?.secondaryFileType
                                                                : undefined,
                                                        });
                                                    if (upload && refusal) {
                                                        failRun(
                                                            `ERROR - Queue entry for upload ${upload.id} refused: ${refusal}. The entry was removed from the queue and the upload was not touched.`
                                                        );
                                                        return removeAsyncUploadByIdFromDatastore(
                                                            repositories.glassAsyncUploadsRepository,
                                                            repositories.glassUploadsRepository,
                                                            asyncUpload.uploadId
                                                        ).map(() => REFUSED_ENTRY);
                                                    }
                                                    const importUpload = (): FutureData<void> => {
                                                        if (primaryUpload) {
                                                            consoleLogger.debug(
                                                                `Found primary upload ${primaryUpload.id}`
                                                            );
                                                            const currentModule = glassModules.find(
                                                                module => module.id === primaryUpload.module
                                                            );

                                                            if (currentModule) {
                                                                return manageAsyncUploadPrimaryFile(
                                                                    repositories,
                                                                    primaryUpload,
                                                                    asyncUpload,
                                                                    currentModule,
                                                                    allCountries,
                                                                    timer
                                                                );
                                                            } else {
                                                                consoleLogger.error(
                                                                    `Module ${primaryUpload.module} not found`
                                                                );
                                                                return Future.error(
                                                                    `Module ${primaryUpload.module} not found`
                                                                );
                                                            }
                                                        } else if (secondaryUpload) {
                                                            consoleLogger.debug(
                                                                `Found secondary upload ${secondaryUpload.id}`
                                                            );
                                                            const currentModule = glassModules.find(
                                                                module => module.id === secondaryUpload.module
                                                            );

                                                            if (currentModule) {
                                                                return manageAsyncUploadSecondaryFile(
                                                                    repositories,
                                                                    secondaryUpload,
                                                                    asyncUpload,
                                                                    currentModule,
                                                                    timer
                                                                );
                                                            } else {
                                                                consoleLogger.error(
                                                                    `Module ${secondaryUpload.module} not found`
                                                                );
                                                                return Future.error(
                                                                    `Module ${secondaryUpload.module} not found`
                                                                );
                                                            }
                                                        } else {
                                                            consoleLogger.error(
                                                                `Upload ${asyncUpload.uploadId} not found`
                                                            );
                                                            return Future.error(
                                                                `Upload ${asyncUpload.uploadId} not found`
                                                            );
                                                        }
                                                    };
                                                    if (!upload) return importUpload();
                                                    // The submission may have been locked since the file was queued.
                                                    const secondary = asyncUpload.type === "secondary";
                                                    return readEditModeForQueuedWork(
                                                        repositories.glassDataSubmissionRepository,
                                                        upload
                                                    ).flatMap((check): FutureData<void | typeof REFUSED_ENTRY> => {
                                                        const decision = decideQueuedImport(
                                                            upload,
                                                            { secondary },
                                                            check
                                                        );
                                                        if (decision.kind === "retry")
                                                            return Future.error(
                                                                `Upload ${upload.id} was not imported: ${decision.reason}`
                                                            );
                                                        if (decision.kind === "refuse") {
                                                            failRun(
                                                                `ERROR - Upload ${upload.id} was NOT imported: ${decision.reason}. It was marked as failed and removed from the queue; no data was written.`
                                                            );
                                                            return deleteAsyncUploadsAndSetAsyncUploadErrorStatusToUploads(
                                                                repositories,
                                                                [upload.id],
                                                                secondary ? [upload.id] : []
                                                            ).map(() => REFUSED_ENTRY);
                                                        }
                                                        if (decision.warning) failRun(`ERROR - ${decision.warning}`);
                                                        return importUpload();
                                                    });
                                                }
                                            ),
                                        (outcome, jobTimer) =>
                                            outcome === REFUSED_ENTRY ? undefined : jobTimer.recordedResult
                                    );
                                } else {
                                    consoleLogger.debug(
                                        `Upload ${asyncUpload.uploadId} does not have status PENDING to be uploaded. Skipped.`
                                    );
                                    return Future.success(undefined);
                                }
                            }
                        );
                    })
                    .flatMapError(error => {
                        consoleLogger.error(
                            `ERROR - An error occured while importing: ${error}. Incrementing attempts and setting errorAsyncUploading in upload.`
                        );
                        return incrementAsyncUploadsOrDeleteIfMaxAttemptAndSetErrorStatus(
                            repositories,
                            asyncUpload,
                            maxAttemptsForAsyncUploads
                        ).flatMap(() => {
                            return Future.error(error);
                        });
                    });
            } catch (e) {
                consoleLogger.error(
                    `ERROR - An error occured while importing: ${e}. Incrementing attempts and setting errorAsyncUploading in upload.`
                );
                return incrementAsyncUploadsOrDeleteIfMaxAttemptAndSetErrorStatus(
                    repositories,
                    asyncUpload,
                    maxAttemptsForAsyncUploads
                ).flatMap(() => {
                    return Future.error(String(e));
                });
            }
        }),
        MAX_UPLOAD_FAILURES_IN_A_ROW
    ).flatMap(({ errors, notRun }) =>
        errors.length === 0
            ? Future.success<void, string>(undefined)
            : Future.error<string, void>(
                  `${errors.length} of ${uploadsToAsyncUpload.length} uploads failed${
                      notRun > 0
                          ? `, and ${notRun} were not tried because ${MAX_UPLOAD_FAILURES_IN_A_ROW} failed in a row (DHIS2 may be down)`
                          : ""
                  }: ${errors.join("; ")}`
              )
    );
}

main();
