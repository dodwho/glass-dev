import { useState } from "react";
import { vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Future, FutureData } from "../../../../domain/entities/Future";
import { GlassUploadsStatus } from "../../../../domain/entities/GlassUploads";
import { ImportSummary } from "../../../../domain/entities/data-entry/ImportSummary";
import { AppContext, AppContextState } from "../../../contexts/app-context";
import { CurrentModuleContext, defaultModuleContextState } from "../../../contexts/current-module-context";
import { ConsistencyChecks } from "../ConsistencyChecks";

/*
 * The consistency checks step (step 2) of an AMR aggregate upload. It shows the dry-run result; its Continue imports
 * the file for real and marks the upload VALIDATED (no errors) or IMPORTED (errors DHIS2 found after saving). The upload
 * is marked IMPORTED before the real import starts, so an import that stops part-way never leaves stored data behind an
 * upload that says UPLOADED (Norway 2024 on PROD).
 */

const snackbar = { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() };

vi.mock("@eyeseetea/d2-ui-components", async importOriginal => ({
    ...(await importOriginal<typeof import("@eyeseetea/d2-ui-components")>()),
    useSnackbar: () => snackbar,
}));

const summary = (overrides: Partial<ImportSummary> = {}): ImportSummary => ({
    status: "SUCCESS",
    importCount: { imported: 10, updated: 0, ignored: 0, deleted: 0, total: 10 },
    nonBlockingErrors: [],
    blockingErrors: [],
    ...overrides,
});

const blockingError = { error: "Validation rule 'R1' violated", count: 2, lines: [3, 7] };

type Options = {
    dryRunSummary: ImportSummary;
    secondaryDryRunSummary?: ImportSummary;
    realImport?: FutureData<ImportSummary>;
    /** With a SAMPLE file: what its real import reports. */
    secondaryRealImport?: ImportSummary;
    setStatusFails?: boolean;
    /** The dataset saved on the upload records (the screen shows DS1). */
    recordBatchId?: string;
    isRunningCalculation?: boolean;
    /** AMR - Individual: a SAMPLE file alone, imported into the AMR aggregate SAMPLE data set. */
    sampleOnly?: { realImport: FutureData<ImportSummary>; withoutUploadId?: boolean };
    /** The page has the RIS file but not its upload id. */
    withoutRisUploadId?: boolean;
    /** AMC: the step runs the consumption calculation on the product upload. */
    amc?: boolean;
};

/** Another tab stored a file last: browser storage, shared by every tab, holds its id. */
const OTHER_TAB_UPLOAD = "upload-other-tab";

