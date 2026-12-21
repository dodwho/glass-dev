import React, { useEffect } from "react";
import { vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route } from "react-router-dom";
import { Future, FutureData } from "../../../../domain/entities/Future";
import { GlassUploadsStatus } from "../../../../domain/entities/GlassUploads";
import { GlassAsyncUpload } from "../../../../domain/entities/GlassAsyncUploads";
import { ImportSummary } from "../../../../domain/entities/data-entry/ImportSummary";
import { GlassAsyncUploadsRepository } from "../../../../domain/repositories/GlassAsyncUploadsRepository";
import { GlassUploadsRepository } from "../../../../domain/repositories/GlassUploadsRepository";
import { SetAsyncUploadsUseCase, UPLOAD_NOT_QUEUED_ERROR } from "../../../../domain/usecases/SetAsyncUploadsUseCase";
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
    setToAsyncUploads?: (primary?: string, secondary?: string) => FutureData<void>;
    /** The status write after a good import fails with this error. */
    setStatusError?: string;
}) {
    const primaryFile = vi.fn((..._args: unknown[]) => Future.success(summary()));
    const secondaryFile = vi.fn((..._args: unknown[]) => Future.success(summary()));
    const setStatus = vi.fn((_params: { id: string; status: GlassUploadsStatus }) =>
        options.setStatusError
            ? Future.error<string, void>(options.setStatusError)
            : Future.success<void, string>(undefined)
    );
    const saveImportSummaryErrorsOfFiles = vi.fn((_params: unknown) => Future.success(undefined));
    const setToAsyncUploads = vi.fn(
        options.setToAsyncUploads ??
            ((_primary?: string, _secondary?: string) => Future.success<void, string>(undefined))
    );
    const visited: string[] = [];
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
            <Route
                path="*"
                render={({ location }) => {
                    visited.push(location.pathname);
                    return null;
                }}
            />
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
    // The import backdrop stays in the page when closed, hidden by the visibility style.
    const isImportLoadingShown = () => getComputedStyle(screen.getByText("Importing data,")).visibility !== "hidden";
    return {
        isImportLoadingShown,
        visited,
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

    describe("AMR - Individual large file: loading while the queue save is confirmed", () => {
        const asyncStep = (setToAsyncUploads: (primary?: string, secondary?: string) => FutureData<void>) =>
            renderStep({
                moduleName: "AMR - Individual",
                primaryFile: new File(["x"], "individual.csv"),
                primaryUploadId: "upload-1",
                primaryFileTotalRows: 5000,
                setToAsyncUploads,
            });

        // A queue save that finishes only when the test says so.
        const pendingQueueSave = () => {
            const settle: { success: () => void; fail: (error: string) => void } = {
                success: () => {},
                fail: () => {},
            };
            const queueSave = () =>
                Future.fromComputation<string, void>((resolve, reject) => {
                    settle.success = () => resolve(undefined);
                    settle.fail = reject;
                    return () => {};
                });
            return { settle, queueSave };
        };

        const queueRepository = (options: { lostSaves?: number; saveError?: string; readError?: string }) => {
            const queue: GlassAsyncUpload[] = [];
            let saves = 0;
            const glassAsyncUploadsRepository = {
                setAsyncUploadById: (primary?: string) => {
                    saves++;
                    if (options.saveError) return Future.error<string, void>(options.saveError);
                    if (saves > (options.lostSaves ?? 0)) {
                        queue.push({ uploadId: primary ?? "", type: "primary", attempts: 0, status: "PENDING" });
                    }
                    return Future.success<void, string>(undefined);
                },
                getAsyncUploads: () =>
                    options.readError
                        ? Future.error<string, GlassAsyncUpload[]>(options.readError)
                        : Future.success<GlassAsyncUpload[], string>([...queue]),
            } as unknown as GlassAsyncUploadsRepository;
            const useCase = new SetAsyncUploadsUseCase(
                { glassAsyncUploadsRepository, glassUploadsRepository: {} as GlassUploadsRepository },
                0
            );
            return (primary?: string, secondary?: string) => useCase.execute(primary, secondary);
        };

        beforeEach(() => {
            snackbar.info.mockReset();
            vi.spyOn(console, "warn").mockImplementation(() => {});
            vi.spyOn(console, "error").mockImplementation(() => {});
        });
        afterEach(() => vi.restoreAllMocks());

        it("shows loading before the queue save is confirmed, and a second Continue starts no second request", async () => {
            const { settle, queueSave } = pendingQueueSave();
            const { continueButton, setToAsyncUploads, isImportLoadingShown } = asyncStep(queueSave);
            expect(isImportLoadingShown()).toBe(false);

            await userEvent.click(continueButton());

            await waitFor(() => expect(isImportLoadingShown()).toBe(true));
            // The backdrop sits over the page, so the user's next click lands on it, not on Continue; even a click
            // on the button itself must not start a second queue request while loading.
            fireEvent.click(continueButton());
            expect(setToAsyncUploads).toHaveBeenCalledTimes(1);
            settle.success();
        });

        it.each([UPLOAD_NOT_QUEUED_ERROR, "write failed", "read failed"])(
            "loading is on when the queue save fails with %j, then cleared",
            async error => {
                const { settle, queueSave } = pendingQueueSave();
                const { continueButton, isImportLoadingShown } = asyncStep(queueSave);

                await userEvent.click(continueButton());
                await waitFor(() => expect(isImportLoadingShown()).toBe(true));
                settle.fail(error);

                await waitFor(() => expect(snackbar.error).toHaveBeenCalledWith(expect.stringContaining(error)));
                await waitFor(() => expect(isImportLoadingShown()).toBe(false));
                expect(snackbar.info).not.toHaveBeenCalled();
            }
        );

        it("on success: one message, one navigation, loading cleared", async () => {
            const { settle, queueSave } = pendingQueueSave();
            const { continueButton, isImportLoadingShown, visited } = asyncStep(queueSave);

            await userEvent.click(continueButton());
            await waitFor(() => expect(isImportLoadingShown()).toBe(true));
            settle.success();

            await waitFor(() => expect(isImportLoadingShown()).toBe(false));
            expect(snackbar.info.mock.calls).toEqual([
                [
                    "File marked to be uploaded asynchronously. It is not imported yet: the server imports it in the background. You can leave this page; the Status column shows how far it is.",
                ],
            ]);
            expect(visited.filter(path => path === "/current-data-submission")).toHaveLength(1);
            expect(snackbar.error).not.toHaveBeenCalled();
        });

        it("with the real use case, the entry lost once and saved again: loading ends, one success", async () => {
            const { continueButton, isImportLoadingShown, visited } = asyncStep(queueRepository({ lostSaves: 1 }));

            await userEvent.click(continueButton());

            await waitFor(() => expect(snackbar.info).toHaveBeenCalledTimes(1));
            await waitFor(() => expect(isImportLoadingShown()).toBe(false));
            expect(visited.filter(path => path === "/current-data-submission")).toHaveLength(1);
            expect(snackbar.error).not.toHaveBeenCalled();
        });

        it("after the third lost save: loading cleared, the not-queued message, no success, no navigation", async () => {
            const { continueButton, isImportLoadingShown, visited } = asyncStep(queueRepository({ lostSaves: 3 }));

            await userEvent.click(continueButton());

            await waitFor(() =>
                expect(snackbar.error).toHaveBeenCalledWith(expect.stringContaining(UPLOAD_NOT_QUEUED_ERROR))
            );
            expect(snackbar.error).toHaveBeenCalledTimes(1);
            await waitFor(() => expect(isImportLoadingShown()).toBe(false));
            expect(snackbar.info).not.toHaveBeenCalled();
            expect(visited.filter(path => path === "/current-data-submission")).toHaveLength(0);
            // Continue is available again.
            expect((continueButton() as HTMLButtonElement).disabled).toBe(false);
        });

        it("queue write error: loading cleared, error shown, no success", async () => {
            const { continueButton, isImportLoadingShown } = asyncStep(queueRepository({ saveError: "write failed" }));

            await userEvent.click(continueButton());

            await waitFor(() => expect(snackbar.error).toHaveBeenCalledWith(expect.stringContaining("write failed")));
            await waitFor(() => expect(isImportLoadingShown()).toBe(false));
            expect(snackbar.info).not.toHaveBeenCalled();
        });

        it("read-back error: loading cleared, error shown, no success", async () => {
            const { continueButton, isImportLoadingShown } = asyncStep(queueRepository({ readError: "read failed" }));

            await userEvent.click(continueButton());

            await waitFor(() => expect(snackbar.error).toHaveBeenCalledWith(expect.stringContaining("read failed")));
            await waitFor(() => expect(isImportLoadingShown()).toBe(false));
            expect(snackbar.info).not.toHaveBeenCalled();
        });
    });
});

