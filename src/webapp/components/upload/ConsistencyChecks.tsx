import React, { useCallback, useState } from "react";
import { Backdrop, Button, CircularProgress, Typography } from "@material-ui/core";
import { BlockingErrors } from "./BlockingErrors";
import { OtherFileErrorsNotice } from "./OtherFileErrorsNotice";
import styled from "styled-components";
import { glassColors } from "../../pages/app/themes/dhis2.theme";
import { NonBlockingWarnings } from "./NonBlockingWarnings";
import ChevronRightIcon from "@material-ui/icons/ChevronRight";
import CloudDownload from "@material-ui/icons/CloudDownload";
import i18n from "@eyeseetea/d2-ui-components/locales";
import { useAppContext } from "../../contexts/app-context";
import { useCurrentModuleContext } from "../../contexts/current-module-context";
import { Future, FutureData } from "../../../domain/entities/Future";
import { ALREADY_CALCULATED_ERROR } from "../../../domain/entities/GlassUploads";
import { ImportSummary } from "../../../domain/entities/data-entry/ImportSummary";
import { useCurrentPeriodContext } from "../../contexts/current-period-context";
import { useCurrentOrgUnitContext } from "../../contexts/current-orgUnit-context";
import { SupportButtons } from "./SupportButtons";
import { moduleProperties } from "../../../domain/utils/ModuleProperties";
import { useSnackbar } from "@eyeseetea/d2-ui-components";
import { csvTextCell } from "../../utils/csv";
import { userSafeDetail, withUserReason } from "../../utils/userMessage";
import { useWarnBeforeLeaving } from "../../hooks/useWarnBeforeLeaving";
import {
    FailedImport,
    importWithImportedStatusFirst,
} from "../../../domain/usecases/data-entry/amr/importWithImportedStatusFirst";
import { uploadBatchMismatches } from "../../../domain/usecases/data-entry/amr/uploadBatchMismatches";
import { Id } from "../../../domain/entities/Ref";
import { Maybe } from "../../../utils/ts-utils";

interface ConsistencyChecksProps {
    changeStep: (step: number) => void;
    batchId: string;
    primaryFile: File | null;
    secondaryFile?: File | null;
    primaryFileImportSummary: ImportSummary | undefined;
    secondaryFileImportSummary: ImportSummary | undefined;
    setPrimaryFileImportSummary: React.Dispatch<React.SetStateAction<ImportSummary | undefined>>;
    setSecondaryFileImportSummary: React.Dispatch<React.SetStateAction<ImportSummary | undefined>>;
    /** An AMC calculation started from this step is still running: Continue would start a second one. */
    isRunningCalculation: boolean;
    setIsRunningCalculation: (value: boolean) => void;
    /** The uploads of this page's files: never read from browser storage, which every tab shares. */
    primaryUploadId: Maybe<Id>;
    secondaryUploadId?: Maybe<Id>;
}