function renderStep(options: Options) {
    const {
        dryRunSummary,
        secondaryDryRunSummary,
        realImport = Future.success<ImportSummary, string>(summary()),
        secondaryRealImport,
        setStatusFails = false,
        recordBatchId = "DS1",
        isRunningCalculation = false,
        sampleOnly,
        withoutRisUploadId = false,
        amc = false,
    } = options;
    /** What happened, in order: "import-sample", "delete-sample", "save-errors" and "status:<upload>:<status>". */
    const events: string[] = [];
    const primaryFile = vi.fn((..._args: unknown[]) => realImport);
    const setStatus = vi.fn((params: { id: string; status: GlassUploadsStatus }) => {
        events.push(`status:${params.id}:${params.status}`);
        return setStatusFails ? Future.error<string, void>("network error") : Future.success<void, string>(undefined);
    });
    const saveImportSummaryErrorsOfFiles = vi.fn((_params: unknown) => {
        events.push("save-errors");
        return Future.success(undefined);
    });
    const deletePrimaryFile = vi.fn((..._args: unknown[]) => Future.success<ImportSummary, string>(summary()));
    const deleteSecondaryFile = vi.fn((..._args: unknown[]) => {
        events.push("delete-sample");
        return Future.success<ImportSummary, string>(summary());
    });
    const changeStep = vi.fn();
    const secondaryFile = vi.fn((..._args: unknown[]) => {
        events.push("import-sample");
        return sampleOnly ? sampleOnly.realImport : Future.success(secondaryRealImport);
    });
    const consumptionDataProductLevel = vi.fn((..._args: unknown[]) => Future.success(summary()));
    const context = {
        compositionRoot: {
            calculations: { consumptionDataProductLevel },
            fileSubmission: {
                primaryFile,
                secondaryFile,
                deletePrimaryFile,
                deleteSecondaryFile,
            },
            glassUploads: {
                setStatus,
                saveImportSummaryErrorsOfFiles,
                getById: (id: string) =>
                    Future.success({ id, status: "IMPORTED", batchId: recordBatchId, fileName: "ris.csv" }),
            },
            glassModules: { getByName: () => Future.success({ name: "AMR" }) },
        },
        allCountries: [],
    } as unknown as AppContextState;
    const moduleContext = {
        ...defaultModuleContextState,
        currentModuleAccess: {
            ...defaultModuleContextState.currentModuleAccess,
            moduleId: "AVnpk4xiXGG",
            moduleName: amc ? "AMC" : sampleOnly ? "AMR - Individual" : "AMR",
        },
    };

    const Step = () => {
        const [primarySummary, setPrimarySummary] = useState<ImportSummary | undefined>(dryRunSummary);
        const [secondarySummary, setSecondarySummary] = useState<ImportSummary | undefined>(secondaryDryRunSummary);
        return (
            <ConsistencyChecks
                changeStep={changeStep}
                batchId="DS1"
                primaryFile={sampleOnly ? null : new File(["x"], "ris.csv")}
                secondaryFile={secondaryRealImport || sampleOnly ? new File(["x"], "sample.csv") : null}
                primaryFileImportSummary={primarySummary}
                secondaryFileImportSummary={secondarySummary}
                setPrimaryFileImportSummary={setPrimarySummary}
                setSecondaryFileImportSummary={setSecondarySummary}
                isRunningCalculation={isRunningCalculation}
                setIsRunningCalculation={() => {}}
                primaryUploadId={sampleOnly || withoutRisUploadId ? undefined : "upload-1"}
                secondaryUploadId={
                    secondaryRealImport || (sampleOnly && !sampleOnly.withoutUploadId) ? "upload-2" : undefined
                }
            />
        );
    };

    localStorage.setItem("primaryUploadId", OTHER_TAB_UPLOAD);
    localStorage.setItem("secondaryUploadId", OTHER_TAB_UPLOAD);
    render(
        <AppContext.Provider value={context}>
            <CurrentModuleContext.Provider value={moduleContext}>
                <Step />
            </CurrentModuleContext.Provider>
        </AppContext.Provider>
    );
    const continueButton = () => screen.getByRole("button", { name: /continue/i });
    return {
        continueButton,
        primaryFile,
        secondaryFile,
        consumptionDataProductLevel,
        setStatus,
        saveImportSummaryErrorsOfFiles,
        deletePrimaryFile,
        deleteSecondaryFile,
        changeStep,
        events,
    };
}

