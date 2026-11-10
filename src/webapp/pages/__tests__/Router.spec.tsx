import { render, screen } from "@testing-library/react";
import { vi } from "vitest";
import { Router } from "../Router";

/*
 * Every route opens its own page, each loaded on demand. The pages, layout and context providers are replaced by
 * stand-ins: this checks which page the router asks for, not the pages.
 */

vi.mock("../../context-providers/CurrentOrgUnitContextProvider", () => ({
    CurrentOrgUnitContextProvider: Passthrough,
}));
vi.mock("../../context-providers/CurrentModuleContextProvider", () => ({ CurrentModuleContextProvider: Passthrough }));
vi.mock("../../context-providers/CurrentPeriodContextProvider", () => ({ CurrentPeriodContextProvider: Passthrough }));
vi.mock("../../context-providers/SideBarModulesContextProvider", () => ({
    SideBarModulesContextProvider: Passthrough,
}));
vi.mock("../../components/layouts/main-layout/MainLayout", () => ({ MainLayout: Passthrough }));
vi.mock("../../components/private-route/PrivateRoute", () => ({ PrivateRoute: Passthrough }));
vi.mock("../landing/LandingPage", () => ({ LandingPage: () => <div>LandingPage</div> }));
vi.mock("../data-submissions-history/DataSubmissionsHistoryPage", () => ({
    DataSubmissionsHistoryPage: stand("DataSubmissionsHistoryPage"),
}));
vi.mock("../current-data-submission/CurrentDataSubmissionPage", () => ({
    CurrentDataSubmissionPage: stand("CurrentDataSubmissionPage"),
}));
vi.mock("../reports/ReportsPage", () => ({ ReportsPage: stand("ReportsPage") }));
vi.mock("../upload/UploadPage", () => ({ UploadPage: stand("UploadPage") }));
vi.mock("../data-file-history/DataFileHistoryPage", () => ({ DataFileHistoryPage: stand("DataFileHistoryPage") }));
vi.mock("../country-information/CountryInformationPage", () => ({
    CountryInformationPage: stand("CountryInformationPage"),
}));
vi.mock("../user-profile/UserProfilePage", () => ({ UserProfilePage: stand("UserProfilePage") }));
vi.mock("../user-profile/UserSettings", () => ({ UserSettingsPage: stand("UserSettingsPage") }));
vi.mock("../signals/SignalsPage", () => ({ SignalsPage: stand("SignalsPage") }));
vi.mock("../new-signal/NewSignalPage", () => ({ NewSignalPage: stand("NewSignalPage") }));
vi.mock("../new-signal/SignalPage", () => ({ SignalPage: stand("SignalPage") }));

function Passthrough({ children }: { children: React.ReactNode }) {
    return <>{children}</>;
}

function stand(name: string) {
    return () => <div>{name}</div>;
}

const routes: Array<[string, string]> = [
    ["/data-submissions-history/", "DataSubmissionsHistoryPage"],
    ["/current-data-submission/", "CurrentDataSubmissionPage"],
    ["/reports/", "ReportsPage"],
    ["/upload/", "UploadPage"],
    ["/data-file-history", "DataFileHistoryPage"],
    ["/country-information", "CountryInformationPage"],
    ["/user-profile", "UserProfilePage"],
    ["/user-settings", "UserSettingsPage"],
    ["/signals", "SignalsPage"],
    ["/new-signal", "NewSignalPage"],
    ["/signal/abc", "SignalPage"],
    ["/anything-else", "LandingPage"],
];

describe("Router", () => {
    it.each(routes)("opens %s with %s", async (path, page) => {
        window.location.hash = `#${path}`;

        render(<Router />);

        expect(await screen.findByText(page)).toBeTruthy();
    });
});
