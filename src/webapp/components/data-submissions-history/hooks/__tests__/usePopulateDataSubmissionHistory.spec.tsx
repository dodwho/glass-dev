import { act, render, screen, waitFor } from "@testing-library/react";
import OldMuiThemeProvider from "material-ui/styles/MuiThemeProvider";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CompositionRoot } from "../../../../../CompositionRoot";
import { Future } from "../../../../../domain/entities/Future";
import { DataSubmissionsRead, GlassDataSubmission } from "../../../../../domain/entities/GlassDataSubmission";
import { ModuleAccess } from "../../../../../domain/entities/User";
import {
    asOfFromDate,
    expectedHistoryPeriods,
    historyRuleFromModule,
} from "../../../../../domain/utils/historyPeriods";
import { DataSubmissionsHistoryPage } from "../../../../pages/data-submissions-history/DataSubmissionsHistoryPage";
import muiThemeLegacy from "../../../../pages/app/themes/dhis2-legacy.theme";
import { AppContext, AppContextState } from "../../../../contexts/app-context";
import { CurrentModuleContext, defaultModuleContextState } from "../../../../contexts/current-module-context";
import { CurrentOrgUnitContext, defaultOrgUnitContextState } from "../../../../contexts/current-orgUnit-context";
import { usePopulateDataSubmissionHistory } from "../usePopulateDataSubmissionHistory";

/*
 * The History page creates every missing period of the module's History range. These tests fix the date, and check
 * that EAR (no History page) neither asks for nor creates submissions, and that a bad startPeriod creates nothing.
 */

const snackbar = { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() };
vi.mock("@eyeseetea/d2-ui-components", async importOriginal => ({
    ...(await importOriginal<typeof import("@eyeseetea/d2-ui-components")>()),
    useSnackbar: () => snackbar,
}));

const existing = (period: string) => ({ period } as GlassDataSubmission);

function setup(options: {
    module: Partial<ModuleAccess> & { moduleName: string };
    quarterly?: string[];
    stored?: string[];
}) {
    // Like the real service: what was created is there the next time the list is read.
    const stored = [...(options.stored ?? [])];
    const getDataSubmissionsByModuleAndOU = vi.fn(() =>
        Future.success<DataSubmissionsRead, string>({ submissions: stored.map(existing), blocked: [] })
    );
    const saveDataSubmissions = vi.fn((_moduleId: string, _orgUnitId: string, periods: string[]) => {
        stored.push(...periods);
        return Future.success<void, string>(undefined);
    });
    const appContext = {
        compositionRoot: { glassDataSubmission: { getDataSubmissionsByModuleAndOU, saveDataSubmissions } },
        currentUser: { quarterlyPeriodModules: (options.quarterly ?? []).map(name => ({ id: name, name })) },
    } as unknown as AppContextState;
    const moduleAccess: ModuleAccess = {
        ...defaultModuleContextState.currentModuleAccess,
        moduleId: `id-${options.module.moduleName}`,
        ...options.module,
    };
    const orgUnitContext = {
        ...defaultOrgUnitContextState,
        currentOrgUnitAccess: { ...defaultOrgUnitContextState.currentOrgUnitAccess, orgUnitId: "ou1" },
    };
    const wrap = (children: JSX.Element) => (
        <OldMuiThemeProvider muiTheme={muiThemeLegacy}>
            <MemoryRouter>
                <AppContext.Provider value={appContext}>
                    <CurrentOrgUnitContext.Provider value={orgUnitContext}>
                        <CurrentModuleContext.Provider
                            value={{ ...defaultModuleContextState, currentModuleAccess: moduleAccess }}
                        >
                            {children}
                        </CurrentModuleContext.Provider>
                    </CurrentOrgUnitContext.Provider>
                </AppContext.Provider>
            </MemoryRouter>
        </OldMuiThemeProvider>
    );
    return { wrap, getDataSubmissionsByModuleAndOU, saveDataSubmissions };
}

const Probe: React.FC = () => {
    const { configError } = usePopulateDataSubmissionHistory();
    return <div data-testid="error">{configError ?? "none"}</div>;
};