describe("ConsistencyChecks (consistency checks step)", () => {
    beforeEach(() => {
        snackbar.error.mockReset();
    });

    it("shows the blocking errors of the dry run and does not let the import go on", () => {
        const { continueButton, primaryFile } = renderStep({
            dryRunSummary: summary({ status: "ERROR", blockingErrors: [blockingError] }),
        });

        expect(screen.getByText("Validation rule 'R1' violated")).toBeTruthy();
        expect(continueButton().hasAttribute("disabled")).toBe(true);
        expect(primaryFile).not.toHaveBeenCalled();
    });

    // AMC: going back to this step while the calculation runs and clicking Continue again stored every calculated record
    // twice.
    it("does not let Continue start anything while a calculation is still running", () => {
        const { continueButton } = renderStep({ dryRunSummary: summary(), isRunningCalculation: true });

        expect(continueButton().hasAttribute("disabled")).toBe(true);
    });

    it("imports the file for real and marks the upload VALIDATED when DHIS2 reports no error", async () => {
        const { continueButton, primaryFile, setStatus, changeStep } = renderStep({ dryRunSummary: summary() });

        await userEvent.click(continueButton());

        await waitFor(() => expect(changeStep).toHaveBeenCalledWith(3));
        expect(primaryFile).toHaveBeenCalledTimes(1);
        // Arguments: module, file, batch, period, action, org unit id, name, code, dry run, ...
        expect(primaryFile.mock.calls[0]?.[0]).toBe("AMR");
        expect(primaryFile.mock.calls[0]?.[4]).toBe("CREATE_AND_UPDATE");
        expect(primaryFile.mock.calls[0]?.[8]).toBe(false);
        expect(setStatus).toHaveBeenCalledWith({ id: "upload-1", status: "VALIDATED" });
    });

    it("marks the upload IMPORTED, and saves the errors with it, when DHIS2 reports errors after saving", async () => {
        const { continueButton, setStatus, saveImportSummaryErrorsOfFiles, changeStep } = renderStep({
            dryRunSummary: summary(),
            realImport: Future.success(summary({ status: "ERROR", blockingErrors: [blockingError] })),
        });

        await userEvent.click(continueButton());

        await waitFor(() => expect(changeStep).toHaveBeenCalledWith(3));
        expect(setStatus).toHaveBeenCalledWith({ id: "upload-1", status: "IMPORTED" });
        expect(saveImportSummaryErrorsOfFiles).toHaveBeenCalledWith(
            expect.objectContaining({
                primaryUploadId: "upload-1",
                primaryImportSummaryErrors: { nonBlockingErrors: [], blockingErrors: [blockingError] },
            })
        );
    });

    // RIS and SAMPLE are one batch: the app used to judge only the RIS file, so a SAMPLE file with errors was completed.
    it("keeps both uploads IMPORTED when only the SAMPLE import reports errors", async () => {
        const { continueButton, setStatus, changeStep } = renderStep({
            dryRunSummary: summary(),
            secondaryRealImport: summary({ status: "ERROR", blockingErrors: [blockingError] }),
        });

        await userEvent.click(continueButton());

        await waitFor(() => expect(changeStep).toHaveBeenCalledWith(3));
        expect(setStatus).not.toHaveBeenCalledWith(expect.objectContaining({ status: "VALIDATED" }));
        expect(setStatus).toHaveBeenCalledWith({ id: "upload-1", status: "IMPORTED" });
        expect(setStatus).toHaveBeenCalledWith({ id: "upload-2", status: "IMPORTED" });
    });

    // UK 2024: the dataset was changed on screen after the file was chosen, its save to the upload failed unnoticed, and
    // the file was written under another dataset than the upload list shows.
    it("does not start the import, and writes nothing, when the upload record names another dataset", async () => {
        const { continueButton, primaryFile, setStatus, changeStep } = renderStep({
            dryRunSummary: summary(),
            recordBatchId: "DS2",
        });

        await userEvent.click(continueButton());

        await waitFor(() => expect(screen.getByText(/could not be confirmed.*saved as DS2, chosen DS1/)).toBeTruthy());
        expect(primaryFile).not.toHaveBeenCalled();
        expect(setStatus).not.toHaveBeenCalled();
        expect(changeStep).not.toHaveBeenCalled();
    });

    it("removes what the import wrote, keeps the upload IMPORTED and stays on the step when the import fails", async () => {
        const { continueButton, setStatus, deletePrimaryFile, changeStep } = renderStep({
            dryRunSummary: summary(),
            realImport: Future.error<string, ImportSummary>("DHIS2 could not be reached"),
        });

        await userEvent.click(continueButton());

        // The message says what to do and carries DHIS2's reason.
        await waitFor(() =>
            expect(screen.getByText(/some data may have been saved.*\(DHIS2 could not be reached\)/)).toBeTruthy()
        );
        expect(deletePrimaryFile).toHaveBeenCalledTimes(1);
        // IMPORTED before the import, and never set back: DHIS2 can still write the import after the app gave up
        expect(setStatus.mock.calls.map(([params]) => params)).toEqual([{ id: "upload-1", status: "IMPORTED" }]);
        expect(changeStep).not.toHaveBeenCalled();
    });

    it("does not start the import when the upload cannot be marked IMPORTED, and stays on the step", async () => {
        const { continueButton, primaryFile, changeStep } = renderStep({
            dryRunSummary: summary(),
            setStatusFails: true,
        });

        await userEvent.click(continueButton());

        // The message carries DHIS2's reason.
        await waitFor(() => expect(screen.getByText(/nothing was saved.*\(network error\)/)).toBeTruthy());
        expect(primaryFile).not.toHaveBeenCalled();
        expect(changeStep).not.toHaveBeenCalled();
    });

    // Users used to see only the open tab (RIS) and had to click SAMPLE to find out that it had errors.
    it("tells the user on the RIS tab that the SAMPLE file has errors, and shows them when asked", async () => {
        renderStep({
            dryRunSummary: summary(),
            secondaryDryRunSummary: summary({ status: "ERROR", blockingErrors: [blockingError] }),
        });

        expect(screen.getByText(/The SAMPLE file has errors/)).toBeTruthy();
        expect(screen.queryByText("Validation rule 'R1' violated")).toBeNull();

        await userEvent.click(screen.getByRole("button", { name: "Show the SAMPLE file errors" }));

        expect(screen.getByText("Validation rule 'R1' violated")).toBeTruthy();
        expect(screen.queryByText(/The SAMPLE file has errors/)).toBeNull();
    });

    it("shows no notice when the open tab is the one with the errors", () => {
        renderStep({
            dryRunSummary: summary({ status: "ERROR", blockingErrors: [blockingError] }),
            secondaryDryRunSummary: summary(),
        });

        expect(screen.getByText("Validation rule 'R1' violated")).toBeTruthy();
        expect(screen.queryByText(/file has errors/)).toBeNull();
    });
});

