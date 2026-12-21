import React, { useCallback, useMemo, useState } from "react";
import {
    Backdrop,
    TableBody,
    TableCell,
    TableRow,
    Button,
    DialogContent,
    TextField,
    Typography,
} from "@material-ui/core";
import styled from "styled-components";
import i18n from "@eyeseetea/d2-ui-components/locales";
import dayjs from "dayjs";
import _ from "lodash";
import { UploadsDataItem } from "../../entities/uploads";
import { DeleteOutline } from "@material-ui/icons";
import { CheckCircleOutline } from "@material-ui/icons";
import { useAppContext } from "../../contexts/app-context";
import { ConfirmationDialog, useSnackbar } from "@eyeseetea/d2-ui-components";
import { CircularProgress } from "material-ui";
import ChevronRightIcon from "@material-ui/icons/ChevronRight";
import { useCurrentOrgUnitContext } from "../../contexts/current-orgUnit-context";
import { Future } from "../../../domain/entities/Future";
import { useStatusDataSubmission } from "../../hooks/useStatusDataSubmission";
import { useCurrentModuleContext } from "../../contexts/current-module-context";
import { useGlassCaptureAccess } from "../../hooks/useGlassCaptureAccess";
import { StyledLoaderContainer } from "../upload/ConsistencyChecks";
import { useCurrentPeriodContext } from "../../contexts/current-period-context";
import { moduleProperties } from "../../../domain/utils/ModuleProperties";
import { useImportSummaryErrorsDialog } from "../../hooks/useImportSummaryErrorsDialog";
import { ImportSummaryErrorsDialog } from "../import-summary-errors-dialog/ImportSummaryErrorsDialog";
import { glassColors } from "../../pages/app/themes/dhis2.theme";
import { useGlassUploadsAsyncDeletions } from "../../hooks/useGlassUploadsAsyncDeletions";
import { getPrimaryAndSecondaryFilesToDelete } from "../../utils/getPrimaryAndSecondaryFilesToDelete";
import { useGlassModule } from "../../hooks/useGlassModule";
import { useWarnBeforeLeaving } from "../../hooks/useWarnBeforeLeaving";
import { Id } from "../../../domain/entities/Ref";
import { useQuestionnaires } from "./Questionnaires";
import {
    DataSubmissionStatusTypes,
    EDIT_MODE_STATUSES,
    isEditModeStatus,
} from "../../../domain/entities/GlassDataSubmission";
import { GlassUploads, secondaryUploadMayHoldValues } from "../../../domain/entities/GlassUploads";
import { GlassAsyncUpload } from "../../../domain/entities/GlassAsyncUploads";
import { isUploadDeletedFilesLeft, UploadDeleted } from "../../../domain/usecases/DeleteDocumentInfoByUploadIdUseCase";
import { GlassAsyncDeletionStatus } from "../../../domain/entities/GlassAsyncDeletions";
import { UploadStatusChip } from "../status-chip/UploadStatusChip";
import { toneOfDisplayState } from "../status-chip/uploadStatusTone";
import { getUploadDisplayState, getUploadStatusNotice, getUploadStatusText } from "./uploadStatusDisplay";
import { deleteAmrPairSampleFirst } from "../../../domain/usecases/data-entry/amr/deleteAmrPairSampleFirst";
import { sampleDeleteRefusalKind } from "../../../domain/usecases/data-entry/amr/preflightSampleDelete";
import { ImportSummary } from "../../../domain/entities/data-entry/ImportSummary";
import { getDeletedCountText, getDeleteRefusalText, getUploadNotRemovedText } from "./deletionFeedback";
import { getDeleteFailure } from "../../../domain/usecases/data-entry/utils/deleteFailure";

export interface UploadsTableBodyProps {
    rows?: UploadsDataItem[];
    allUploads?: GlassUploads[];
    refreshUploads: React.Dispatch<React.SetStateAction<{}>>;
    refreshAsyncUploads: React.Dispatch<React.SetStateAction<{}>>;
    asyncUploads: GlassAsyncUpload[];
    showComplete?: boolean;
    setIsDatasetMarkAsCompleted?: React.Dispatch<React.SetStateAction<boolean>>;
    setRefetchStatus?: React.Dispatch<React.SetStateAction<DataSubmissionStatusTypes | undefined>>;
}

// What a country user is told when a delete returned an ERROR. A SAMPLE delete that was refused on purpose (the stored
// values differ from the file, or could not be read) gets a fixed message and never the details, which stay in the logs.
// A refusal the user can act on (account not allowed, import may still be running) is shown as it is.
function deleteErrorMessage(sampleSummary: ImportSummary | undefined, primarySummary?: ImportSummary): string {
    const refusal = getDeleteRefusalText(primarySummary, sampleSummary);
    if (refusal) return refusal;
    switch (sampleDeleteRefusalKind(sampleSummary)) {
        case "changed-values":
            return i18n.t(
                "GLASS did not delete this upload because the data currently stored in GLASS differ from the uploaded file. Nothing was deleted. Please contact the GLASS team so the differences can be reviewed safely."
            );
        case "unreadable":
            return i18n.t(
                "GLASS did not delete this upload because it could not check the data currently stored in GLASS. Nothing was deleted. Please try again later; if this keeps happening, please contact the GLASS team."
            );
        default:
            // "N of M records could not be deleted. Delete the upload again to retry." is our own text and tells the user what to do.
            return (
                getDeleteFailure([primarySummary, sampleSummary])?.retryLead ??
                i18n.t("An Error occured deleting the data, exiting. Please try again or contact your administrator.")
            );
    }
}