describe("usePopulateDataSubmissionHistory", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date(2026, 11, 4, 12));
    });
    afterEach(() => vi.useRealTimers());

    it("creates exactly the missing periods of an annual module", async () => {
        const { wrap, saveDataSubmissions } = setup({
            module: { moduleName: "AMC", startPeriod: 2022 },
            stored: ["2025", "2023"],
        });
        render(wrap(<Probe />));

        await waitFor(() => expect(saveDataSubmissions).toHaveBeenCalledTimes(1));
        expect(saveDataSubmissions).toHaveBeenCalledWith("id-AMC", "ou1", ["2024", "2022"]);
    });

    it("creates the missing quarters of a quarterly module", async () => {
        const { wrap, saveDataSubmissions } = setup({
            module: { moduleName: "AMR", startPeriod: 2020 },
            quarterly: ["AMR"],
            stored: ["2026Q3", "2026Q2"],
        });
        render(wrap(<Probe />));

        await waitFor(() => expect(saveDataSubmissions).toHaveBeenCalledTimes(1));
        const periods = saveDataSubmissions.mock.calls[0]?.[2] ?? [];
        expect(periods).toHaveLength(29);
        expect(periods[0]).toBe("2026Q1");
        expect(periods.at(-1)).toBe("2019Q1");
    });

    it("creates nothing when the History is complete", async () => {
        const stored = ["2025", "2024", "2023", "2022", "2021", "2020", "2019"];
        const { wrap, getDataSubmissionsByModuleAndOU, saveDataSubmissions } = setup({
            module: { moduleName: "AMR" },
            stored,
        });
        render(wrap(<Probe />));

        await waitFor(() => expect(getDataSubmissionsByModuleAndOU).toHaveBeenCalled());
        expect(saveDataSubmissions).not.toHaveBeenCalled();
    });

    it("EAR: neither asks for nor creates submissions", async () => {
        const { wrap, getDataSubmissionsByModuleAndOU, saveDataSubmissions } = setup({
            module: { moduleName: "EAR" },
        });
        render(wrap(<Probe />));

        await Promise.resolve();
        expect(getDataSubmissionsByModuleAndOU).not.toHaveBeenCalled();
        expect(saveDataSubmissions).not.toHaveBeenCalled();
        expect(screen.getByTestId("error").textContent).toBe("none");
    });

    it("a bad startPeriod shows a configuration error and creates nothing", async () => {
        const { wrap, getDataSubmissionsByModuleAndOU, saveDataSubmissions } = setup({
            module: { moduleName: "AMC", startPeriod: "soon" as unknown as number },
        });
        render(wrap(<Probe />));

        await waitFor(() => expect(getDataSubmissionsByModuleAndOU).toHaveBeenCalled());
        expect(screen.getByTestId("error").textContent).toMatch(/startPeriod/);
        expect(saveDataSubmissions).not.toHaveBeenCalled();
    });
});

describe("DataSubmissionsHistoryPage route", () => {
    it("EAR: shows a notice and does not ask for or create submissions", async () => {
        const { wrap, getDataSubmissionsByModuleAndOU, saveDataSubmissions } = setup({
            module: { moduleName: "EAR" },
        });
        render(wrap(<DataSubmissionsHistoryPage />));

        expect(screen.getByText("This module has no data submissions history.")).toBeTruthy();
        await Promise.resolve();
        expect(getDataSubmissionsByModuleAndOU).not.toHaveBeenCalled();
        expect(saveDataSubmissions).not.toHaveBeenCalled();
    });

    it("a module with a History page shows the table area and asks for its submissions", async () => {
        const { wrap, getDataSubmissionsByModuleAndOU } = setup({ module: { moduleName: "AMR" }, stored: ["2025"] });
        render(wrap(<DataSubmissionsHistoryPage />));

        expect(screen.queryByText("This module has no data submissions history.")).toBeNull();
        await waitFor(() => expect(getDataSubmissionsByModuleAndOU).toHaveBeenCalled());
    });

    it("shows the configuration error text on the page for a bad startPeriod", async () => {
        const { wrap, saveDataSubmissions } = setup({
            module: { moduleName: "AMC", startPeriod: 20.5 },
        });
        render(wrap(<DataSubmissionsHistoryPage />));

        await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/startPeriod/));
        expect(saveDataSubmissions).not.toHaveBeenCalled();
    });
});

