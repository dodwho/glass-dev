import { vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Table } from "@material-ui/core";
import OldMuiThemeProvider from "material-ui/styles/MuiThemeProvider";
import muiThemeLegacy from "../../../pages/app/themes/dhis2-legacy.theme";
import { Future } from "../../../../domain/entities/Future";
import { GlassUploadsStatus } from "../../../../domain/entities/GlassUploads";
import { ImportSummary } from "../../../../domain/entities/data-entry/ImportSummary";
import { UploadDeleted } from "../../../../domain/usecases/DeleteDocumentInfoByUploadIdUseCase";
import { UploadsDataItem } from "../../../entities/uploads";
import { AppContext, AppContextState } from "../../../contexts/app-context";
import { CurrentModuleContext, defaultModuleContextState } from "../../../contexts/current-module-context";
import { UploadsTableBody } from "../UploadsTableBody";

/*
 * Deleting an upload from the list of uploads. The loading screen ("Deleting Files") covers the page while the delete
 * runs; it must come down whatever happens, or the user is stuck behind it and has to reload (3B-15).
 */

const snackbar = { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() };

vi.mock("@eyeseetea/d2-ui-components", async importOriginal => ({
    ...(await importOriginal<typeof import("@eyeseetea/d2-ui-components")>()),
    useSnackbar: () => snackbar,
}));
vi.mock("../../../hooks/useStatusDataSubmission", () => ({
    useStatusDataSubmission: () => ({ kind: "loaded", data: { title: "NOT COMPLETED" } }),
}));
const access = vi.hoisted(() => ({ capture: true as boolean | undefined }));
vi.mock("../../../hooks/useGlassCaptureAccess", () => ({ useGlassCaptureAccess: () => access.capture }));
vi.mock("../../../hooks/useGlassUploadsAsyncDeletions", () => ({
    useGlassUploadsAsyncDeletions: () => ({
        asyncDeletions: { kind: "loaded", data: [] },
        setToAsyncDeletions: () => {},
    }),
}));
vi.mock("../../../hooks/useGlassModule", () => ({
    useGlassModule: () => ({ kind: "loaded", data: { name: "module", maxNumberOfRowsToSyncDeletion: 1000 } }),
}));
vi.mock("../Questionnaires", () => ({ useQuestionnaires: () => [undefined] }));

const row = (
    id: string,
    fileType: string,
    status: GlassUploadsStatus,
    correspondingRisUploadId = ""
): UploadsDataItem => ({
    id,
    batchId: "DS1",
    countryCode: "fra",
    fileType,
    fileId: `file-${id}`,
    fileName: `${id}.csv`,
    inputLineNb: 5,
    outputLineNb: 5,
    period: "2024",
    specimens: [],
    status,
    uploadDate: "2024-05-01T10:00:00",
    dataSubmission: "submission",
    module: "module1",
    orgUnit: "ou",
    rows: 5,
    correspondingRisUploadId,
});

const deleted: ImportSummary = {
    status: "SUCCESS",
    importCount: { imported: 0, updated: 0, ignored: 0, deleted: 5, total: 5 },
    nonBlockingErrors: [],
    blockingErrors: [],
};

