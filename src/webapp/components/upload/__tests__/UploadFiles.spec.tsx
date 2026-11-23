import React, { useEffect } from "react";
import { vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { Future } from "../../../../domain/entities/Future";
import { GlassUploadsStatus } from "../../../../domain/entities/GlassUploads";
import { ImportSummary } from "../../../../domain/entities/data-entry/ImportSummary";
import { AppContext, AppContextState } from "../../../contexts/app-context";
import { CurrentModuleContext, defaultModuleContextState } from "../../../contexts/current-module-context";
import { UploadFiles } from "../UploadFiles";

/*
 * B-05. The upload step (step 1). For EGASP, AMC, Individual and Fungal its Continue is the real import, and it then
 * writes the error list and status of the page's uploads; a large file is instead queued for the upload server. The
 * upload ids came from browser storage, which every tab shares, so these writes could land on another tab's upload.
 */

const snackbar = { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() };

vi.mock("@eyeseetea/d2-ui-components", async importOriginal => ({
    ...(await importOriginal<typeof import("@eyeseetea/d2-ui-components")>()),
    useSnackbar: () => snackbar,
}));

// Choosing and storing a file has its own code; here a chosen file is simply valid.
const ChosenFile: React.FC<{ file: File | null; validate: (valid: boolean) => void }> = ({ file, validate }) => {
    useEffect(() => validate(Boolean(file)), [file, validate]);
    return null;
};
vi.mock("../UploadPrimaryFile", () => ({
    UploadPrimaryFile: (props: { primaryFile: File | null; validate: (valid: boolean) => void }) => (
        <ChosenFile file={props.primaryFile} validate={props.validate} />
    ),
}));
vi.mock("../UploadSecondary", () => ({
    UploadSecondary: (props: { secondaryFile: File | null; validate: (valid: boolean) => void }) => (
        <ChosenFile file={props.secondaryFile} validate={props.validate} />
    ),
}));
vi.mock("../../../hooks/useGlassModule", () => ({
    useGlassModule: () => ({ kind: "loaded", data: { maxNumberOfRowsToSyncUploads: 1000 } }),
}));

const OTHER_TAB_UPLOAD = "upload-other-tab";

const summary = (): ImportSummary => ({
    status: "SUCCESS",
    importCount: { imported: 10, updated: 0, ignored: 0, deleted: 0, total: 10 },
    nonBlockingErrors: [],
    blockingErrors: [],
});

function renderStep(options: {
    moduleName: string;
    primaryFile?: File;
    secondaryFile?: File;
    primaryUploadId?: string;
    secondaryUploadId?: string;
    primaryFileTotalRows?: number;
}) {
    const primaryFile = vi.fn((..._args: unknown[]) => Future.success(summary()));
    const secondaryFile = vi.fn((..._args: unknown[]) => Future.success(summary()));
    const setStatus = vi.fn((_params: { id: string; status: GlassUploadsStatus }) => Future.success(undefined));
    const saveImportSummaryErrorsOfFiles = vi.fn((_params: unknown) => Future.success(undefined));
    const setToAsyncUploads = vi.fn((_primary?: string, _secondary?: string) => Future.success(undefined));
    const changeStep = vi.fn();
    const context = {
        compositionRoot: {
            fileSubmission: { primaryFile, secondaryFile },
            glassUploads: { setStatus, saveImportSummaryErrorsOfFiles, setToAsyncUploads },
        },
        allCountries: [],
    } as unknown as AppContextState;
    const moduleContext = {
        ...defaultModuleContextState,
        currentModuleAccess: { ...defaultModuleContextState.currentModuleAccess, moduleName: options.moduleName },
    };
    const noop = () => {};

    // Another tab stored a file last: browser storage, shared by every tab, holds its id.
    localStorage.setItem("primaryUploadId", OTHER_TAB_UPLOAD);
    localStorage.setItem("secondaryUploadId", OTHER_TAB_UPLOAD);
    render(
        <MemoryRouter>
            <AppContext.Provider value={context}>
                <CurrentModuleContext.Provider value={moduleContext}>
                    <UploadFiles
                        changeStep={changeStep}
                        primaryFile={options.primaryFile ?? null}
                        setPrimaryFile={noop}
                        secondaryFile={options.secondaryFile ?? null}
                        setSecondaryFile={noop}
                        batchId=""
                        setBatchId={noop}
                        setPrimaryFileImportSummary={noop}
                        setSecondaryFileImportSummary={noop}
                        removePrimaryFile={noop}
                        removeSecondaryFile={noop}
                        hasSecondaryFile={Boolean(options.secondaryFile)}
                        setHasSecondaryFile={noop}
                        isLoadingPrimary={false}
                        setIsLoadingPrimary={noop}
                        isLoadingSecondary={false}
                        setIsLoadingSecondary={noop}
                        dataSubmissionId="submission-1"
                        setPrimaryFileTotalRows={noop}
                        primaryFileTotalRows={options.primaryFileTotalRows}
                        setSecondaryFileTotalRows={noop}
                        secondaryFileTotalRows={undefined}
                        primaryUploadId={options.primaryUploadId}
                        secondaryUploadId={options.secondaryUploadId}
                        setPrimaryUploadId={noop}
                        setSecondaryUploadId={noop}
                    />
                </CurrentModuleContext.Provider>
            </AppContext.Provider>
        </MemoryRouter>
    );
    const continueButton = () => screen.getByRole("button", { name: /continue/i });
    return {
        continueButton,
        primaryFile,
        secondaryFile,
        setStatus,
        saveImportSummaryErrorsOfFiles,
        setToAsyncUploads,
        changeStep,
    };
}

describe("UploadFiles: only this page's uploads (B-05)", () => {
    beforeEach(() => {
        snackbar.error.mockReset();
    });
    afterEach(() => localStorage.clear());

    it("EGASP: imports with this page's upload id, then saves its errors and status, never another tab's", async () => {
        const { continueButton, primaryFile, saveImportSummaryErrorsOfFiles, setStatus, changeStep } = renderStep({
            moduleName: "EGASP",
            primaryFile: new File(["x"], "egasp.xlsx"),
            primaryUploadId: "upload-1",
        });

        await userEvent.click(continueButton());

        await waitFor(() => expect(changeStep).toHaveBeenCalledWith(2));
        // Arguments: ..., dry run, event list id, upload id
        expect(primaryFile.mock.calls[0]?.[10]).toBe("upload-1");
        expect(saveImportSummaryErrorsOfFiles).toHaveBeenCalledWith(
            expect.objectContaining({ primaryUploadId: "upload-1" })
        );
        expect(setStatus.mock.calls).toEqual([[{ id: "upload-1", status: "VALIDATED" }]]);
    });

    it("AMC substance file: imports with this page's upload id and sets its status, never another tab's", async () => {
        const { continueButton, secondaryFile, setStatus, changeStep } = renderStep({
            moduleName: "AMC",
            secondaryFile: new File(["x"], "substance.xlsx"),
            secondaryUploadId: "upload-2",
        });

        await userEvent.click(continueButton());

        await waitFor(() => expect(changeStep).toHaveBeenCalledWith(2));
        expect(secondaryFile.mock.calls[0]?.[10]).toBe("upload-2");
        expect(setStatus.mock.calls).toEqual([[{ id: "upload-2", status: "IMPORTED" }]]);
    });

    it("AMR - Individual large file: queues this page's upload for the upload server, not another tab's", async () => {
        const { continueButton, setToAsyncUploads, primaryFile } = renderStep({
            moduleName: "AMR - Individual",
            primaryFile: new File(["x"], "individual.csv"),
            primaryUploadId: "upload-1",
            primaryFileTotalRows: 5000,
        });

        await userEvent.click(continueButton());

        await waitFor(() => expect(setToAsyncUploads).toHaveBeenCalled());
        expect(setToAsyncUploads).toHaveBeenCalledWith("upload-1", undefined);
        expect(primaryFile).not.toHaveBeenCalled();
    });

    it("refuses, and writes nothing, when the page has a file but not its upload id, even with another tab's stored", async () => {
        const { continueButton, primaryFile, setStatus, saveImportSummaryErrorsOfFiles, changeStep } = renderStep({
            moduleName: "EGASP",
            primaryFile: new File(["x"], "egasp.xlsx"),
        });

        await userEvent.click(continueButton());

        await waitFor(() =>
            expect(snackbar.error).toHaveBeenCalledWith(
                expect.stringMatching(/could not be started.*reload the page.*delete it from the list of uploads/)
            )
        );
        expect(primaryFile).not.toHaveBeenCalled();
        expect(saveImportSummaryErrorsOfFiles).not.toHaveBeenCalled();
        expect(setStatus).not.toHaveBeenCalled();
        expect(changeStep).not.toHaveBeenCalled();
    });
});
