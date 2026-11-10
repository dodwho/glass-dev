import React from "react";
import { useSnackbar } from "@eyeseetea/d2-ui-components";
import i18n from "../../locales";
import { ImportSummaryErrors } from "../../domain/entities/data-entry/ImportSummary";
import { Id } from "../../domain/entities/Ref";
import { useAppContext } from "../contexts/app-context";

/**
 * Opens the import summary of an upload row. Lists do not download the summary files: the file is read here, when
 * the row is opened. An unreadable file shows a message and nothing else is affected.
 */
export function useImportSummaryErrorsDialog() {
    const { compositionRoot } = useAppContext();
    const snackbar = useSnackbar();
    const [importSummaryErrorsToShow, setImportSummaryErrorsToShow] = React.useState<ImportSummaryErrors | null>(null);

    const showImportSummaryErrors = React.useCallback(
        (row: { id: Id; hasImportSummary?: boolean }) => {
            if (!row.hasImportSummary) return;

            compositionRoot.glassUploads.getImportSummaries(row.id).run(
                ({ importSummary }) => {
                    if (importSummary) setImportSummaryErrorsToShow(importSummary);
                },
                error => snackbar.error(`${i18n.t("The import summary of this upload could not be read")}: ${error}`)
            );
        },
        [compositionRoot.glassUploads, snackbar]
    );

    const closeImportSummaryErrors = React.useCallback(() => setImportSummaryErrorsToShow(null), []);

    return { importSummaryErrorsToShow, showImportSummaryErrors, closeImportSummaryErrors };
}