/** failingRecordDelete: the upload whose record cannot be deleted (the last step of a delete). */
function renderList(options: {
    moduleName: string;
    rows: UploadsDataItem[];
    failingRecordDelete?: string;
    /** The file download that starts a delete waits until release() is called. */
    pauseDownload?: boolean;
    /** Upload id to the statusWarning its record delete returns (deleted, status not reset). */
    statusWarnings?: Record<string, string>;
}) {
    const { moduleName, rows, failingRecordDelete, pauseDownload, statusWarnings = {} } = options;
    let release: () => void = () => {};
    const deleteByUploadId = vi.fn((id: string) =>
        id === failingRecordDelete
            ? Future.error<string, UploadDeleted>("record is locked")
            : Future.success<UploadDeleted, string>({ statusWarning: statusWarnings[id] })
    );
    const download = vi.fn((_fileId: string) => Future.success<Blob, string>(new Blob(["raw file"])));
    const compositionRoot = {
        glassUploads: {
            requestDeletion: () => Future.success(undefined),
            removeAsyncUploadById: () => Future.success(undefined),
            getImportSummaries: () => Future.success({ importSummary: { nonBlockingErrors: [], blockingErrors: [] } }),
        },
        glassDocuments: {
            download,
            downloadAsArrayBuffer: () =>
                pauseDownload
                    ? Future.fromComputation<string, ArrayBuffer>(resolve => {
                          release = () => resolve(new ArrayBuffer(1));
                          return () => {};
                      })
                    : Future.success(new ArrayBuffer(1)),
            deleteByUploadId,
        },
        fileSubmission: {
            deletePrimaryFile: () => Future.success(deleted),
            deleteSecondaryFile: () => Future.success(deleted),
        },
    };
    const refreshUploads = vi.fn();
    // The loading screen uses the legacy material-ui spinner, which needs the legacy theme the app wraps around it.
    render(
        <OldMuiThemeProvider muiTheme={muiThemeLegacy}>
            <AppContext.Provider
                value={{ compositionRoot, currentUser: { id: "u", username: "user" } } as unknown as AppContextState}
            >
                <CurrentModuleContext.Provider
                    value={{
                        ...defaultModuleContextState,
                        currentModuleAccess: { ...defaultModuleContextState.currentModuleAccess, moduleName },
                    }}
                >
                    <Table>
                        <UploadsTableBody
                            rows={rows}
                            allUploads={[]}
                            refreshUploads={refreshUploads}
                            refreshAsyncUploads={() => {}}
                            asyncUploads={[]}
                        />
                    </Table>
                </CurrentModuleContext.Provider>
            </AppContext.Provider>
        </OldMuiThemeProvider>
    );
    return { deleteByUploadId, download, refreshUploads, release: () => release() };
}

async function deleteUpload(fileName: string) {
    const uploadRow = screen.getByText(fileName).closest("tr") as HTMLElement;
    // The delete button holds only an icon; the file name button holds text.
    const deleteButton = Array.from(uploadRow.querySelectorAll("button")).find(button => !button.textContent);
    await userEvent.click(deleteButton as HTMLElement);
    // The dialog's only text box (its label has no id, so it is not linked to the input).
    await userEvent.type(screen.getByRole("textbox"), "Wrong file");
    await userEvent.click(screen.getByRole("button", { name: "Ok" }));
}

/** MUI keeps a closed Backdrop mounted and fades it out: opacity 0 at once, visibility hidden after the fade. */
function isLoadingScreenShown() {
    const backdrop = screen.getByText("Deleting Files").closest(".MuiBackdrop-root");
    return !!backdrop?.getAttribute("style")?.includes("opacity: 1");
}

