import React, { Suspense } from "react";
import { HashRouter, Route, Switch } from "react-router-dom";
import { LandingPage } from "./landing/LandingPage";
import { CurrentOrgUnitContextProvider } from "../context-providers/CurrentOrgUnitContextProvider";
import { CurrentModuleContextProvider } from "../context-providers/CurrentModuleContextProvider";
import { PrivateRoute } from "../components/private-route/PrivateRoute";
import { CurrentPeriodContextProvider } from "../context-providers/CurrentPeriodContextProvider";
import { MainLayout } from "../components/layouts/main-layout/MainLayout";
import { SideBarModulesContextProvider } from "../context-providers/SideBarModulesContextProvider";
import { lazyPage, PageErrorBoundary, PageLoading } from "../components/lazy-page/lazyPage";

// Each page is downloaded the first time it is opened. The landing page stays in the first download: it is the
// default screen, so loading it on demand would only add a second round trip.
const DataSubmissionsHistoryPage = lazyPage(
    () => import("./data-submissions-history/DataSubmissionsHistoryPage"),
    "DataSubmissionsHistoryPage"
);
const CountryInformationPage = lazyPage(
    () => import("./country-information/CountryInformationPage"),
    "CountryInformationPage"
);
const CurrentDataSubmissionPage = lazyPage(
    () => import("./current-data-submission/CurrentDataSubmissionPage"),
    "CurrentDataSubmissionPage"
);
const UploadPage = lazyPage(() => import("./upload/UploadPage"), "UploadPage");
const DataFileHistoryPage = lazyPage(() => import("./data-file-history/DataFileHistoryPage"), "DataFileHistoryPage");
const UserProfilePage = lazyPage(() => import("./user-profile/UserProfilePage"), "UserProfilePage");
const ReportsPage = lazyPage(() => import("./reports/ReportsPage"), "ReportsPage");
const UserSettingsPage = lazyPage(() => import("./user-profile/UserSettings"), "UserSettingsPage");
const SignalsPage = lazyPage(() => import("./signals/SignalsPage"), "SignalsPage");
const NewSignalPage = lazyPage(() => import("./new-signal/NewSignalPage"), "NewSignalPage");
const SignalPage = lazyPage(() => import("./new-signal/SignalPage"), "SignalPage");

export const Router: React.FC = React.memo(() => {
    return (
        <HashRouter>
            <CurrentOrgUnitContextProvider>
                <CurrentModuleContextProvider>
                    <CurrentPeriodContextProvider>
                        <SideBarModulesContextProvider>
                            <MainLayout>
                                <Route
                                    render={({ location }) => (
                                        <PageErrorBoundary resetKey={location.pathname}>
                                            <Suspense fallback={<PageLoading />}>
                                                <Switch>
                                                    <Route
                                                        path="/data-submissions-history/"
                                                        render={({ location }) => (
                                                            <PrivateRoute pathname={location.pathname}>
                                                                <DataSubmissionsHistoryPage />
                                                            </PrivateRoute>
                                                        )}
                                                    />
                                                    <Route
                                                        path="/current-data-submission/"
                                                        render={({ location }) => (
                                                            <PrivateRoute pathname={location.pathname}>
                                                                <CurrentDataSubmissionPage />
                                                            </PrivateRoute>
                                                        )}
                                                    />
                                                    <Route
                                                        path="/reports/"
                                                        render={({ location }) => (
                                                            <PrivateRoute pathname={location.pathname}>
                                                                <ReportsPage />
                                                            </PrivateRoute>
                                                        )}
                                                    />
                                                    <Route
                                                        path="/upload/"
                                                        render={({ location }) => (
                                                            <PrivateRoute pathname={location.pathname}>
                                                                <UploadPage />
                                                            </PrivateRoute>
                                                        )}
                                                    />
                                                    <Route
                                                        path="/data-file-history"
                                                        render={({ location }) => (
                                                            <PrivateRoute pathname={location.pathname}>
                                                                <DataFileHistoryPage />
                                                            </PrivateRoute>
                                                        )}
                                                    />
                                                    <Route
                                                        path="/country-information"
                                                        render={({ location }) => (
                                                            <PrivateRoute pathname={location.pathname}>
                                                                <CountryInformationPage />
                                                            </PrivateRoute>
                                                        )}
                                                    />
                                                    <Route
                                                        path="/user-profile"
                                                        render={({ location }) => (
                                                            <PrivateRoute pathname={location.pathname}>
                                                                <UserProfilePage />
                                                            </PrivateRoute>
                                                        )}
                                                    />
                                                    <Route
                                                        path="/user-settings"
                                                        render={({ location }) => (
                                                            <PrivateRoute pathname={location.pathname}>
                                                                <UserSettingsPage />
                                                            </PrivateRoute>
                                                        )}
                                                    />
                                                    <Route
                                                        path="/signals"
                                                        render={({ location }) => (
                                                            <PrivateRoute pathname={location.pathname}>
                                                                <SignalsPage />
                                                            </PrivateRoute>
                                                        )}
                                                    />
                                                    <Route
                                                        path="/new-signal"
                                                        render={({ location }) => (
                                                            <PrivateRoute pathname={location.pathname}>
                                                                <NewSignalPage />
                                                            </PrivateRoute>
                                                        )}
                                                    />

                                                    <Route
                                                        path="/signal/:id"
                                                        render={({ location }) => (
                                                            <PrivateRoute pathname={location.pathname}>
                                                                <SignalPage />
                                                            </PrivateRoute>
                                                        )}
                                                    />
                                                    <Route render={() => <LandingPage />} />
                                                </Switch>
                                            </Suspense>
                                        </PageErrorBoundary>
                                    )}
                                />
                            </MainLayout>
                        </SideBarModulesContextProvider>
                    </CurrentPeriodContextProvider>
                </CurrentModuleContextProvider>
            </CurrentOrgUnitContextProvider>
        </HashRouter>
    );
});