export const UploadsTableBody: React.FC<UploadsTableBodyProps> = ({
    rows,
    allUploads,
    refreshUploads,
    refreshAsyncUploads,
    asyncUploads,
    showComplete,
    setIsDatasetMarkAsCompleted,
    setRefetchStatus,
}) => {
    const { compositionRoot, currentUser } = useAppContext();
    const changedBy = useMemo(() => ({ id: currentUser.id, username: currentUser.username }), [currentUser]);
    const snackbar = useSnackbar();

    const [loading, setLoading] = useState<boolean>(false);
    useWarnBeforeLeaving(loading);
    const [deleteOpen, setDeleteOpen] = React.useState(false);
    const [completeOpen, setCompleteOpen] = React.useState(false);
    const { importSummaryErrorsToShow, showImportSummaryErrors, closeImportSummaryErrors } =
        useImportSummaryErrorsDialog();
    const [rowToDelete, setRowToDelete] = useState<UploadsDataItem>();
    const [deleteReason, setDeleteReason] = useState("");
    const [rowToComplete, setRowToComplete] = useState<UploadsDataItem>();
    const [rowOpened, setRowOpened] = useState<UploadsDataItem>();

    const { currentPeriod } = useCurrentPeriodContext();

    const { currentModuleAccess } = useCurrentModuleContext();
    const { currentOrgUnitAccess } = useCurrentOrgUnitContext();
    const currentDataSubmissionStatus = useStatusDataSubmission(
        { id: currentModuleAccess.moduleId, name: currentModuleAccess.moduleName },
        currentOrgUnitAccess.orgUnitId,
        currentPeriod
    );
    const hasCurrentUserCaptureAccess = useGlassCaptureAccess();
    const { asyncDeletions: asyncDeletionsState, setToAsyncDeletions } = useGlassUploadsAsyncDeletions();
    const currentModule = useGlassModule();
    const [questionnaires] = useQuestionnaires();
    const showDeleteConfirmationDialog = (rowToDelete: UploadsDataItem) => {
        setRowToDelete(rowToDelete);
        setDeleteReason("");
        setDeleteOpen(true);
    };

    const showCompleteConfirmationDialog = (rowToComplete: UploadsDataItem) => {
        setRowToComplete(rowToComplete);
        setCompleteOpen(true);
    };

    const hideDeleteConfirmationDialog = () => {
        setDeleteOpen(false);
    };

    const hideCompleteConfirmationDialog = () => {
        setCompleteOpen(false);
    };

    const downloadFile = (fileId: string, fileName: string) => {
        compositionRoot.glassDocuments.download(fileId).run(
            file => {
                //download file automatically
                const downloadSimulateAnchor = document.createElement("a");
                downloadSimulateAnchor.href = URL.createObjectURL(file);
                downloadSimulateAnchor.download = fileName;
                // simulate link click
                document.body.appendChild(downloadSimulateAnchor);
                downloadSimulateAnchor.click();
            },
            error => snackbar.error(`${i18n.t("Error downloading file")}: ${error}`)
        );
    };

    const getPrimaryAndSecondaryUploadIdsByUploadDataItem = useCallback(
        (uploadDataItem: UploadsDataItem): Id[] => {
            const { primaryFileToDelete, secondaryFileToDelete } = getPrimaryAndSecondaryFilesToDelete(
                uploadDataItem,
                moduleProperties,
                currentModuleAccess.moduleName,
                rows
            );

            return _.compact([primaryFileToDelete?.id, secondaryFileToDelete?.id]);
        },
        [currentModuleAccess.moduleName, rows]
    );

    const isAlreadyMarkedToBeDeleted = useCallback(
        (uploadDataItem: UploadsDataItem): boolean => {
            if (asyncDeletionsState.kind !== "loaded") return false;

            const primaryAndSecondaryIdsToDelete = getPrimaryAndSecondaryUploadIdsByUploadDataItem(uploadDataItem);
            const asyncDeletionsIds = asyncDeletionsState.data.map(({ uploadId }) => uploadId);
            return primaryAndSecondaryIdsToDelete.some(id => asyncDeletionsIds.includes(id));
        },
        [asyncDeletionsState, getPrimaryAndSecondaryUploadIdsByUploadDataItem]
    );

    const hasErrorAsyncDeleting = useCallback(
        (uploadDataItem: UploadsDataItem): boolean => {
            if (asyncDeletionsState.kind !== "loaded") return false;

            const { primaryFileToDelete, secondaryFileToDelete } = getPrimaryAndSecondaryFilesToDelete(
                uploadDataItem,
                moduleProperties,
                currentModuleAccess.moduleName,
                rows
            );

            return (primaryFileToDelete?.errorAsyncDeleting || secondaryFileToDelete?.errorAsyncDeleting) ?? false;
        },
        [asyncDeletionsState.kind, currentModuleAccess.moduleName, rows]
    );

    /** Where the upload's deletion is in the queue: DELETING if any of its files is being deleted. */
    const getQueuedDeletionStatus = useCallback(
        (uploadDataItem: UploadsDataItem): GlassAsyncDeletionStatus | undefined => {
            if (asyncDeletionsState.kind !== "loaded") return undefined;

            const ids = getPrimaryAndSecondaryUploadIdsByUploadDataItem(uploadDataItem);
            const queued = asyncDeletionsState.data.filter(({ uploadId }) => ids.includes(uploadId));
            if (queued.some(({ status }) => status === "DELETING")) return "DELETING";
            return queued.length > 0 ? "PENDING" : undefined;
        },
        [asyncDeletionsState, getPrimaryAndSecondaryUploadIdsByUploadDataItem]
    );

    const isSetToBeUploadedAsync = useCallback(
        (uploadDataItem: UploadsDataItem): boolean => {
            return (
                asyncUploads.some(
                    asyncUpload => asyncUpload.uploadId === uploadDataItem.id && asyncUpload.status === "PENDING"
                ) ?? false
            );
        },
        [asyncUploads]
    );

    const isCurrentlyBeingUploadedAsync = useCallback(
        (uploadDataItem: UploadsDataItem): boolean => {
            return (
                asyncUploads.some(
                    asyncUpload => asyncUpload.uploadId === uploadDataItem.id && asyncUpload.status === "UPLOADING"
                ) ?? false
            );
        },
        [asyncUploads]
    );

    const getDisplayState = (uploadDataItem: UploadsDataItem) =>
        getUploadDisplayState(uploadDataItem, {
            moduleName: currentModuleAccess.moduleName,
            waitingToImport: isSetToBeUploadedAsync(uploadDataItem),
            importing: isCurrentlyBeingUploadedAsync(uploadDataItem),
            deletion: getQueuedDeletionStatus(uploadDataItem),
            deleteFailed: hasErrorAsyncDeleting(uploadDataItem),
        });

    const getStatusText = (uploadDataItem: UploadsDataItem) =>
        getUploadStatusText(getDisplayState(uploadDataItem), uploadDataItem.status);

    const isInUploadedAsync = useCallback(
        (uploadDataItem: UploadsDataItem): boolean => {
            return asyncUploads.some(asyncUpload => asyncUpload.uploadId === uploadDataItem.id) ?? false;
        },
        [asyncUploads]
    );

    /** The uploads whose deletion request manageDeleteDataset writes: both files of a pair, or the row itself. */
    const getDeletionRequestIds = useCallback(
        (uploadDataItem: UploadsDataItem): Id[] => {
            const ids = getPrimaryAndSecondaryUploadIdsByUploadDataItem(uploadDataItem);
            return ids.length > 0 ? ids : [uploadDataItem.id];
        },
        [getPrimaryAndSecondaryUploadIdsByUploadDataItem]
    );

    /**
     * A delete that was refused with nothing deleted must not leave "deletion requested by ... because ..." on the
     * upload record. Only a refusal that provably deleted nothing (no permission, or the SAMPLE check) is withdrawn;
     * after any other error the request stays, because records may be gone and a retry will write it again.
     */
    const withdrawRequestIfNothingDeleted = useCallback(
        (
            uploadDataItem: UploadsDataItem,
            primarySummary: ImportSummary | undefined,
            secondarySummary: ImportSummary | undefined
        ) => {
            const failure = getDeleteFailure([primarySummary, secondarySummary]);
            const refusedWithNothingDeleted =
                (failure?.noPermission && failure.nothingDeleted) ||
                sampleDeleteRefusalKind(secondarySummary) !== undefined;
            if (!refusedWithNothingDeleted) return;

            compositionRoot.glassUploads.withdrawDeletionRequest(getDeletionRequestIds(uploadDataItem)).run(
                () => {},
                error => {
                    console.error(error);
                    snackbar.warning(
                        i18n.t(
                            "The upload was not deleted, but its record still says a deletion was requested. Please tell the GLASS team."
                        )
                    );
                }
            );
        },
        [compositionRoot.glassUploads, getDeletionRequestIds, snackbar]
    );

    //Deleting a dataset completely has the following steps*:
    //1. Delete corresponsding datasetValue/event for each row in the file.
    //2. Delete corresponding document from DHIS
    //3. Delete corresponding 'upload' and 'document' from Datastore
    //* If it's a file from a GLASS module with property hasAsyncDeletion === true and the number of rows is greater than maxNumberOfRowsToSyncDeletion,
    // then it is only set to async deletion in Datastore key
    // The data is deleted, then removing the upload failed. When its record is already deleted it has left the list,
    // so its stored file and lists are handed to the deletion server, the only one that can still find them. The list
    // is refreshed either way, so it shows what is really left.
    const reportUploadNotRemoved = useCallback(
        (upload: { id: Id; fileName: string }, error: string) => {
            console.error(error);
            const filesLeft = isUploadDeletedFilesLeft(error);
            const finish = (queued: boolean) => {
                snackbar.error(getUploadNotRemovedText({ fileName: upload.fileName, error, filesLeft, queued }));
                refreshUploads({});
                refreshAsyncUploads({});
                setLoading(false);
            };
            if (!filesLeft) return finish(false);
            compositionRoot.glassUploads.setToAsyncDeletions(upload.id).run(
                () => finish(true),
                queueError => {
                    console.error(queueError);
                    finish(false);
                }
            );
        },
        [compositionRoot, refreshAsyncUploads, refreshUploads, snackbar]
    );

    const deleteDataset = useCallback(() => {
        if (!rowToDelete || asyncDeletionsState.kind !== "loaded" || currentModule.kind !== "loaded") return;

        // The file is deleted either way; a status reset that failed or was not checked must not pass for success.
        const warnIfStatusNotReset = (...results: UploadDeleted[]) => {
            const warnings = results.flatMap(({ statusWarning }) => (statusWarning ? [statusWarning] : []));
            if (warnings.length > 0) snackbar.warning(warnings.join(" "));
        };

        const isDryRunReq = !!moduleProperties.get(currentModuleAccess.moduleName)?.isDryRunReq;

        if (
            moduleProperties.get(currentModuleAccess.moduleName)?.hasAsyncDeletion &&
            currentModule.data.maxNumberOfRowsToSyncDeletion &&
            rowToDelete?.rows &&
            rowToDelete?.rows > (currentModule.data.maxNumberOfRowsToSyncDeletion || 0)
        ) {
            if (isAlreadyMarkedToBeDeleted(rowToDelete)) {
                setLoading(false);
                hideDeleteConfirmationDialog();
                return;
            }

            // The screen stays busy until the queue entry is saved and read back; a failure takes the request off again.
            setToAsyncDeletions(rowToDelete.id, {
                onQueued: () => {
                    refreshUploads({}); //Trigger re-render of parent
                    refreshAsyncUploads({});
                    setLoading(false);
                    hideDeleteConfirmationDialog();
                },
                onFailed: () => {
                    compositionRoot.glassUploads.withdrawDeletionRequest(getDeletionRequestIds(rowToDelete)).run(
                        () => {},
                        error => console.error(error)
                    );
                    setLoading(false);
                    hideDeleteConfirmationDialog();
                },
            });
        } else {
            const { primaryFileToDelete, secondaryFileToDelete } = getPrimaryAndSecondaryFilesToDelete(
                rowToDelete,
                moduleProperties,
                currentModuleAccess.moduleName,
                rows
            );
            if (primaryFileToDelete) {
                setLoading(true);
                Future.joinObj({
                    primaryArrayBuffer: primaryFileToDelete
                        ? compositionRoot.glassDocuments.downloadAsArrayBuffer(primaryFileToDelete.fileId)
                        : Future.success(undefined),
                    secondaryArrayBuffer: secondaryFileToDelete
                        ? compositionRoot.glassDocuments.downloadAsArrayBuffer(secondaryFileToDelete.fileId)
                        : Future.success(undefined),
                }).run(
                    ({ primaryArrayBuffer, secondaryArrayBuffer }) => {
                        if (primaryFileToDelete && primaryArrayBuffer) {
                            // The SAMPLE delete goes first: if it refuses, the RIS delete is never started.
                            deleteAmrPairSampleFirst(
                                () =>
                                    secondaryFileToDelete &&
                                    secondaryArrayBuffer &&
                                    secondaryUploadMayHoldValues(secondaryFileToDelete.status, isDryRunReq)
                                        ? compositionRoot.fileSubmission.deleteSecondaryFile(
                                              currentModule.data,
                                              secondaryFileToDelete,
                                              secondaryArrayBuffer,
                                              false
                                          )
                                        : Future.success(undefined),
                                () =>
                                    compositionRoot.fileSubmission.deletePrimaryFile(
                                        currentModule.data,
                                        primaryFileToDelete,
                                        primaryArrayBuffer,
                                        false
                                    )
                            ).run(
                                ({ deletePrimaryFileSummary, deleteSecondaryFileSummary }) => {
                                    if (
                                        deletePrimaryFileSummary?.status === "ERROR" ||
                                        deleteSecondaryFileSummary?.status === "ERROR"
                                    ) {
                                        snackbar.error(
                                            deleteErrorMessage(deleteSecondaryFileSummary, deletePrimaryFileSummary)
                                        );
                                        withdrawRequestIfNothingDeleted(
                                            rowToDelete,
                                            deletePrimaryFileSummary,
                                            deleteSecondaryFileSummary
                                        );
                                        setLoading(false);
                                        return;
                                    }

                                    if (
                                        deletePrimaryFileSummary &&
                                        primaryFileToDelete?.status === "COMPLETED" &&
                                        setIsDatasetMarkAsCompleted
                                    ) {
                                        setIsDatasetMarkAsCompleted(false);
                                    }

                                    // Shown once the upload itself is removed too, with the counts DHIS2 confirmed.
                                    const { primaryFileType, secondaryFileType } =
                                        moduleProperties.get(currentModuleAccess.moduleName) ?? {};
                                    const deletedMessage = !deletePrimaryFileSummary
                                        ? undefined
                                        : isInUploadedAsync(primaryFileToDelete)
                                        ? "Upload cancelled"
                                        : _.compact([
                                              getDeletedCountText(primaryFileType, deletePrimaryFileSummary),
                                              currentModuleAccess.moduleName === "AMC"
                                                  ? i18n.t(
                                                        "Its calculated substance consumption data, if any, was deleted too."
                                                    )
                                                  : undefined,
                                              secondaryFileToDelete && deleteSecondaryFileSummary
                                                  ? getDeletedCountText(secondaryFileType, deleteSecondaryFileSummary)
                                                  : undefined,
                                          ]).join(" ");
                                    const deletedAll = (...deleted: UploadDeleted[]) => {
                                        refreshUploads({}); //Trigger re-render of parent
                                        refreshAsyncUploads({});
                                        setLoading(false);
                                        hideDeleteConfirmationDialog();
                                        if (deletedMessage) snackbar.info(deletedMessage);
                                        warnIfStatusNotReset(...deleted);
                                    };

                                    if (primaryFileToDelete) {
                                        compositionRoot.glassDocuments.deleteByUploadId(primaryFileToDelete.id).run(
                                            primaryDeleted => {
                                                if (secondaryFileToDelete) {
                                                    compositionRoot.glassDocuments
                                                        .deleteByUploadId(secondaryFileToDelete.id)
                                                        .run(
                                                            secondaryDeleted =>
                                                                deletedAll(primaryDeleted, secondaryDeleted),
                                                            error =>
                                                                reportUploadNotRemoved(secondaryFileToDelete, error)
                                                        );
                                                } else {
                                                    deletedAll(primaryDeleted);
                                                }
                                            },
                                            error => reportUploadNotRemoved(primaryFileToDelete, error)
                                        );
                                    }
                                },
                                error => {
                                    snackbar.error(`Error deleting file, error : ${error} `);
                                    console.error(error);
                                    setLoading(false);
                                }
                            );
                        }
                    },
                    error => {
                        console.debug(
                            `Unable to find file/s : ${primaryFileToDelete?.fileName} , ${secondaryFileToDelete?.fileName} , error: ${error}`
                        );
                        snackbar.error(
                            `Unable to find file/s : ${primaryFileToDelete?.fileName} , ${secondaryFileToDelete?.fileName} , error: ${error}`
                        );
                        setLoading(false);
                    }
                );
            } else if (secondaryFileToDelete) {
                setLoading(true);
                compositionRoot.glassDocuments.downloadAsArrayBuffer(secondaryFileToDelete.fileId).run(
                    secondaryArrayBuffer => {
                        if (
                            secondaryFileToDelete &&
                            secondaryArrayBuffer &&
                            secondaryUploadMayHoldValues(secondaryFileToDelete.status, isDryRunReq)
                        ) {
                            compositionRoot.fileSubmission
                                .deleteSecondaryFile(
                                    currentModule.data,
                                    secondaryFileToDelete,
                                    secondaryArrayBuffer,
                                    false
                                )
                                .run(
                                    deleteSecondaryFileSummary => {
                                        if (deleteSecondaryFileSummary?.status === "ERROR") {
                                            snackbar.error(deleteErrorMessage(deleteSecondaryFileSummary));
                                            withdrawRequestIfNothingDeleted(
                                                rowToDelete,
                                                undefined,
                                                deleteSecondaryFileSummary
                                            );
                                            setLoading(false);
                                            return;
                                        }
                                        if (secondaryFileToDelete && deleteSecondaryFileSummary) {
                                            if (
                                                secondaryFileToDelete?.status === "COMPLETED" &&
                                                setIsDatasetMarkAsCompleted
                                            ) {
                                                setIsDatasetMarkAsCompleted && setIsDatasetMarkAsCompleted(false);
                                            }

                                            const message = getDeletedCountText(
                                                moduleProperties.get(currentModuleAccess.moduleName)?.secondaryFileType,
                                                deleteSecondaryFileSummary
                                            );
                                            compositionRoot.glassDocuments
                                                .deleteByUploadId(secondaryFileToDelete.id)
                                                .run(
                                                    deleted => {
                                                        refreshUploads({}); //Trigger re-render of parent
                                                        refreshAsyncUploads({});
                                                        setLoading(false);
                                                        hideDeleteConfirmationDialog();
                                                        snackbar.info(message);
                                                        warnIfStatusNotReset(deleted);
                                                    },
                                                    error => reportUploadNotRemoved(secondaryFileToDelete, error)
                                                );
                                        }
                                    },
                                    error => {
                                        snackbar.error(`Error deleting file, error : ${error} `);
                                        console.error(error);
                                        setLoading(false);
                                    }
                                );
                        } else {
                            if (secondaryFileToDelete)
                                compositionRoot.glassDocuments.deleteByUploadId(secondaryFileToDelete.id).run(
                                    deleted => {
                                        refreshUploads({}); //Trigger re-render of parent
                                        refreshAsyncUploads({});
                                        setLoading(false);
                                        hideDeleteConfirmationDialog();
                                        snackbar.info("Upload deleted successfully");
                                        warnIfStatusNotReset(deleted);
                                    },
                                    error => reportUploadNotRemoved(secondaryFileToDelete, error)
                                );
                            else {
                                setLoading(false);
                                snackbar.error("Error deleting file, file not found");
                            }
                        }
                    },
                    error => {
                        snackbar.error(`Unable to download : ${secondaryFileToDelete?.fileName}, error: ${error} `);
                        console.debug(
                            `Unable to download secondary fileid : ${secondaryFileToDelete?.fileId}, error: ${error} `
                        );
                        setLoading(false);
                    }
                );
            } else {
                //Primary file doesnt exist, only secondary file exists. This should never happen as Primary file is mandatory.
                snackbar.error(
                    `Mandatory ${
                        moduleProperties.get(currentModuleAccess.moduleName)?.primaryFileType
                    } file does not exist.`
                );
            }
        }
    }, [
        asyncDeletionsState,
        compositionRoot,
        currentModule,
        currentModuleAccess.moduleName,
        getDeletionRequestIds,
        isAlreadyMarkedToBeDeleted,
        refreshUploads,
        refreshAsyncUploads,
        reportUploadNotRemoved,
        rowToDelete,
        withdrawRequestIfNothingDeleted,
        rows,
        setIsDatasetMarkAsCompleted,
        setToAsyncDeletions,
        snackbar,
        isInUploadedAsync,
    ]);

    const manageDeleteDataset = useCallback(() => {
        hideDeleteConfirmationDialog();
        if (
            !rowToDelete ||
            asyncDeletionsState.kind !== "loaded" ||
            currentModule.kind !== "loaded" ||
            isCurrentlyBeingUploadedAsync(rowToDelete)
        )
            return;

        // Asked twice (two tabs, a slow screen): nothing is written, the first request stands.
        if (isAlreadyMarkedToBeDeleted(rowToDelete)) {
            snackbar.info(i18n.t("This upload is already waiting to be deleted. Nothing was changed."));
            return;
        }

        const isRowInAsyncUploads = isSetToBeUploadedAsync(rowToDelete);
        const uploadIds = getDeletionRequestIds(rowToDelete);

        // Busy from the first write: a second click must not start a second delete (review D3).
        setLoading(true);
        // Who asks for the deletion and why is written on the upload events before anything is deleted.
        compositionRoot.glassUploads
            .requestDeletion({
                uploadIds,
                requestedBy: currentUser.username,
                reason: deleteReason,
            })
            .run(
                () => {
                    if (isRowInAsyncUploads) {
                        compositionRoot.glassUploads.removeAsyncUploadById(rowToDelete.id).run(
                            () => {
                                deleteDataset();
                            },
                            error => {
                                setLoading(false);
                                snackbar.error(i18n.t("Error occurred when removing async uploads"));
                                console.debug("Error occurred when removing async uploads: " + error);
                            }
                        );
                    } else {
                        deleteDataset();
                    }
                },
                error => {
                    setLoading(false);
                    snackbar.error(
                        `${i18n.t("Error occurred when recording the deletion request, nothing was deleted")}: ${error}`
                    );
                    console.debug("Error occurred when recording the deletion request: " + error);
                }
            );
    }, [
        currentUser.username,
        deleteReason,
        getDeletionRequestIds,
        isAlreadyMarkedToBeDeleted,
        asyncDeletionsState.kind,
        compositionRoot.glassUploads,
        currentModule.kind,
        deleteDataset,
        isCurrentlyBeingUploadedAsync,
        isSetToBeUploadedAsync,
        rowToDelete,
        snackbar,
    ]);

    const uploadsMarkedToBeAsyncUpload = useMemo(() => {
        return allUploads?.filter(upload => isSetToBeUploadedAsync(upload));
    }, [allUploads, isSetToBeUploadedAsync]);

    const setDataSubmissionAsCompleted = useCallback(
        (row: UploadsDataItem) => {
            return compositionRoot.glassDataSubmission
                .setStatus(row.dataSubmission, { from: EDIT_MODE_STATUSES, to: "COMPLETE" }, changedBy)
                .run(
                    () => {
                        setIsDatasetMarkAsCompleted && setIsDatasetMarkAsCompleted(true);
                        setLoading(false);
                        refreshUploads({}); //Trigger re-render of parent
                        refreshAsyncUploads({});
                        setRefetchStatus && setRefetchStatus("COMPLETE");
                    },
                    error => {
                        snackbar.error(i18n.t("Error occurred when setting data submission status to COMPLETED"));
                        console.debug("Error occurred when setting data submission status to COMPLETED: " + error);
                        setLoading(false);
                        setIsDatasetMarkAsCompleted && setIsDatasetMarkAsCompleted(false);
                    }
                );
        },
        [
            changedBy,
            compositionRoot.glassDataSubmission,
            refreshUploads,
            refreshAsyncUploads,
            setIsDatasetMarkAsCompleted,
            setRefetchStatus,
            snackbar,
        ]
    );

    const setCompleteStatus = useCallback(() => {
        if (rowToComplete?.id) {
            setLoading(true);
            return compositionRoot.glassUploads.complete(rowToComplete.id).run(
                () => {
                    const idsMarkedToBeAsyncUpload = uploadsMarkedToBeAsyncUpload?.map(upload => upload.id) || [];
                    if (
                        moduleProperties.get(currentModuleAccess.moduleName)?.isSingleFileTypePerSubmission &&
                        idsMarkedToBeAsyncUpload?.length > 0
                    ) {
                        return compositionRoot.glassUploads.removeAsyncUploads(idsMarkedToBeAsyncUpload).run(
                            () => {
                                if (
                                    moduleProperties.get(currentModuleAccess.moduleName)?.completeStatusChange ===
                                        "DATASET" ||
                                    (moduleProperties.get(currentModuleAccess.moduleName)?.completeStatusChange ===
                                        "QUESTIONNAIRE_AND_DATASET" &&
                                        questionnaires?.every(q => q.isMandatory && q.isCompleted))
                                ) {
                                    setDataSubmissionAsCompleted(rowToComplete);
                                } else {
                                    refreshUploads({}); //Trigger re-render of parent
                                    refreshAsyncUploads({});
                                    setLoading(false);
                                    setIsDatasetMarkAsCompleted && setIsDatasetMarkAsCompleted(false);
                                }
                            },
                            error => {
                                snackbar.error(error);
                                setLoading(false);
                                setIsDatasetMarkAsCompleted && setIsDatasetMarkAsCompleted(false);
                                refreshUploads({}); //Trigger re-render of parent
                                refreshAsyncUploads({});
                            }
                        );
                    } else {
                        if (
                            moduleProperties.get(currentModuleAccess.moduleName)?.completeStatusChange === "DATASET" ||
                            (moduleProperties.get(currentModuleAccess.moduleName)?.completeStatusChange ===
                                "QUESTIONNAIRE_AND_DATASET" &&
                                questionnaires?.every(q => q.isMandatory && q.isCompleted))
                        ) {
                            setDataSubmissionAsCompleted(rowToComplete);
                        } else {
                            refreshUploads({}); //Trigger re-render of parent
                            refreshAsyncUploads({});
                            setLoading(false);
                            setIsDatasetMarkAsCompleted && setIsDatasetMarkAsCompleted(false);
                        }
                    }
                },
                errorMessage => {
                    snackbar.error(i18n.t(errorMessage));
                    setLoading(false);
                    setIsDatasetMarkAsCompleted && setIsDatasetMarkAsCompleted(false);
                }
            );
        }
    }, [
        compositionRoot.glassUploads,
        currentModuleAccess.moduleName,
        questionnaires,
        refreshUploads,
        refreshAsyncUploads,
        rowToComplete,
        uploadsMarkedToBeAsyncUpload,
        setDataSubmissionAsCompleted,
        setIsDatasetMarkAsCompleted,
        snackbar,
    ]);

    const completeDataset = () => {
        hideCompleteConfirmationDialog();
        setCompleteStatus();
    };

    const isDeletedDisabled = useCallback(
        (row: UploadsDataItem) => {
            return (
                currentDataSubmissionStatus.kind === "loaded" &&
                (!hasCurrentUserCaptureAccess ||
                    !isEditModeStatus(currentDataSubmissionStatus.data.status) ||
                    isAlreadyMarkedToBeDeleted(row) ||
                    hasErrorAsyncDeleting(row) ||
                    isCurrentlyBeingUploadedAsync(row))
            );
        },
        [
            currentDataSubmissionStatus,
            hasCurrentUserCaptureAccess,
            hasErrorAsyncDeleting,
            isAlreadyMarkedToBeDeleted,
            isCurrentlyBeingUploadedAsync,
        ]
    );

    return (
        <>
            {rows && currentModule.kind === "loaded" && (
                <StyledTableBody>
                    <TableRow>
                        <TableCell style={{ border: "none", padding: 0 }}>
                            <>
                                <Backdrop open={loading} style={{ color: "#fff", zIndex: 1 }}>
                                    <StyledLoaderContainer>
                                        <CircularProgress color="#fff" size={50} />
                                        <Typography variant="h6">
                                            {rowToDelete ? i18n.t("Deleting Files") : i18n.t("Loading")}
                                        </Typography>
                                        <Typography variant="h5">
                                            {i18n.t(
                                                "This might take several minutes, do not refresh the page or press back."
                                            )}
                                        </Typography>
                                    </StyledLoaderContainer>
                                </Backdrop>
                                <ConfirmationDialog
                                    isOpen={deleteOpen}
                                    title={
                                        moduleProperties.get(currentModuleAccess.moduleName)?.deleteConfirmation.title
                                    }
                                    onSave={manageDeleteDataset}
                                    disableSave={!deleteReason.trim()}
                                    onCancel={hideDeleteConfirmationDialog}
                                    saveText={i18n.t("Ok")}
                                    cancelText={i18n.t("Cancel")}
                                    fullWidth={true}
                                    disableEnforceFocus
                                >
                                    <DialogContent>
                                        <Typography>
                                            {
                                                moduleProperties.get(currentModuleAccess.moduleName)?.deleteConfirmation
                                                    .description
                                            }
                                        </Typography>
                                        <TextField
                                            label={i18n.t("Reason for deleting (required)")}
                                            value={deleteReason}
                                            onChange={event => setDeleteReason(event.target.value)}
                                            multiline
                                            fullWidth
                                            margin="normal"
                                        />
                                    </DialogContent>
                                </ConfirmationDialog>
                                <ImportSummaryErrorsDialog
                                    importSummaryErrorsToShow={importSummaryErrorsToShow}
                                    onClose={closeImportSummaryErrors}
                                    notice={rowOpened && getUploadStatusNotice(getDisplayState(rowOpened))}
                                />
                                <ConfirmationDialog
                                    isOpen={completeOpen}
                                    title={"Review and complete upload"}
                                    onSave={completeDataset}
                                    onCancel={hideCompleteConfirmationDialog}
                                    saveText={i18n.t("Complete")}
                                    cancelText={i18n.t("Cancel")}
                                    fullWidth={true}
                                    disableEnforceFocus
                                >
                                    <DialogContent>
                                        <Typography>
                                            {
                                                "Are you sure you want to complete this upload? Please review the validation reports before completing."
                                            }
                                        </Typography>
                                    </DialogContent>
                                </ConfirmationDialog>
                            </>
                        </TableCell>
                    </TableRow>
                    {rows.map((row: UploadsDataItem) => (
                        <TableRow
                            key={row.id}
                            onClick={() => {
                                setRowOpened(row);
                                showImportSummaryErrors(row);
                            }}
                        >
                            <TableCell>{row.uploadDate ? dayjs(row.uploadDate).format("DD-MM-YYYY") : ""}</TableCell>
                            <TableCell>{row.uploadedBy ?? i18n.t("Not recorded")}</TableCell>
                            <TableCell>{row.period}</TableCell>
                            <TableCell>{row?.rows}</TableCell>
                            <TableCell>{row.fileType}</TableCell>
                            {moduleProperties.get(currentModuleAccess.moduleName)?.isbatchReq && (
                                <TableCell style={{ opacity: 0.5 }}>{row.batchId}</TableCell>
                            )}
                            <TableCell>
                                <UploadStatusChip
                                    tone={toneOfDisplayState(getDisplayState(row))}
                                    title={getStatusText(row).description}
                                >
                                    {getStatusText(row).label}
                                </UploadStatusChip>
                            </TableCell>
                            <TableCell style={{ opacity: 0.5 }}>
                                {hasCurrentUserCaptureAccess ? (
                                    <Button
                                        onClick={event => {
                                            event.stopPropagation();
                                            downloadFile(row.fileId, row.fileName);
                                        }}
                                    >
                                        <StyledUnderLineType title={row.fileName}>{row.fileName}</StyledUnderLineType>
                                    </Button>
                                ) : (
                                    // Raw files are shared with the module's capture and admin groups only.
                                    <StyledFileName title={row.fileName}>{row.fileName}</StyledFileName>
                                )}
                            </TableCell>
                            <TableCell style={{ opacity: 0.5 }}>
                                {currentDataSubmissionStatus.kind === "loaded" &&
                                asyncDeletionsState.kind === "loaded" ? (
                                    <>
                                        <Button
                                            onClick={e => {
                                                e.stopPropagation();
                                                showDeleteConfirmationDialog(row);
                                            }}
                                            disabled={isDeletedDisabled(row)}
                                        >
                                            {isAlreadyMarkedToBeDeleted(row) ? (
                                                i18n.t("Marked to be deleted")
                                            ) : hasErrorAsyncDeleting(row) ? (
                                                i18n.t("There was an error deleting this file. Admin needs to check.")
                                            ) : (
                                                <DeleteOutline />
                                            )}
                                        </Button>
                                        {row.deletionRequest &&
                                            (isAlreadyMarkedToBeDeleted(row) || hasErrorAsyncDeleting(row)) && (
                                                <Typography variant="caption" display="block">
                                                    {i18n.t("Deletion requested by {{user}} on {{date}}", {
                                                        user: row.deletionRequest.requestedBy,
                                                        date: dayjs(row.deletionRequest.requestedAt).format(
                                                            "DD-MM-YYYY"
                                                        ),
                                                    })}
                                                </Typography>
                                            )}
                                    </>
                                ) : (
                                    <CircularProgress size={20} />
                                )}
                            </TableCell>
                            {showComplete && (
                                <TableCell style={{ opacity: 0.5 }}>
                                    {currentDataSubmissionStatus.kind === "loaded" ? (
                                        <Button
                                            onClick={e => {
                                                e.stopPropagation();
                                                showCompleteConfirmationDialog(row);
                                            }}
                                            disabled={
                                                !hasCurrentUserCaptureAccess ||
                                                !isEditModeStatus(currentDataSubmissionStatus.data.status) ||
                                                isAlreadyMarkedToBeDeleted(row) ||
                                                isCurrentlyBeingUploadedAsync(row) ||
                                                hasErrorAsyncDeleting(row)
                                            }
                                        >
                                            <CheckCircleOutline />
                                        </Button>
                                    ) : (
                                        <CircularProgress size={20} />
                                    )}
                                </TableCell>
                            )}
                            <StyledCTACell className="cta">
                                {row.hasImportSummary && <ChevronRightIcon />}
                            </StyledCTACell>
                        </TableRow>
                    ))}
                </StyledTableBody>
            )}
        </>
    );
};

const StyledTableBody = styled(TableBody)``;

const StyledCTACell = styled(TableCell)`
    text-align: center;
    svg {
        color: ${glassColors.grey};
    }
    &:hover {
        svg {
            color: ${glassColors.greyBlack};
        }
    }
`;

const StyledUnderLineType = styled(Typography)`
    max-width: 250px;
    text-overflow: ellipsis;
    overflow: hidden;
    &:hover {
        text-decoration: underline;
    }
`;

// The file name for a user who cannot download: same size and padding as the button, but no link look.
const StyledFileName = styled(Typography)`
    max-width: 250px;
    padding: 6px 8px;
    text-overflow: ellipsis;
    overflow: hidden;
`;