export const ConsistencyChecks: React.FC<ConsistencyChecksProps> = ({
    changeStep,
    batchId,
    primaryFile,
    secondaryFile,
    primaryFileImportSummary,
    secondaryFileImportSummary,
    setPrimaryFileImportSummary,
    setSecondaryFileImportSummary,
    isRunningCalculation,
    setIsRunningCalculation,
    primaryUploadId: pagePrimaryUploadId,
    secondaryUploadId: pageSecondaryUploadId,
}) => {
    const { compositionRoot, allCountries } = useAppContext();
    const { currentModuleAccess } = useCurrentModuleContext();
    const { currentOrgUnitAccess } = useCurrentOrgUnitContext();
    const [fileType, setFileType] = useState<string>("primary");
    const [importLoading, setImportLoading] = useState<boolean>(false);
    const { currentPeriod } = useCurrentPeriodContext();
    const snackbar = useSnackbar();
    useWarnBeforeLeaving(importLoading);

    const changeType = (fileType: string) => {
        setFileType(fileType);
    };

    const moduleProps = moduleProperties.get(currentModuleAccess.moduleName);
    const hasFileTabs = !!moduleProps?.isSecondaryFileApplicable && !moduleProps?.isSingleFileTypePerSubmission;

    const showErrorListNotSaved = (error: string) =>
        snackbar.error(withUserReason(i18n.t("The list of errors found in the file could not be saved"), error));

    const downloadErrorsClick = useCallback(() => {
        const csvContent = [
            Object.keys(primaryFileImportSummary?.blockingErrors[0] ?? {}).join(","),
            ...(primaryFileImportSummary?.blockingErrors.map(
                ({ error, count, lines }) => `${csvTextCell(error)},${count},${csvTextCell(lines?.join(";"))}`
            ) ?? []),
        ].join("\n");

        const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8," });
        const downloadSimulateAnchor = document.createElement("a");
        downloadSimulateAnchor.href = URL.createObjectURL(blob);
        downloadSimulateAnchor.download = `${currentModuleAccess.moduleName}-${currentOrgUnitAccess.orgUnitCode}-${currentPeriod}-ERRORS.csv`;
        // simulate link click
        document.body.appendChild(downloadSimulateAnchor);
        downloadSimulateAnchor.click();
    }, [
        currentModuleAccess.moduleName,
        currentOrgUnitAccess.orgUnitCode,
        currentPeriod,
        primaryFileImportSummary?.blockingErrors,
    ]);

    const setUploadStatus = (
        primaryUploadId: string,
        secondaryUploadId: string | null,
        status: "VALIDATED" | "IMPORTED"
    ) => {
        compositionRoot.glassUploads
            .setStatus({
                id: primaryUploadId,
                status: status,
            })
            .run(
                () => {
                    if (secondaryUploadId)
                        compositionRoot.glassUploads
                            .setStatus({
                                id: secondaryUploadId,
                                status: status,
                            })
                            .run(
                                () => {
                                    changeStep(3);
                                    setImportLoading(false);
                                },
                                error => {
                                    snackbar.error(withUserReason(i18n.t("Failed to set upload status"), error));
                                    setImportLoading(false);
                                }
                            );
                    else {
                        changeStep(3);
                        setImportLoading(false);
                    }
                },
                error => {
                    snackbar.error(withUserReason(i18n.t("Failed to set upload status"), error));
                    setImportLoading(false);
                }
            );
    };

    const setUploadStatusAndSaveErrors = (
        primaryUploadId: string,
        secondaryUploadId: string | null,
        status: "VALIDATED" | "IMPORTED",
        importPrimaryFileSummary: ImportSummary | undefined,
        importSecondaryFileSummary: ImportSummary | undefined
    ) => {
        const params = secondaryUploadId
            ? {
                  primaryUploadId,
                  primaryImportSummaryErrors: {
                      nonBlockingErrors: importPrimaryFileSummary?.nonBlockingErrors || [],
                      blockingErrors: importPrimaryFileSummary?.blockingErrors || [],
                  },
                  secondaryUploadId,
                  secondaryImportSummaryErrors: {
                      nonBlockingErrors: importSecondaryFileSummary?.nonBlockingErrors || [],
                      blockingErrors: importSecondaryFileSummary?.blockingErrors || [],
                  },
              }
            : {
                  primaryUploadId,
                  primaryImportSummaryErrors: {
                      nonBlockingErrors: importPrimaryFileSummary?.nonBlockingErrors || [],
                      blockingErrors: importPrimaryFileSummary?.blockingErrors || [],
                  },
              };

        compositionRoot.glassUploads.saveImportSummaryErrorsOfFiles(params).run(
            () => {
                setUploadStatus(primaryUploadId, secondaryUploadId, status);
            },
            error => {
                showErrorListNotSaved(error);
                setUploadStatus(primaryUploadId, secondaryUploadId, status);
            }
        );
    };

    const deleteFileValues = (uploadId: string, file: File, fileRole: "primary" | "secondary"): FutureData<void> =>
        Future.joinObj({
            module: compositionRoot.glassModules.getByName(
                currentOrgUnitAccess.orgUnitId,
                currentModuleAccess.moduleName
            ),
            upload: compositionRoot.glassUploads.getById(uploadId),
            arrayBuffer: Future.fromPromise(file.arrayBuffer()),
        })
            .flatMap(({ module, upload, arrayBuffer }) =>
                fileRole === "primary"
                    ? compositionRoot.fileSubmission.deletePrimaryFile(module, upload, arrayBuffer, false)
                    : compositionRoot.fileSubmission.deleteSecondaryFile(module, upload, arrayBuffer, false)
            )
            .flatMap(summary =>
                summary.status === "ERROR"
                    ? Future.error(i18n.t("The data could not be deleted"))
                    : Future.success(undefined)
            );

    const runCalculations = useCallback(
        (primaryUploadId: string | null, secondaryUploadId: string | null) => {
            if (primaryUploadId) {
                setIsRunningCalculation(true);
                compositionRoot.calculations
                    .consumptionDataProductLevel(
                        currentPeriod,
                        currentOrgUnitAccess.orgUnitId,
                        currentModuleAccess.moduleName,
                        primaryUploadId
                    )
                    .run(
                        importSummary => {
                            if (importSummary.blockingErrors.length === 0) {
                                // If calculation is successful, set the upload status to VALIDATED
                                compositionRoot.glassUploads
                                    .setStatus({
                                        id: primaryUploadId,
                                        status: "VALIDATED",
                                    })
                                    .run(
                                        () => {},
                                        error =>
                                            snackbar.error(withUserReason(i18n.t("Failed to set upload status"), error))
                                    );
                            } else {
                                snackbar.error(i18n.t("Failed to calculate consumption data"));

                                // If calculation fails, set the upload status to IMPORTED
                                compositionRoot.glassUploads
                                    .setStatus({
                                        id: primaryUploadId,
                                        status: "IMPORTED",
                                    })
                                    .run(
                                        () => {},
                                        error =>
                                            snackbar.error(withUserReason(i18n.t("Failed to set upload status"), error))
                                    );
                            }
                            console.debug(importSummary);
                            setImportLoading(false);
                            setIsRunningCalculation(false);
                        },
                        error => {
                            snackbar.error(withUserReason(i18n.t("Failed to calculate consumption data"), error));
                            setImportLoading(false);
                            setIsRunningCalculation(false);
                            console.error(error);
                            // Refused because the data was already calculated: the upload stays as it is.
                            if (error === ALREADY_CALCULATED_ERROR) return;

                            // If calculation fails, set the upload status to IMPORTED
                            compositionRoot.glassUploads
                                .setStatus({
                                    id: primaryUploadId,
                                    status: "IMPORTED",
                                })
                                .run(
                                    () => {},
                                    error =>
                                        snackbar.error(withUserReason(i18n.t("Failed to set upload status"), error))
                                );
                        }
                    );
            } else if (secondaryUploadId) {
                setIsRunningCalculation(true);
                compositionRoot.calculations
                    .consumptionDataSubstanceLevel(
                        secondaryUploadId,
                        currentPeriod,
                        currentOrgUnitAccess.orgUnitId,
                        currentModuleAccess.moduleName
                    )
                    .run(
                        importSummary => {
                            if (importSummary.blockingErrors.length === 0) {
                                // If calculation is successful, set the upload status to VALIDATED
                                compositionRoot.glassUploads
                                    .setStatus({
                                        id: secondaryUploadId,
                                        status: "VALIDATED",
                                    })
                                    .run(
                                        () => {},
                                        error =>
                                            snackbar.error(withUserReason(i18n.t("Failed to set upload status"), error))
                                    );
                            } else {
                                snackbar.error(i18n.t("Failed to calculate consumption data"));

                                // If calculation fails, set the upload status to IMPORTED
                                compositionRoot.glassUploads
                                    .setStatus({
                                        id: secondaryUploadId,
                                        status: "IMPORTED",
                                    })
                                    .run(
                                        () => {},
                                        error =>
                                            snackbar.error(withUserReason(i18n.t("Failed to set upload status"), error))
                                    );
                            }
                            console.debug(importSummary);
                            setImportLoading(false);
                            setIsRunningCalculation(false);
                        },
                        error => {
                            snackbar.error(withUserReason(i18n.t("Failed to calculate consumption data"), error));
                            setImportLoading(false);
                            setIsRunningCalculation(false);
                            console.error(error);
                            // Refused because the data was already calculated: the upload stays as it is.
                            if (error === ALREADY_CALCULATED_ERROR) return;

                            // If calculation fails, set the upload status to IMPORTED
                            compositionRoot.glassUploads
                                .setStatus({
                                    id: secondaryUploadId,
                                    status: "IMPORTED",
                                })
                                .run(
                                    () => {},
                                    error =>
                                        snackbar.error(withUserReason(i18n.t("Failed to set upload status"), error))
                                );
                        }
                    );
            }
        },
        [
            compositionRoot,
            currentModuleAccess.moduleName,
            currentOrgUnitAccess.orgUnitId,
            currentPeriod,
            setIsRunningCalculation,
            snackbar,
        ]
    );

    const showFailedImport = ({ error, dataMayRemain }: FailedImport) => {
        const message = dataMayRemain
            ? i18n.t(
                  "The import stopped and some data may have been saved. Delete this upload in the list of uploads, then upload the files again."
              )
            : i18n.t("The import could not start, so nothing was saved. Please upload the files again.");
        // Raw HTTP or JavaScript text is kept for the console, not shown
        const reason = userSafeDetail(error);

        setPrimaryFileImportSummary({
            status: "ERROR",
            importCount: { ignored: 0, imported: 0, deleted: 0, updated: 0, total: 0 },
            nonBlockingErrors: [],
            blockingErrors: [{ error: reason ? `${message} (${reason})` : message, count: 1 }],
        });

        setImportLoading(false);
    };

    const logCleanupFailure = (error: string) => {
        console.error(`Clean-up after the failed import did not finish: ${error}`);
        return error;
    };

    const continueClick = () => {
        if (primaryFile && moduleProperties.get(currentModuleAccess.moduleName)?.isDryRunReq) {
            const primaryUploadId = pagePrimaryUploadId ?? null;
            const secondaryUploadId = secondaryFile ? pageSecondaryUploadId ?? null : null;
            if (!primaryUploadId || (secondaryFile && !secondaryUploadId)) {
                console.error("Real import not started: the page has no upload id for one of its files");
                snackbar.error(
                    i18n.t(
                        "The upload could not be started. Please reload the page and upload the files again. If an upload of these files was already saved, delete it from the list of uploads first."
                    )
                );
                return;
            }

            setImportLoading(true);
            const uploadIds = secondaryUploadId ? [primaryUploadId, secondaryUploadId] : [primaryUploadId];

            const startImport = () =>
                importWithImportedStatusFirst({
                    uploadIds,
                    setStatus: (id, status) => compositionRoot.glassUploads.setStatus({ id, status }),
                    runImport: () =>
                        Future.joinObj({
                            importPrimaryFileSummary: compositionRoot.fileSubmission.primaryFile(
                                currentModuleAccess.moduleName,
                                primaryFile,
                                batchId,
                                currentPeriod,
                                "CREATE_AND_UPDATE",
                                currentOrgUnitAccess.orgUnitId,
                                currentOrgUnitAccess.orgUnitName,
                                currentOrgUnitAccess.orgUnitCode,
                                false,
                                "",
                                primaryUploadId,
                                allCountries
                            ),
                            importSecondaryFileSummary: secondaryFile
                                ? compositionRoot.fileSubmission.secondaryFile(
                                      secondaryFile,
                                      batchId,
                                      currentModuleAccess.moduleName,
                                      currentPeriod,
                                      "CREATE_AND_UPDATE",
                                      currentOrgUnitAccess.orgUnitId,
                                      currentOrgUnitAccess.orgUnitName,
                                      currentOrgUnitAccess.orgUnitCode,
                                      false,
                                      "",
                                      secondaryUploadId ?? undefined
                                  )
                                : Future.success(undefined),
                        }),
                    removeImportedValues: () =>
                        Future.sequential([
                            deleteFileValues(primaryUploadId, primaryFile, "primary"),
                            ...(secondaryUploadId && secondaryFile
                                ? [deleteFileValues(secondaryUploadId, secondaryFile, "secondary")]
                                : []),
                        ])
                            .toVoid()
                            .mapError(logCleanupFailure),
                }).run(({ importPrimaryFileSummary, importSecondaryFileSummary }) => {
                    setPrimaryFileImportSummary(importPrimaryFileSummary);

                    if (importSecondaryFileSummary) {
                        setSecondaryFileImportSummary(importSecondaryFileSummary);
                    }
                    // RIS and SAMPLE are one batch: an error in either file keeps both uploads IMPORTED.
                    const hasBlockingErrors = [importPrimaryFileSummary, importSecondaryFileSummary].some(
                        summary => (summary?.blockingErrors.length ?? 0) > 0
                    );
                    setUploadStatusAndSaveErrors(
                        primaryUploadId,
                        secondaryUploadId,
                        hasBlockingErrors ? "IMPORTED" : "VALIDATED",
                        importPrimaryFileSummary,
                        importSecondaryFileSummary
                    );
                }, showFailedImport);

            // Checked before anything is written: a refusal inside the import would run its clean-up.
            const refuse = (reason: string) => {
                setPrimaryFileImportSummary({
                    status: "ERROR",
                    importCount: { ignored: 0, imported: 0, deleted: 0, updated: 0, total: 0 },
                    nonBlockingErrors: [],
                    blockingErrors: [
                        {
                            error: `${i18n.t(
                                "The dataset of this upload could not be confirmed, so nothing was imported. Delete this upload in the list of uploads, then upload the files again."
                            )} (${reason})`,
                            count: 1,
                        },
                    ],
                });
                setImportLoading(false);
            };
            if (!moduleProps?.isbatchReq) startImport();
            else
                Future.sequential(uploadIds.map(id => compositionRoot.glassUploads.getById(id))).run(uploads => {
                    const mismatches = uploadBatchMismatches(uploads, batchId);
                    if (mismatches.length > 0) refuse(mismatches.join("; "));
                    else startImport();
                }, refuse);
        } else if (secondaryFile && moduleProperties.get(currentModuleAccess.moduleName)?.isExternalSecondaryFile) {
            // AMR - Individual: a SAMPLE file alone, stored in the AMR aggregate SAMPLE data set like an AMR one.
            const secondaryUploadId = pageSecondaryUploadId;
            if (!secondaryUploadId) {
                console.error("Real import not started: the page has no upload id for the SAMPLE file");
                snackbar.error(
                    i18n.t(
                        "The upload could not be started. Please reload the page and upload the files again. If an upload of these files was already saved, delete it from the list of uploads first."
                    )
                );
                return;
            }

            setImportLoading(true);

            importWithImportedStatusFirst({
                uploadIds: [secondaryUploadId],
                setStatus: (id, status) => compositionRoot.glassUploads.setStatus({ id, status }),
                runImport: () =>
                    compositionRoot.fileSubmission.secondaryFile(
                        secondaryFile,
                        batchId,
                        currentModuleAccess.moduleName,
                        currentPeriod,
                        "CREATE_AND_UPDATE",
                        currentOrgUnitAccess.orgUnitId,
                        currentOrgUnitAccess.orgUnitName,
                        currentOrgUnitAccess.orgUnitCode,
                        false,
                        "",
                        secondaryUploadId
                    ),
                removeImportedValues: () =>
                    deleteFileValues(secondaryUploadId, secondaryFile, "secondary").mapError(logCleanupFailure),
            }).run(importSecondaryFileSummary => {
                // The only file of this upload: the screen reads its errors from the first summary (there are no tabs).
                setPrimaryFileImportSummary(importSecondaryFileSummary);

                const hasBlockingErrors = importSecondaryFileSummary.blockingErrors.length > 0;
                const setFinalStatus = () =>
                    compositionRoot.glassUploads
                        .setStatus({ id: secondaryUploadId, status: hasBlockingErrors ? "IMPORTED" : "VALIDATED" })
                        .run(
                            () => {
                                if (!hasBlockingErrors) changeStep(3);
                                setImportLoading(false);
                            },
                            error => {
                                snackbar.error(withUserReason(i18n.t("Failed to set upload status"), error));
                                setImportLoading(false);
                            }
                        );

                // One after the other: both rewrite the whole upload event, so together one of them would be lost.
                compositionRoot.glassUploads
                    .saveImportSummaryErrorsOfFiles({
                        primaryUploadId: secondaryUploadId,
                        primaryImportSummaryErrors: {
                            nonBlockingErrors: importSecondaryFileSummary.nonBlockingErrors,
                            blockingErrors: importSecondaryFileSummary.blockingErrors,
                        },
                    })
                    .run(setFinalStatus, error => {
                        showErrorListNotSaved(error);
                        setFinalStatus();
                    });
            }, showFailedImport);
        } else {
            const primaryUploadId = primaryFile ? pagePrimaryUploadId ?? null : null;
            const secondaryUploadId = secondaryFile ? pageSecondaryUploadId ?? null : null;
            if (
                moduleProperties.get(currentModuleAccess.moduleName)?.isCalculationRequired &&
                (primaryUploadId || secondaryUploadId)
            ) {
                runCalculations(primaryUploadId, secondaryUploadId);
            }

            changeStep(3);
        }
    };

    const onCancelUpload = useCallback(
        (_event: React.MouseEvent<HTMLButtonElement>) => {
            // primaryFile && removePrimaryFile(event);
            // secondaryFile && removeSecondaryFile(event);
            changeStep(1);
        },
        [changeStep]
    );

    return (
        <ContentWrapper>
            <Backdrop open={importLoading} style={{ color: "#fff", zIndex: 1 }}>
                <StyledLoaderContainer>
                    <CircularProgress color="inherit" size={50} />
                    <Typography variant="h6">{i18n.t("Importing data and applying validation rules")}</Typography>
                    <Typography variant="h5">
                        {i18n.t("This might take several minutes, do not refresh the page or press back.")}
                    </Typography>
                </StyledLoaderContainer>
            </Backdrop>
            <div>
                <Typography variant="h6">
                    {i18n.t("These Consistency Checks ensure that incorrect data is not imported.")}
                </Typography>
                <Typography>
                    {i18n.t(
                        "Custom validations are complete, validation rules will be run after the actual import is completed. "
                    )}
                </Typography>
                <Typography>
                    {i18n.t(
                        "All blocking errors need to be addressed. If found, please re-upload correct data to complete the data submission"
                    )}
                </Typography>
                <Typography>
                    {i18n.t(
                        "Non-Blocking errors are warnings, it is good to address them. However, you can still proceed with the submission."
                    )}
                </Typography>
            </div>
            {hasFileTabs && (
                <OtherFileErrorsNotice
                    moduleName={currentModuleAccess.moduleName}
                    openTab={fileType === "secondary" ? "secondary" : "primary"}
                    primaryFileImportSummary={primaryFileImportSummary}
                    secondaryFileImportSummary={secondaryFileImportSummary}
                    onShow={changeType}
                />
            )}
            {hasFileTabs && (
                <div className="toggles">
                    <Button onClick={() => changeType("primary")} className={fileType === "primary" ? "current" : ""}>
                        {i18n.t(`${moduleProperties.get(currentModuleAccess.moduleName)?.primaryFileType} File`)}
                    </Button>
                    <Button
                        onClick={() => changeType("secondary")}
                        className={fileType === "secondary" ? "current" : ""}
                    >
                        {i18n.t(`${moduleProperties.get(currentModuleAccess.moduleName)?.secondaryFileType} File`)}
                    </Button>
                </div>
            )}
            {renderTypeContent(
                fileType,
                currentModuleAccess.moduleName,
                primaryFileImportSummary,
                secondaryFileImportSummary
            )}
            <div className="bottom">
                <SupportButtons
                    primaryFileImportSummary={primaryFileImportSummary}
                    secondaryFileImportSummary={secondaryFileImportSummary}
                    onCancelUpload={onCancelUpload}
                />
                <div className="right">
                    {primaryFileImportSummary && primaryFileImportSummary.blockingErrors.length > 0 && (
                        <Button
                            variant="contained"
                            color="primary"
                            endIcon={<CloudDownload />}
                            onClick={downloadErrorsClick}
                        >
                            {i18n.t("Download Errors as CSV")}
                        </Button>
                    )}
                    <Button
                        variant="contained"
                        color="primary"
                        endIcon={<ChevronRightIcon />}
                        onClick={continueClick}
                        disableElevation
                        disabled={
                            isRunningCalculation ||
                            (primaryFileImportSummary && primaryFileImportSummary.blockingErrors.length > 0) ||
                            (secondaryFileImportSummary && secondaryFileImportSummary.blockingErrors.length > 0)
                                ? true
                                : false
                        }
                    >
                        {i18n.t("Continue")}
                    </Button>
                </div>
            </div>
        </ContentWrapper>
    );
};