// Each test renders the whole table and clicks through the delete dialog: 5.26 s once under full-suite load (10 Nov).
describe("UploadsTableBody delete", { timeout: 20_000 }, () => {
    beforeEach(() => vi.clearAllMocks());

    it("takes the loading screen down once the upload is deleted", async () => {
        const { deleteByUploadId, refreshUploads } = renderList({
            moduleName: "AMR",
            rows: [row("ris-1", "RIS", "IMPORTED"), row("sample-1", "SAMPLE", "IMPORTED", "ris-1")],
        });

        await deleteUpload("ris-1.csv");

        await waitFor(() => expect(deleteByUploadId).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(refreshUploads).toHaveBeenCalled());
        expect(isLoadingScreenShown()).toBe(false);
    });

    // 3B-18: closing the tab while a delete runs stops it half-way.
    it("asks the browser to confirm leaving while a delete runs, and stops asking when it has ended", async () => {
        const wouldAsk = () => {
            const event = new Event("beforeunload", { cancelable: true });
            window.dispatchEvent(event);
            return event.defaultPrevented;
        };
        const { refreshUploads, release } = renderList({
            moduleName: "AMR - Individual",
            rows: [row("sample-1", "SAMPLE File", "UPLOADED")],
            pauseDownload: true,
        });
        expect(wouldAsk()).toBe(false);

        await deleteUpload("sample-1.csv");

        await waitFor(() => expect(wouldAsk()).toBe(true));
        release();
        await waitFor(() => expect(refreshUploads).toHaveBeenCalled());
        expect(wouldAsk()).toBe(false);
    });

    it("takes the loading screen down when the SAMPLE record of an AMR upload cannot be deleted", async () => {
        renderList({
            moduleName: "AMR",
            rows: [row("ris-1", "RIS", "IMPORTED"), row("sample-1", "SAMPLE", "IMPORTED", "ris-1")],
            failingRecordDelete: "sample-1",
        });

        await deleteUpload("ris-1.csv");

        await waitFor(() => expect(snackbar.error).toHaveBeenCalledWith(expect.stringContaining("record is locked")));
        expect(isLoadingScreenShown()).toBe(false);
    });

    it("takes the loading screen down when the record of an imported Individual SAMPLE cannot be deleted", async () => {
        renderList({
            moduleName: "AMR - Individual",
            rows: [row("sample-1", "SAMPLE File", "IMPORTED")],
            failingRecordDelete: "sample-1",
        });

        await deleteUpload("sample-1.csv");

        await waitFor(() => expect(snackbar.error).toHaveBeenCalledWith(expect.stringContaining("record is locked")));
        expect(isLoadingScreenShown()).toBe(false);
    });

    it("takes the loading screen down when the record of an UPLOADED Individual SAMPLE cannot be deleted", async () => {
        renderList({
            moduleName: "AMR - Individual",
            rows: [row("sample-1", "SAMPLE File", "UPLOADED")],
            failingRecordDelete: "sample-1",
        });

        await deleteUpload("sample-1.csv");

        await waitFor(() => expect(snackbar.error).toHaveBeenCalledWith(expect.stringContaining("record is locked")));
        expect(isLoadingScreenShown()).toBe(false);
    });
});

/*
 * B-01: new raw files are shared with the module's capture and admin groups only. A user who holds only the read-only
 * ("access") group still sees the list, but not the file download: the file name is then plain text, not a button.
 */
describe("UploadsTableBody raw file download", { timeout: 20_000 }, () => {
    let anchorClick: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
        vi.clearAllMocks();
        URL.createObjectURL = vi.fn(() => "blob:raw-file");
        anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    });
    afterEach(() => {
        access.capture = true;
        anchorClick.mockRestore();
    });

    it("downloads the file when the user has capture access and clicks the file name", async () => {
        const { download } = renderList({ moduleName: "AMR", rows: [row("ris-1", "RIS", "IMPORTED")] });

        await userEvent.click(screen.getByRole("button", { name: "ris-1.csv" }));

        expect(download).toHaveBeenCalledExactlyOnceWith("file-ris-1");
        // The browser is asked to save the file under its own name, and the click does not also open the summary.
        expect(anchorClick).toHaveBeenCalledOnce();
        expect((anchorClick.mock.contexts[0] as HTMLAnchorElement).download).toBe("ris-1.csv");
        expect(screen.queryByText("Data imported without errors")).toBeNull();
    });

    it("tells a user with capture access when the file cannot be downloaded", async () => {
        const { download } = renderList({ moduleName: "AMR", rows: [row("ris-1", "RIS", "IMPORTED")] });
        download.mockReturnValueOnce(Future.error<string, Blob>("403 Forbidden"));

        await userEvent.click(screen.getByRole("button", { name: "ris-1.csv" }));

        expect(snackbar.error).toHaveBeenCalledWith("Error downloading file: 403 Forbidden");
        expect(anchorClick).not.toHaveBeenCalled();
    });

    // The Delete button holds only an icon; the file name button holds text.
    const deleteButton = () =>
        Array.from(screen.getByText("ris-1.csv").closest("tr")?.querySelectorAll("button") ?? []).find(
            button => !button.textContent
        ) as HTMLButtonElement;
    const uploads = [{ ...row("ris-1", "RIS", "IMPORTED"), hasImportSummary: true }];

    it("leaves Delete enabled for a user with capture access", () => {
        renderList({ moduleName: "AMR", rows: uploads });

        expect(deleteButton().disabled).toBe(false);
    });

    it("leaves the other actions of a read-only user as they were: Delete disabled, the summary still opens", async () => {
        access.capture = false;
        renderList({ moduleName: "AMR", rows: uploads });

        expect(deleteButton().disabled).toBe(true);
        await userEvent.click(screen.getByText("ris-1.csv"));
        await waitFor(() => expect(screen.getByText("Data imported without errors")).toBeTruthy());
    });

    it.each([false, undefined])(
        "shows the file name as plain text, with no download, when capture access is %s",
        async capture => {
            access.capture = capture;
            const { download } = renderList({ moduleName: "AMR", rows: [row("ris-1", "RIS", "IMPORTED")] });

            expect(screen.getByText("ris-1.csv")).toBeTruthy();
            expect(screen.queryByRole("button", { name: "ris-1.csv" })).toBeNull();
            await userEvent.click(screen.getByText("ris-1.csv"));
            expect(download).not.toHaveBeenCalled();
        }
    );
});