/*
 * AMR - Individual uploads a SAMPLE file alone. It is stored in the AMR aggregate SAMPLE data set, so the same rule
 * applies as for the AMR aggregate import above: the upload must say IMPORTED before the first value is written, or a
 * stopped import leaves values that no delete removes (3A-04).
 */
describe("ConsistencyChecks: only this page's uploads (B-05)", () => {
    beforeEach(() => {
        snackbar.error.mockReset();
    });
    afterEach(() => localStorage.clear());

    it("imports, saves the errors and sets the status of this page's RIS and SAMPLE uploads, never another tab's", async () => {
        const { continueButton, primaryFile, secondaryFile, saveImportSummaryErrorsOfFiles, changeStep, events } =
            renderStep({ dryRunSummary: summary(), secondaryRealImport: summary() });

        await userEvent.click(continueButton());

        await waitFor(() => expect(changeStep).toHaveBeenCalledWith(3));
        // Arguments: ..., dry run, event list id, upload id
        expect(primaryFile.mock.calls[0]?.[10]).toBe("upload-1");
        expect(secondaryFile.mock.calls[0]?.[10]).toBe("upload-2");
        expect(saveImportSummaryErrorsOfFiles).toHaveBeenCalledWith(
            expect.objectContaining({ primaryUploadId: "upload-1", secondaryUploadId: "upload-2" })
        );
        expect(events).toContain("status:upload-1:VALIDATED");
        expect(events).toContain("status:upload-2:VALIDATED");
        expect(events.filter(event => event.includes(OTHER_TAB_UPLOAD))).toEqual([]);
    });

    it("refuses, and writes nothing, when the page has no RIS upload id, even with another tab's id stored", async () => {
        const { continueButton, primaryFile, setStatus, changeStep } = renderStep({
            dryRunSummary: summary(),
            withoutRisUploadId: true,
        });

        await userEvent.click(continueButton());

        await waitFor(() =>
            expect(snackbar.error).toHaveBeenCalledWith(
                expect.stringMatching(/could not be started.*reload the page.*delete it from the list of uploads/)
            )
        );
        expect(primaryFile).not.toHaveBeenCalled();
        expect(setStatus).not.toHaveBeenCalled();
        expect(changeStep).not.toHaveBeenCalled();
    });

    it("AMC: runs the consumption calculation on this page's product upload and sets its status", async () => {
        const { continueButton, consumptionDataProductLevel, setStatus } = renderStep({
            dryRunSummary: summary(),
            amc: true,
        });

        await userEvent.click(continueButton());

        await waitFor(() => expect(setStatus).toHaveBeenCalled());
        expect(consumptionDataProductLevel.mock.calls[0]?.[3]).toBe("upload-1");
        expect(setStatus.mock.calls).toEqual([[{ id: "upload-1", status: "VALIDATED" }]]);
    });
});

