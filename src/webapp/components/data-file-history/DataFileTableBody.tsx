import i18n from "@eyeseetea/d2-ui-components/locales";
import { UploadStatusChip } from "../status-chip/UploadStatusChip";
import { toneOfStoredStatus } from "../status-chip/uploadStatusTone";
import { useSnackbar } from "@eyeseetea/d2-ui-components";
import React from "react";
import { Button, TableBody, TableCell, TableRow } from "@material-ui/core";
import styled from "styled-components";
import { DataFileHistoryItemProps } from "./DataFileTable";
import CloudDownloadIcon from "@material-ui/icons/CloudDownload";
import ChevronRightIcon from "@material-ui/icons/ChevronRight";
import { glassColors } from "../../pages/app/themes/dhis2.theme";
import dayjs from "dayjs";
import { useAppContext } from "../../contexts/app-context";
import { moduleProperties } from "../../../domain/utils/ModuleProperties";
import { useCurrentModuleContext } from "../../contexts/current-module-context";
import { useGlassCaptureAccess } from "../../hooks/useGlassCaptureAccess";
import { useImportSummaryErrorsDialog } from "../../hooks/useImportSummaryErrorsDialog";
import { ImportSummaryErrorsDialog } from "../import-summary-errors-dialog/ImportSummaryErrorsDialog";

export interface DataFileTableBodyProps {
    rows?: DataFileHistoryItemProps[];
}

export const DataFileTableBody: React.FC<DataFileTableBodyProps> = ({ rows }) => {
    const { importSummaryErrorsToShow, showImportSummaryErrors, closeImportSummaryErrors } =
        useImportSummaryErrorsDialog();

    const { compositionRoot } = useAppContext();
    const snackbar = useSnackbar();
    const { currentModuleAccess } = useCurrentModuleContext();
    // Raw files are shared with the module's capture and admin groups only, so read-only users get no download.
    const hasCaptureAccess = useGlassCaptureAccess();

    const download = (fileId: string, fileName: string) => {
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

    return (
        <>
            {rows && rows.length ? (
                <StyledTableBody>
                    {rows.map((row: DataFileHistoryItemProps) => (
                        <TableRow key={row.id} onClick={() => showImportSummaryErrors(row)}>
                            <TableCell>{row.fileType}</TableCell>
                            <TableCell>{row.countryCode.toUpperCase()}</TableCell>
                            {moduleProperties.get(currentModuleAccess.moduleName)?.isbatchReq && (
                                <TableCell>{row.batchId}</TableCell>
                            )}
                            <TableCell>{row.period}</TableCell>
                            {moduleProperties.get(currentModuleAccess.moduleName)?.isSpecimenReq && (
                                <TableCell style={{ maxWidth: "150px", wordWrap: "break-word" }}>
                                    {row.specimens.join(", ")}
                                </TableCell>
                            )}
                            <TableCell>
                                <UploadStatusChip tone={toneOfStoredStatus(row.status, currentModuleAccess.moduleName)}>
                                    {row.status}
                                </UploadStatusChip>
                            </TableCell>
                            <TableCell>{dayjs(row.uploadDate).format("YYYY-MM-DD HH:mm:ss")}</TableCell>
                            <TableCell>{row.uploadedBy ?? i18n.t("Not recorded")}</TableCell>
                            <TableCell>{row.fileName}</TableCell>
                            <TableCell>
                                {hasCaptureAccess && (
                                    <Button
                                        onClick={event => {
                                            event.stopPropagation();
                                            download(row.fileId, row.fileName);
                                        }}
                                    >
                                        <CloudDownloadIcon color="error" />
                                    </Button>
                                )}
                            </TableCell>
                            <TableCell>{row?.rows}</TableCell>
                            <StyledCTACell className="cta">
                                {row.hasImportSummary && <ChevronRightIcon />}
                            </StyledCTACell>
                        </TableRow>
                    ))}
                </StyledTableBody>
            ) : (
                <StyledTableBody>
                    <TableRow>
                        <TableCell>No data found...</TableCell>
                    </TableRow>
                </StyledTableBody>
            )}
            <ImportSummaryErrorsDialog
                importSummaryErrorsToShow={importSummaryErrorsToShow}
                onClose={closeImportSummaryErrors}
            />
        </>
    );
};

export const StyledTableBody = styled(TableBody)`
    td.cta {
        text-align: center;
        svg {
            color: ${glassColors.grey};
        }
        &:hover {
            svg {
                color: ${glassColors.greyBlack};
            }
        }
    }
`;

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
