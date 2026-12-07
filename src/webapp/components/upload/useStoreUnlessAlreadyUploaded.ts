import React, { useCallback } from "react";
import { useSnackbar } from "@eyeseetea/d2-ui-components";
import i18n from "@eyeseetea/d2-ui-components/locales";
import {
    FileToUpload,
    isSameFile,
    isStartedImport,
    isUnresolvedUpload,
} from "../../../domain/usecases/GetAlreadyImportedUploadUseCase";
import { getDuplicateUploadRule } from "../../../domain/utils/ModuleProperties";
import { useAppContext } from "../../contexts/app-context";
import { useCurrentModuleContext } from "../../contexts/current-module-context";
import { useCurrentOrgUnitContext } from "../../contexts/current-orgUnit-context";
import { useCurrentPeriodContext } from "../../contexts/current-period-context";

/**
 * Returns a function that runs `storeFile` unless the current module's duplicate rule finds an earlier upload for
 * the same org unit and period; then it tells the user why the file is refused. The check reads the uploads fresh
 * from the server, so a page left open since before the earlier upload cannot get past it.
 */
export function useStoreUnlessAlreadyUploaded(props: {
    isSecondaryFile: boolean;
    setIsLoading: React.Dispatch<React.SetStateAction<boolean>>;
}) {
    const { isSecondaryFile, setIsLoading } = props;
    const { compositionRoot } = useAppContext();
    const snackbar = useSnackbar();
    const {
        currentModuleAccess: { moduleId, moduleName },
    } = useCurrentModuleContext();
    const {
        currentOrgUnitAccess: { orgUnitId },
    } = useCurrentOrgUnitContext();
    const { currentPeriod } = useCurrentPeriodContext();

    return useCallback(
        (file: FileToUpload, storeFile: () => void) => {
            const rule = getDuplicateUploadRule(moduleName, isSecondaryFile);
            if (!rule) return storeFile();

            const period = currentPeriod.toString();
            return compositionRoot.glassUploads
                .getAlreadyImported({ moduleId, orgUnit: orgUnitId, period, file, rule })
                .run(
                    existingUpload => {
                        if (!existingUpload) return storeFile();

                        const details = {
                            period,
                            date: existingUpload.uploadDate.slice(0, 10),
                            fileName: existingUpload.fileName,
                            rows: existingUpload.rows,
                            nsSeparator: false,
                        };
                        snackbar.error(
                            // Its outcome may be unknown, so deleting it may not be safe yet: never say "delete first".
                            isStartedImport(existingUpload)
                                ? i18n.t(
                                      'An import was started for {{period}} on {{date}} ("{{fileName}}", {{rows}} rows) and its result was not recorded, so this file cannot be uploaded yet: the same data could be saved twice. If that import showed its result, delete that upload in the list of uploads (this also deletes any data it saved), then upload the file again. If you were told its outcome could not be confirmed, do not delete it: contact the GLASS team with the file name and upload date.',
                                      details
                                  )
                                : existingUpload.errorAsyncDeleting && isUnresolvedUpload(existingUpload)
                                ? i18n.t(
                                      'The deletion of an earlier upload for {{period}} ("{{fileName}}", {{rows}} rows, uploaded on {{date}}) failed and some of its data may still be in GLASS, so no new file of this type can be uploaded for {{period}} yet. Do not upload the file again: contact the GLASS team with the file name and upload date.',
                                      details
                                  )
                                : rule === "same-file" &&
                                  isUnresolvedUpload(existingUpload) &&
                                  !isSameFile(existingUpload, file)
                                ? i18n.t(
                                      'An earlier file for {{period}} is unfinished: it was uploaded on {{date}} ("{{fileName}}", {{rows}} rows) and was imported with errors, so some of its data may already be in GLASS. A new file could save the same data twice. Delete that upload in the list of uploads (this also deletes any data it saved), then upload this file.',
                                      details
                                  )
                                : rule === "one-per-period"
                                ? i18n.t(
                                      'Only one file can be uploaded per country and year for {{moduleName}}, and a file was already uploaded for {{period}} on {{date}} ("{{fileName}}", {{rows}} rows). To upload a different file, delete the earlier upload first.',
                                      { ...details, moduleName }
                                  )
                                : existingUpload.status === "IMPORTED" && moduleName !== "AMC"
                                ? i18n.t(
                                      'This file was already uploaded for {{period}} on {{date}} ("{{fileName}}", {{rows}} rows) and was imported with errors, so some of its data may already be in GLASS. Uploading it again would count the same data twice. To replace it, delete the earlier upload first.',
                                      details
                                  )
                                : i18n.t(
                                      'This file was already uploaded for {{period}} on {{date}} ("{{fileName}}", {{rows}} rows) and its data is already in GLASS or waiting to be imported. Uploading it again would count the same data twice. To replace it, delete the earlier upload first.',
                                      details
                                  )
                        );
                        setIsLoading(false);
                    },
                    error => {
                        console.error(`Error checking earlier uploads: ${error}`);
                        snackbar.error(
                            i18n.t("Could not check whether this file was already uploaded. Please try again.")
                        );
                        setIsLoading(false);
                    }
                );
        },
        [
            compositionRoot.glassUploads,
            currentPeriod,
            isSecondaryFile,
            moduleId,
            moduleName,
            orgUnitId,
            setIsLoading,
            snackbar,
        ]
    );
}
