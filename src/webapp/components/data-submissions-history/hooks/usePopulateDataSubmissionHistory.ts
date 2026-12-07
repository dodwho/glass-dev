import { useEffect, useMemo, useState } from "react";
import i18n from "@eyeseetea/d2-ui-components/locales";
import { useSnackbar } from "@eyeseetea/d2-ui-components";
import { useAppContext } from "../../../contexts/app-context";
import { useCurrentOrgUnitContext } from "../../../contexts/current-orgUnit-context";
import { useCurrentModuleContext } from "../../../contexts/current-module-context";
import { useGlassDataSubmissionsByModuleAndOU } from "../../../hooks/useGlassDataSubmissionsByModuleAndOU";
import { asOfFromDate, hasHistoryPage, moduleHistory } from "../../../../domain/utils/historyPeriods";
import { historyNotPreparedMessage, isSubmissionNotPrepared } from "../../../../domain/entities/GlassDataSubmission";

export function usePopulateDataSubmissionHistory() {
    const { compositionRoot } = useAppContext();
    const { currentUser } = useAppContext();
    const { currentOrgUnitAccess } = useCurrentOrgUnitContext();
    const { currentModuleAccess } = useCurrentModuleContext();
    // A module without a History page (EAR) never asks for, or creates, submissions here.
    const hasHistory = hasHistoryPage(currentModuleAccess.moduleName);
    const { dataSubmissions, setDataSubmissions, setRefetch } = useGlassDataSubmissionsByModuleAndOU(
        hasHistory ? currentModuleAccess.moduleId : "",
        currentOrgUnitAccess.orgUnitId
    );
    const [loading, setLoading] = useState(false);
    const snackbar = useSnackbar();

    const history = useMemo(
        () =>
            moduleHistory(
                currentModuleAccess,
                currentUser.quarterlyPeriodModules.map(module => module.name),
                asOfFromDate(new Date())
            ),
        [currentModuleAccess, currentUser.quarterlyPeriodModules]
    );
    const configError = history.kind === "configError" ? history.message : undefined;

    useEffect(() => {
        if (dataSubmissions.kind === "loaded" && history.kind === "periods") {
            //Ensure that the History periods of the module are pre populated.
            const years = history.periods.filter(period => !dataSubmissions.data.some(ds => ds.period === period));

            if (years.length && currentModuleAccess.moduleId !== "" && currentOrgUnitAccess.orgUnitId !== "") {
                setLoading(true);
                compositionRoot.glassDataSubmission
                    .saveDataSubmissions(currentModuleAccess.moduleId, currentOrgUnitAccess.orgUnitId, years)
                    .run(
                        () => {
                            setLoading(false);
                            setRefetch({});
                        },
                        error => {
                            // Tracker mode: a missing key is expected until the GLASS team prepares it, not a failure.
                            snackbar.error(
                                isSubmissionNotPrepared(error)
                                    ? historyNotPreparedMessage()
                                    : `${i18n.t("The missing years could not be added to the history")}: ${error}`
                            );
                            setLoading(false);
                        }
                    );
            }
        }
    }, [
        compositionRoot.glassDataSubmission,
        currentModuleAccess.moduleId,
        currentOrgUnitAccess.orgUnitId,
        dataSubmissions,
        history,
        setRefetch,
        snackbar,
    ]);

    return { loading, dataSubmissions, setDataSubmissions, configError };
}