/*
 * G-iso: the History page adds every missing year by creating it. A blocked year is present, not missing: creating it
 * would only be refused, and the page would report an error for a year the list already shows.
 */
const years = expectedHistoryPeriods(
    historyRuleFromModule({ name: "AMC", dataSubmissionPeriod: "YEARLY" }),
    asOfFromDate(new Date())
);
const submissionOf = (period: string): GlassDataSubmission => ({
    id: `id${period}`,
    module: "AMC",
    orgUnit: "ou1",
    period,
    status: "COMPLETE",
    statusHistory: [],
});
const blockedPeriod = years[1] as string;

function setupWithBlocked(initial: DataSubmissionsRead) {
    // The store keeps what is saved, as DHIS2 does: otherwise every re-read would find the year missing and save again.
    const stored = { ...initial, submissions: [...initial.submissions] };
    const saveDataSubmissions = vi.fn((_module: string, _orgUnit: string, periods: string[]) => {
        stored.submissions = [...stored.submissions, ...periods.map(submissionOf)];
        return Future.success<void, string>(undefined);
    });
    const compositionRoot = {
        glassDataSubmission: {
            getDataSubmissionsByModuleAndOU: () => Future.success<DataSubmissionsRead, string>({ ...stored }),
            saveDataSubmissions,
        },
    } as unknown as CompositionRoot;

    const Probe: React.FC = () => {
        const { dataSubmissions } = usePopulateDataSubmissionHistory();
        return (
            <div data-testid="rows">
                {dataSubmissions.kind === "loaded"
                    ? dataSubmissions.data.map(row => `${row.period}:${row.status}`).join(",")
                    : dataSubmissions.kind}
            </div>
        );
    };
    render(
        <AppContext.Provider
            value={{ compositionRoot, currentUser: { quarterlyPeriodModules: [] } } as unknown as AppContextState}
        >
            <CurrentModuleContext.Provider
                value={{
                    ...defaultModuleContextState,
                    currentModuleAccess: {
                        ...defaultModuleContextState.currentModuleAccess,
                        moduleId: "AMC",
                        moduleName: "AMC",
                    },
                }}
            >
                <CurrentOrgUnitContext.Provider
                    value={{
                        ...defaultOrgUnitContextState,
                        currentOrgUnitAccess: {
                            ...defaultOrgUnitContextState.currentOrgUnitAccess,
                            orgUnitId: "ou1",
                        },
                    }}
                >
                    <Probe />
                </CurrentOrgUnitContext.Provider>
            </CurrentModuleContext.Provider>
        </AppContext.Provider>
    );
    return { saveDataSubmissions };
}

describe("usePopulateDataSubmissionHistory with a blocked year", () => {
    beforeEach(() => vi.clearAllMocks());

    it("G-4: a blocked year is listed as blocked and no year is created for it", async () => {
        const present = years.filter(year => year !== blockedPeriod).map(submissionOf);
        const { saveDataSubmissions } = setupWithBlocked({
            submissions: present,
            blocked: [{ id: "bad", module: "AMC", orgUnit: "ou1", period: blockedPeriod, diagnostic: "x" }],
        });

        await waitFor(() => expect(screen.getByTestId("rows").textContent).toContain(`${blockedPeriod}:BLOCKED`));
        await act(async () => {});

        expect(saveDataSubmissions).not.toHaveBeenCalled();
        expect(snackbar.error).not.toHaveBeenCalled();
    });

    it("control: a year that is neither stored nor blocked is still created", async () => {
        const present = years.filter(year => year !== blockedPeriod).map(submissionOf);
        const { saveDataSubmissions } = setupWithBlocked({ submissions: present, blocked: [] });

        await waitFor(() => expect(saveDataSubmissions).toHaveBeenCalledTimes(1));

        expect(saveDataSubmissions).toHaveBeenCalledWith("AMC", "ou1", [blockedPeriod]);
    });
});