describe("ConsistencyChecks (AMR - Individual SAMPLE file)", () => {
    beforeEach(() => {
        snackbar.error.mockReset();
    });

    it("imports the SAMPLE file and marks the upload VALIDATED when DHIS2 reports no error", async () => {
        const { continueButton, changeStep, events } = renderStep({
            dryRunSummary: summary(),
            sampleOnly: { realImport: Future.success(summary()) },
        });

        await userEvent.click(continueButton());

        await waitFor(() => expect(changeStep).toHaveBeenCalledWith(3));
        expect(events).toContain("import-sample");
        expect(events[events.length - 1]).toBe("status:upload-2:VALIDATED");
    });

    // 3A-04: before this, the upload was marked only after the import (events: import-sample, save-errors, VALIDATED).
    it("marks the upload IMPORTED before the SAMPLE import starts, and VALIDATED after it", async () => {
        const { continueButton, changeStep, events } = renderStep({
            dryRunSummary: summary(),
            sampleOnly: { realImport: Future.success(summary()) },
        });

        await userEvent.click(continueButton());

        await waitFor(() => expect(changeStep).toHaveBeenCalledWith(3));
        expect(events).toEqual([
            "status:upload-2:IMPORTED",
            "import-sample",
            "save-errors",
            "status:upload-2:VALIDATED",
        ]);
    });

    it("marks the upload IMPORTED and stays on the step when DHIS2 reports errors after saving", async () => {
        const { continueButton, changeStep, events } = renderStep({
            dryRunSummary: summary(),
            sampleOnly: { realImport: Future.success(summary({ status: "ERROR", blockingErrors: [blockingError] })) },
        });

        await userEvent.click(continueButton());

        await waitFor(() => expect(events).toContain("status:upload-2:IMPORTED"));
        expect(events).not.toContain("status:upload-2:VALIDATED");
        expect(changeStep).not.toHaveBeenCalled();
    });

    // Not part of 3A-04, but on the same lines: the error list used to be saved on an upload with the empty id "" (the
    // repository answers "Upload does not exist"), and together with the status write, which would lose one of the two.
    it("saves the error list on the SAMPLE upload, before it writes the final status", async () => {
        const { continueButton, saveImportSummaryErrorsOfFiles, events } = renderStep({
            dryRunSummary: summary(),
            sampleOnly: { realImport: Future.success(summary({ status: "ERROR", blockingErrors: [blockingError] })) },
        });

        await userEvent.click(continueButton());

        await waitFor(() => expect(events).toContain("status:upload-2:IMPORTED"));
        expect(saveImportSummaryErrorsOfFiles).toHaveBeenCalledWith(
            expect.objectContaining({
                primaryUploadId: "upload-2",
                primaryImportSummaryErrors: { nonBlockingErrors: [], blockingErrors: [blockingError] },
            })
        );
        // The first IMPORTED is the one written before the import started.
        expect(events).toEqual([
            "status:upload-2:IMPORTED",
            "import-sample",
            "save-errors",
            "status:upload-2:IMPORTED",
        ]);
    });

    // With one file there are no tabs, so the screen shows the first summary: the errors of the real import used to go
    // to the hidden one, while Continue stayed disabled by them.
    it("shows the errors DHIS2 reported for the SAMPLE file after saving", async () => {
        const { continueButton } = renderStep({
            dryRunSummary: summary(),
            sampleOnly: { realImport: Future.success(summary({ status: "ERROR", blockingErrors: [blockingError] })) },
        });

        await userEvent.click(continueButton());

        await waitFor(() => expect(screen.getByText("Validation rule 'R1' violated")).toBeTruthy());
    });

    // A failed call can end in raw HTTP or JavaScript text; the user is told what to do, never shown that text.
    it.each([
        ["an HTTP error", "Request failed with status code 500"],
        ["a browser network error", "TypeError: Failed to fetch"],
        ["a stack trace", "TypeError: x is not a function\n    at importValues (webpack-internal:///./src/a.ts:12:5)"],
    ])("does not show %s to the user when the import fails", async (_name, rawError) => {
        const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
        renderStep({ dryRunSummary: summary(), realImport: Future.error<string, ImportSummary>(rawError) });

        await userEvent.click(screen.getByRole("button", { name: /continue/i }));

        await waitFor(() => expect(screen.getByText(/some data may have been saved/)).toBeTruthy());
        expect(document.body.textContent).not.toMatch(/status code 500|Failed to fetch|TypeError|webpack|\bat \w+/);
        // The raw text is kept for the developer console
        expect(consoleError.mock.calls.flat().join(" ")).toContain(rawError);
        consoleError.mockRestore();
    });

    it("removes what the SAMPLE import wrote, keeps the upload IMPORTED and says so when the import fails", async () => {
        const { continueButton, deleteSecondaryFile, changeStep, events } = renderStep({
            dryRunSummary: summary(),
            sampleOnly: { realImport: Future.error<string, ImportSummary>("DHIS2 could not be reached") },
        });

        await userEvent.click(continueButton());

        await waitFor(() =>
            expect(screen.getByText(/some data may have been saved.*\(DHIS2 could not be reached\)/)).toBeTruthy()
        );
        expect(deleteSecondaryFile).toHaveBeenCalledTimes(1);
        // IMPORTED before the import, and never set back: DHIS2 can still write the import after the app gave up
        expect(events).toEqual(["status:upload-2:IMPORTED", "import-sample", "delete-sample"]);
        expect(changeStep).not.toHaveBeenCalled();
    });

    it("does not start the import when the upload cannot be marked IMPORTED", async () => {
        const { continueButton, changeStep, events } = renderStep({
            dryRunSummary: summary(),
            setStatusFails: true,
            sampleOnly: { realImport: Future.success(summary()) },
        });

        await userEvent.click(continueButton());

        await waitFor(() => expect(screen.getByText(/nothing was saved.*\(network error\)/)).toBeTruthy());
        expect(events).toEqual(["status:upload-2:IMPORTED"]);
        expect(changeStep).not.toHaveBeenCalled();
    });

    it("does not start the import, and says so, when the browser has lost the SAMPLE upload id", async () => {
        const { continueButton, changeStep, events } = renderStep({
            dryRunSummary: summary(),
            sampleOnly: { realImport: Future.success(summary()), withoutUploadId: true },
        });

        await userEvent.click(continueButton());

        await waitFor(() =>
            expect(snackbar.error).toHaveBeenCalledWith(
                expect.stringMatching(/could not be started.*reload the page.*delete it from the list of uploads/)
            )
        );
        expect(events).toEqual([]);
        expect(changeStep).not.toHaveBeenCalled();
    });

    // 3B-18: closing the tab while the import runs stops it half-way.
    it("asks the browser to confirm leaving while the SAMPLE import runs, and stops asking when it has ended", async () => {
        const wouldAsk = () => {
            const event = new Event("beforeunload", { cancelable: true });
            window.dispatchEvent(event);
            return event.defaultPrevented;
        };
        let finish: (value: ImportSummary) => void = () => {};
        const running = Future.fromComputation<string, ImportSummary>(resolve => {
            finish = resolve;
            return () => {};
        });
        const { continueButton, changeStep } = renderStep({
            dryRunSummary: summary(),
            sampleOnly: { realImport: running },
        });
        expect(wouldAsk()).toBe(false);

        await userEvent.click(continueButton());

        await waitFor(() => expect(wouldAsk()).toBe(true));
        finish(summary());
        await waitFor(() => expect(changeStep).toHaveBeenCalledWith(3));
        expect(wouldAsk()).toBe(false);
    });

    it("does not leave the loading screen up after a failed SAMPLE import", async () => {
        const { continueButton } = renderStep({
            dryRunSummary: summary(),
            sampleOnly: { realImport: Future.error<string, ImportSummary>("DHIS2 could not be reached") },
        });

        await userEvent.click(continueButton());

        await waitFor(() => expect(screen.getByText(/\(DHIS2 could not be reached\)/)).toBeTruthy());
        // MUI keeps a closed backdrop mounted and fades it out: opacity 0 at once, visibility hidden after the fade.
        const backdrop = screen.getByText("Importing data and applying validation rules").closest(".MuiBackdrop-root");
        expect(backdrop?.getAttribute("style")).toContain("opacity: 0");
    });
});
