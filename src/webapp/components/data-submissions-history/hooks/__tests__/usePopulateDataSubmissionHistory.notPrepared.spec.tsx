import { render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Future } from "../../../../../domain/entities/Future";
import { GlassDataSubmission, historyNotPreparedMessage } from "../../../../../domain/entities/GlassDataSubmission";
import { ModuleAccess } from "../../../../../domain/entities/User";
import { SaveDataSubmissionsUseCase } from "../../../../../domain/usecases/SaveDataSubmissionsUseCase";
import { fakeProgram, FakeOptions } from "../../../../../data/repositories/__tests__/fakeSubmissionsProgram";
import { submission } from "../../../../../data/repositories/__tests__/glassDataSubmissionsContract";
import { GlassDataSubmissionProgramRepository } from "../../../../../data/repositories/GlassDataSubmissionProgramRepository";
import { DataStoreClient } from "../../../../../data/data-store/DataStoreClient";
import { AppContext, AppContextState } from "../../../../contexts/app-context";
import { CurrentModuleContext, defaultModuleContextState } from "../../../../contexts/current-module-context";
import { CurrentOrgUnitContext, defaultOrgUnitContextState } from "../../../../contexts/current-orgUnit-context";
import { usePopulateDataSubmissionHistory } from "../usePopulateDataSubmissionHistory";

/*
 * A country opens History while some periods were not prepared by the GLASS team. The real hook, use case and program
 * repository run over the fake DHIS2 of the repository specs; no create is ever sent.
 */

const snackbar = { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() };
vi.mock("@eyeseetea/d2-ui-components", async importOriginal => ({
    ...(await importOriginal<typeof import("@eyeseetea/d2-ui-components")>()),
    useSnackbar: () => snackbar,
}));

const COUNTRY: FakeOptions = { refuseCreate: { codes: ["E5000", "E1001"] } };
const noModules = { listCollection: () => Future.success([]) } as unknown as DataStoreClient;

function setup(moduleName: string, options: FakeOptions, storedPeriods: string[]) {
    const program = fakeProgram(
        storedPeriods.map(period => submission(`stored${period}`, { period, module: `id-${moduleName}` })),
        options
    );
    const repository = new GlassDataSubmissionProgramRepository(program.api, noModules, [0, 0], [0, 0]);
    const appContext = {
        compositionRoot: {
            glassDataSubmission: {
                getDataSubmissionsByModuleAndOU: (module: string, orgUnit: string) =>
                    repository.getDataSubmissionsByModuleAndOU(module, orgUnit),
                saveDataSubmissions: (module: string, orgUnit: string, periods: string[]) =>
                    new SaveDataSubmissionsUseCase(repository).execute(module, orgUnit, periods),
            },
        },
        currentUser: { quarterlyPeriodModules: [] },
    } as unknown as AppContextState;
    const moduleAccess: ModuleAccess = {
        ...defaultModuleContextState.currentModuleAccess,
        moduleId: `id-${moduleName}`,
        moduleName,
        startPeriod: 2022,
    };
    const orgUnitContext = {
        ...defaultOrgUnitContextState,
        currentOrgUnitAccess: { ...defaultOrgUnitContextState.currentOrgUnitAccess, orgUnitId: "ou1" },
    };
    const Probe: React.FC = () => {
        usePopulateDataSubmissionHistory();
        return null;
    };
    const ui = (
        <AppContext.Provider value={appContext}>
            <CurrentOrgUnitContext.Provider value={orgUnitContext}>
                <CurrentModuleContext.Provider
                    value={{ ...defaultModuleContextState, currentModuleAccess: moduleAccess }}
                >
                    <Probe />
                </CurrentModuleContext.Provider>
            </CurrentOrgUnitContext.Provider>
        </AppContext.Provider>
    );
    return { ui, program };
}

const periodsOf = (stored: GlassDataSubmission[]) => stored.map(item => item.period).sort();

describe("History for a country: periods not prepared", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date(2026, 11, 4, 12));
    });
    afterEach(() => vi.useRealTimers());

    it("complete History: nothing is posted and nothing is shown", async () => {
        const { ui, program } = setup("AMC", COUNTRY, ["2025", "2024", "2023", "2022"]);
        render(ui);

        await waitFor(() => expect(program.requests.searches.length).toBeGreaterThan(0));
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(program.requests.posts).toHaveLength(0);
        expect(snackbar.error).not.toHaveBeenCalled();
    });

    it("one period of four missing: zero POSTs, the decision's History message once, no raw text, no loop", async () => {
        const { ui, program } = setup("AMC", COUNTRY, ["2025", "2023", "2022"]);
        render(ui);

        await waitFor(() => expect(snackbar.error).toHaveBeenCalledTimes(1));
        const text = snackbar.error.mock.calls[0]?.[0] as string;
        expect(text).toBe(historyNotPreparedMessage());
        expect(text).not.toMatch(/E1001|E5000|refused|was not saved/);

        // Wait for any further effect run: a loop would show the message again.
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(program.requests.posts).toHaveLength(0);
        expect(snackbar.error).toHaveBeenCalledTimes(1);
        expect(periodsOf(program.stored())).toEqual(["2022", "2023", "2025"]);
    });

    it("several periods missing: one message, zero POSTs, the present period untouched", async () => {
        const { ui, program } = setup("AMC", COUNTRY, ["2025"]);
        render(ui);

        await waitFor(() => expect(snackbar.error).toHaveBeenCalledTimes(1));
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(program.requests.posts).toHaveLength(0);
        expect(snackbar.error).toHaveBeenCalledTimes(1);
        expect(periodsOf(program.stored())).toEqual(["2025"]);
    });

    it("WHO or admin (create allowed): the rule is the same, zero POSTs and the same message", async () => {
        const { ui, program } = setup("AMC", {}, ["2025"]);
        render(ui);

        await waitFor(() => expect(snackbar.error).toHaveBeenCalledTimes(1));
        expect(snackbar.error.mock.calls[0]?.[0]).toBe(historyNotPreparedMessage());
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(program.requests.posts).toHaveLength(0);
        expect(periodsOf(program.stored())).toEqual(["2025"]);
    });

    it("a read that fails is not 'not prepared' and posts nothing", async () => {
        const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
        const { ui, program } = setup("AMC", { searchFails: () => true }, ["2025"]);
        render(ui);

        await new Promise(resolve => setTimeout(resolve, 150));
        expect(program.requests.posts).toHaveLength(0);
        for (const [text] of snackbar.error.mock.calls) expect(text).not.toBe(historyNotPreparedMessage());
        consoleError.mockRestore();
    });

    it("EAR stays governed by the History-range guard: no read, no create, no message", async () => {
        const { ui, program } = setup("EAR", COUNTRY, []);
        render(ui);

        await new Promise(resolve => setTimeout(resolve, 50));
        expect(program.requests.searches).toHaveLength(0);
        expect(program.requests.posts).toHaveLength(0);
        expect(snackbar.error).not.toHaveBeenCalled();
    });
});