/*
 * B-18: the file was deleted but its data submission status was not reset. The snackbar holds one message and each call
 * replaces it (d2-ui-components SnackbarProvider), so what the user sees is the last call: it must be the warning.
 */
describe("UploadsTableBody delete with a status that was not reset (B-18)", { timeout: 20_000 }, () => {
    beforeEach(() => vi.clearAllMocks());

    const notReset = (id: string) =>
        `Upload ${id} was deleted, but the status of its data submission (module module1, org unit ou, period 2024) was not reset to NOT_COMPLETED: network down. If no completed upload is left, set it to NOT_COMPLETED by hand.`;

    /** The last message shown, over every snackbar level. */
    function lastSnackbar() {
        const calls = Object.entries(snackbar).flatMap(([level, fn]) =>
            fn.mock.calls.map((args, index) => ({ level, message: args[0], order: fn.mock.invocationCallOrder[index] }))
        );
        return calls.sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).pop();
    }

    it.each([
        { path: "primary file (EGASP)", moduleName: "EGASP", fileType: "EGASP" },
        { path: "secondary file only (AMC substances)", moduleName: "AMC", fileType: "Substance Level Data" },
    ])("ends on the warning, not on success, after deleting the $path", async ({ moduleName, fileType }) => {
        const { refreshUploads } = renderList({
            moduleName,
            rows: [row("up-1", fileType, "COMPLETED")],
            statusWarnings: { "up-1": notReset("up-1") },
        });

        await deleteUpload("up-1.csv");

        await waitFor(() => expect(snackbar.warning).toHaveBeenCalledTimes(1));
        expect(lastSnackbar()).toEqual(expect.objectContaining({ level: "warning", message: notReset("up-1") }));
        expect(snackbar.success).not.toHaveBeenCalled();
        expect(snackbar.error).not.toHaveBeenCalled();
        expect(snackbar.warning.mock.calls[0]?.[0]).not.toMatch(/again|retry|re-?delete/i);
        expect(refreshUploads).toHaveBeenCalled();
        expect(isLoadingScreenShown()).toBe(false);
    });

    it("shows the usual success message, and no warning, when the status needed no fix", async () => {
        const { refreshUploads } = renderList({ moduleName: "EGASP", rows: [row("up-1", "EGASP", "COMPLETED")] });

        await deleteUpload("up-1.csv");

        await waitFor(() => expect(refreshUploads).toHaveBeenCalled());
        expect(snackbar.warning).not.toHaveBeenCalled();
        expect(lastSnackbar()).toEqual(
            expect.objectContaining({ level: "info", message: "5 rows deleted for EGASP file" })
        );
    });
});
