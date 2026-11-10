import { SnackbarProvider } from "@eyeseetea/d2-ui-components";
import i18n from "@eyeseetea/d2-ui-components/locales";
import { FutureData } from "../../../domain/entities/Future";
import { MuiThemeProvider } from "@material-ui/core/styles";
import _ from "lodash";
import OldMuiThemeProvider from "material-ui/styles/MuiThemeProvider";
import React, { useEffect, useState } from "react";
import { appConfig } from "../../../app-config";
import { getCompositionRoot } from "../../../CompositionRoot";
import { Instance } from "../../../data/entities/Instance";
import { D2Api } from "../../../types/d2-api";
import { AppContext, AppContextState } from "../../contexts/app-context";
import { Router } from "../Router";
import "./App.css";
import { AppConfig } from "./AppConfig";
import muiThemeLegacy from "./themes/dhis2-legacy.theme";
import { muiTheme } from "./themes/dhis2.theme";
import sodium from "libsodium-wrappers";

export interface AppProps {
    api: D2Api;
    d2: D2;
    instance: Instance;
}

/** runAsync never rejects: it resolves with the error, which must be looked at or the failure goes unseen. */
async function getOrThrow<D>(future: FutureData<D>, failureMessage: string): Promise<D> {
    const { data, error } = await future.runAsync();
    if (error !== undefined) throw new Error(`${failureMessage}: ${error}`);
    return data as D;
}

export const App: React.FC<AppProps> = React.memo(function App({ api, d2, instance }) {
    const [loading, setLoading] = useState(true);
    const [startupError, setStartupError] = useState<string>();
    const [appContext, setAppContext] = useState<AppContextState | null>(null);

    useEffect(() => {
        async function setup() {
            await sodium.ready;
            const compositionRoot = getCompositionRoot(instance);
            const currentUser = await getOrThrow(
                compositionRoot.instance.getCurrentUser(),
                i18n.t("Could not load the current user")
            );
            if (!currentUser) throw new Error(i18n.t("User not logged in"));

            // The list of countries maps the country of Individual and Fungal files: an empty one would corrupt them.
            const allCountries = await getOrThrow(
                compositionRoot.countries.getAll(),
                i18n.t("Could not load the list of countries")
            );
            await getOrThrow(compositionRoot.glassModules.validate(), i18n.t("Could not check the module settings"));

            setAppContext({ api, currentUser, compositionRoot, instance: instance, allCountries });
            if (process.env.NODE_ENV !== "production") initFeedbackTool(d2, appConfig);
            setLoading(false);
        }
        setup().catch(error => {
            console.error(error);
            setStartupError(error instanceof Error ? error.message : String(error));
        });
    }, [d2, api, instance]);

    if (startupError) return <StartupError message={startupError} />;

    if (loading) return null;

    return (
        <MuiThemeProvider theme={muiTheme}>
            <OldMuiThemeProvider muiTheme={muiThemeLegacy}>
                <SnackbarProvider>
                    <div id="app" className="content">
                        <AppContext.Provider value={appContext}>
                            <Router />
                        </AppContext.Provider>
                    </div>
                </SnackbarProvider>
            </OldMuiThemeProvider>
        </MuiThemeProvider>
    );
});

/** Shown outside the app's themes and snackbar, which are not mounted yet when start-up fails. */
const StartupError: React.FC<{ message: string }> = ({ message }) => (
    <div style={{ margin: 20 }}>
        <h3>{i18n.t("The GLASS app could not start")}</h3>
        <p>{message}</p>
        <a
            href={window.location.href}
            onClick={event => {
                event.preventDefault();
                window.location.reload();
            }}
        >
            {i18n.t("Reload the page")}
        </a>
    </div>
);

type D2 = object;

function initFeedbackTool(d2: D2, appConfig: AppConfig): void {
    const appKey = _(appConfig).get("appKey");

    if (appConfig && appConfig.feedback) {
        const feedbackOptions = {
            ...appConfig.feedback,
            i18nPath: "feedback-tool/i18n",
        };
        window.$.feedbackDhis2(d2, appKey, feedbackOptions);
    }
}
