import { useEffect, useState } from "react";
import { useAppContext } from "../contexts/app-context";
import { useSnackbar } from "@eyeseetea/d2-ui-components";
import { isSubmissionNotPrepared } from "../../domain/entities/GlassDataSubmission";

export function useCurrentDataSubmissionId(moduleId: string, moduleName: string, orgUnit: string, period: string) {
    const { currentUser, compositionRoot } = useAppContext();
    const [currentDataSubmissionId, setCurrentDataSubmissionId] = useState<string>("");
    const snackbar = useSnackbar();

    useEffect(() => {
        //On reload the module/org unit/period are restored from the url a moment later, so wait for them.
        if (!moduleId || !orgUnit || !period) return;
        const isQuarterlyModule = currentUser.quarterlyPeriodModules.find(m => m.id === moduleId) ? true : false;
        return compositionRoot.glassDataSubmission
            .getSpecificDataSubmission(moduleId, moduleName, orgUnit, period, isQuarterlyModule)
            .run(
                currentDataSubmission => {
                    setCurrentDataSubmissionId(currentDataSubmission.id);
                },
                error => {
                    // Expected for a country whose submission the GLASS team has not prepared: not a failure to fetch.
                    snackbar.error(
                        isSubmissionNotPrepared(error) ? error : "Error fetching data submission : " + error
                    );
                }
            );
    }, [
        compositionRoot.glassDataSubmission,
        moduleId,
        moduleName,
        orgUnit,
        period,
        currentUser.quarterlyPeriodModules,
        snackbar,
    ]);

    return currentDataSubmissionId;
}