// D5 / FM-03 of the 14 Dec recovery review: the data was imported but the status write failed. The page used to go on
// to a clean summary next to a red message, for an upload that could never be completed.
describe("UploadFiles: the status write fails after a good import", () => {
    beforeEach(() => snackbar.error.mockReset());
    afterEach(() => localStorage.clear());

    it.each([
        { moduleName: "EGASP", primary: true },
        { moduleName: "AMC", primary: false },
    ])(
        "$moduleName: stays on this step, says the data was imported and what to do",
        async ({ moduleName, primary }) => {
            const { continueButton, setStatus, changeStep, isImportLoadingShown } = renderStep({
                moduleName,
                ...(primary
                    ? { primaryFile: new File(["x"], "file.xlsx"), primaryUploadId: "upload-1" }
                    : { secondaryFile: new File(["x"], "substance.xlsx"), secondaryUploadId: "upload-1" }),
                setStatusError: "HTTP 500",
            });

            await userEvent.click(continueButton());

            await waitFor(() => expect(snackbar.error).toHaveBeenCalled());
            expect(setStatus).toHaveBeenCalledTimes(1);
            expect(String(snackbar.error.mock.calls[0]?.[0])).toMatch(
                /^The file was imported, but its upload could not be marked as imported.*Do not upload the file again/
            );
            expect(changeStep).not.toHaveBeenCalled();
            expect(isImportLoadingShown()).toBe(false);
        }
    );
});