const renderTypeContent = (
    type: string,
    moduleName: string,
    primaryFileImportSummary?: ImportSummary,
    secondaryFileImportSummary?: ImportSummary
) => {
    switch (type) {
        case "secondary":
            return secondaryFileImportSummary ? (
                <>
                    {secondaryFileImportSummary.blockingErrors && (
                        <BlockingErrors rows={secondaryFileImportSummary.blockingErrors} />
                    )}
                    {secondaryFileImportSummary.nonBlockingErrors && (
                        <NonBlockingWarnings rows={secondaryFileImportSummary.nonBlockingErrors} />
                    )}
                </>
            ) : (
                <p>{i18n.t(`No ${moduleProperties.get(moduleName)?.secondaryFileType} file uploaded`)}</p>
            );
        default:
            return (
                <>
                    {primaryFileImportSummary && primaryFileImportSummary.blockingErrors && (
                        <BlockingErrors rows={primaryFileImportSummary.blockingErrors} />
                    )}
                    {primaryFileImportSummary && primaryFileImportSummary.nonBlockingErrors && (
                        <NonBlockingWarnings rows={primaryFileImportSummary.nonBlockingErrors} />
                    )}
                </>
            );
    }
};

const ContentWrapper = styled.div`
    display: flex;
    flex-direction: column;
    gap: 40px;
    .toggles {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 0;
        width: 100%;
        max-width: 550px;
        margin: 0 auto;
        button {
            color: ${glassColors.greyDisabled};
            padding: 10px 20px;
            border-radius: 0;
            border: none;
            flex: 1;
            border: 2px solid ${glassColors.greyLight};
            &.current {
                color: ${glassColors.mainPrimary};
                border-bottom: 4px solid ${glassColors.mainPrimary};
            }
        }
    }
    .bottom {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
    }
    .right {
        display: flex;
        align-items: flex-end;
        gap: 20px;
    }
`;

export const StyledLoaderContainer = styled.div`
    display: flex;
    flex-direction: column;
    align-items: center;
`;
