import { vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Table } from "@material-ui/core";
import OldMuiThemeProvider from "material-ui/styles/MuiThemeProvider";
import muiThemeLegacy from "../../../pages/app/themes/dhis2-legacy.theme";
import { Future } from "../../../../domain/entities/Future";
import { GlassUploadsStatus } from "../../../../domain/entities/GlassUploads";
import { ImportSummary } from "../../../../domain/entities/data-entry/ImportSummary";
import { getDeleteImportSummary } from "../../../../domain/usecases/data-entry/utils/deleteTrackerData";
import { UploadDeleted } from "../../../../domain/usecases/DeleteDocumentInfoByUploadIdUseCase";
import { UploadsDataItem } from "../../../entities/uploads";
import { AppContext, AppContextState } from "../../../contexts/app-context";
import { CurrentModuleContext, defaultModuleContextState } from "../../../contexts/current-module-context";
import { UploadsTableBody } from "../UploadsTableBody";

/*
 * What a user sees and what is written when a delete of an Individual upload is accepted, refused or repeated:
 * the browser path (small file) and the server-queue path (large file). Offline: every repository is a fake.
 */

const snackbar = { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() };
vi.mock("@eyeseetea/d2-ui-components", async importOriginal => ({
    ...(await importOriginal<typeof import("@eyeseetea/d2-ui-components")>()),
    useSnackbar: () => snackbar,
}));

const state = vi.hoisted(() => ({
    maxRows: 1000,
    queuedIds: [] as string[],
    queueResult: "queued" as "queued" | "failed",
    setToAsyncDeletions: undefined as undefined | ((...args: unknown[]) => void),
    submission: { title: "NOT COMPLETED", status: "NOT_COMPLETED" },
}));
vi.mock("../../../hooks/useStatusDataSubmission", () => ({
    useStatusDataSubmission: () => ({ kind: "loaded", data: state.submission }),
}));
vi.mock("../../../hooks/useGlassCaptureAccess", () => ({ useGlassCaptureAccess: () => true }));
vi.mock("../../../hooks/useGlassUploadsAsyncDeletions", () => ({
    useGlassUploadsAsyncDeletions: () => ({
        asyncDeletions: { kind: "loaded", data: state.queuedIds.map(uploadId => ({ uploadId, status: "PENDING" })) },
        setToAsyncDeletions: (...args: unknown[]) => state.setToAsyncDeletions?.(...args),
    }),
}));
vi.mock("../../../hooks/useGlassModule", () => ({
    useGlassModule: () => ({ kind: "loaded", data: { name: "module", maxNumberOfRowsToSyncDeletion: state.maxRows } }),
}));
vi.mock("../Questionnaires", () => ({ useQuestionnaires: () => [undefined] }));

const MODULE = "AMR - Individual";
const uploadRow = (status: GlassUploadsStatus = "IMPORTED", rows = 5): UploadsDataItem => ({
    id: "ris-1",
    batchId: "DS1",
    countryCode: "irl",
    fileType: "RIS Individual",
    fileId: "file-ris-1",
    fileName: "ris-1.csv",
    inputLineNb: rows,
    outputLineNb: rows,
    period: "2024",
    specimens: [],
    status,
    uploadDate: "2024-05-01T10:00:00",
    dataSubmission: "submission",
    module: "module1",
    orgUnit: "ou",
    rows,
    correspondingRisUploadId: "",
});

const deleted = (count: number): ImportSummary => ({
    status: "SUCCESS",
    importCount: { imported: 0, updated: 0, ignored: 0, deleted: count, total: count },
    nonBlockingErrors: [],
    blockingErrors: [],
});
const E1100 = "User: `abc12345678`, is lacking F_TEI_CASCADE_DELETE authority to delete TrackedEntity: `def12345678`.";
const refusedForPermission = getDeleteImportSummary({ total: 150, remaining: Array(150).fill("x"), failures: [E1100] });
const halfDeleted = getDeleteImportSummary({
    total: 10,
    remaining: ["a", "b"],
    failures: ["Delete request failed: x"],
});

function renderList(options: { primary: ImportSummary; row?: UploadsDataItem; lockedBy?: string }) {
    const deleteByUploadId = vi.fn((_id: string) =>
        Future.success<UploadDeleted, string>({ statusWarning: undefined })
    );
    const requestDeletion = vi.fn((_options: unknown) =>
        options.lockedBy ? Future.error<string, void>(options.lockedBy) : Future.success<void, string>(undefined)
    );
    const withdrawDeletionRequest = vi.fn((_ids: string[]) => Future.success<void, string>(undefined));
    const deletePrimaryFile = vi.fn(() => Future.success<ImportSummary | undefined, string>(options.primary));
    const refreshUploads = vi.fn();
    const compositionRoot = {
        glassUploads: {
            requestDeletion,
            withdrawDeletionRequest,
            removeAsyncUploadById: () => Future.success(undefined),
            getImportSummaries: () => Future.success({ importSummary: { nonBlockingErrors: [], blockingErrors: [] } }),
        },
        glassDataSubmission: { setStatus: () => Future.success(undefined) },
        glassDocuments: {
            downloadAsArrayBuffer: () => Future.success(new ArrayBuffer(1)),
            deleteByUploadId,
        },
        fileSubmission: { deletePrimaryFile, deleteSecondaryFile: vi.fn() },
    };
    render(
        <OldMuiThemeProvider muiTheme={muiThemeLegacy}>
            <AppContext.Provider
                value={{ compositionRoot, currentUser: { id: "u", username: "user" } } as unknown as AppContextState}
            >
                <CurrentModuleContext.Provider
                    value={{
                        ...defaultModuleContextState,
                        currentModuleAccess: { ...defaultModuleContextState.currentModuleAccess, moduleName: MODULE },
                    }}
                >
                    <Table>
                        <UploadsTableBody
                            rows={[options.row ?? uploadRow()]}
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
    return { deleteByUploadId, requestDeletion, withdrawDeletionRequest, deletePrimaryFile, refreshUploads };
}

async function clickDelete() {
    const tableRow = screen.getByText("ris-1.csv").closest("tr") as HTMLElement;
    const button = Array.from(tableRow.querySelectorAll("button")).find(b => !b.textContent) as HTMLButtonElement;
    await userEvent.click(button);
    await userEvent.type(screen.getByRole("textbox"), "Wrong file");
    await userEvent.click(screen.getByRole("button", { name: "Ok" }));
}

function isLoadingScreenShown() {
    const backdrop = screen.getByText("Deleting Files").closest(".MuiBackdrop-root");
    return !!backdrop?.getAttribute("style")?.includes("opacity: 1");
}

describe("Individual upload deletion in the browser", { timeout: 20_000 }, () => {
    beforeEach(() => {
        vi.clearAllMocks();
        state.maxRows = 1000;
        state.queuedIds = [];
        state.submission = { title: "NOT COMPLETED", status: "NOT_COMPLETED" };
    });

    it("success: says how many rows were deleted only after the upload record is gone, and keeps the request", async () => {
        const { deleteByUploadId, withdrawDeletionRequest, refreshUploads } = renderList({ primary: deleted(5) });

        await clickDelete();

        await waitFor(() => expect(refreshUploads).toHaveBeenCalled());
        expect(deleteByUploadId).toHaveBeenCalledWith("ris-1");
        expect(snackbar.info).toHaveBeenCalledWith(expect.stringContaining("5 stored records deleted"));
        expect(withdrawDeletionRequest).not.toHaveBeenCalled();
        expect(isLoadingScreenShown()).toBe(false);
    });

    it("E1100: says the user lacks permission, deletes nothing, shows no DHIS2 ids and withdraws the request", async () => {
        const { deleteByUploadId, withdrawDeletionRequest, refreshUploads } = renderList({
            primary: refusedForPermission,
        });

        await clickDelete();

        await waitFor(() => expect(snackbar.error).toHaveBeenCalled());
        const message = snackbar.error.mock.calls[0]?.[0] as string;
        expect(message).toMatch(/This account is not allowed to delete these records/);
        expect(message).toMatch(/The upload and its remaining records were kept/);
        expect(message).not.toMatch(/abc12345678|def12345678/);
        expect(deleteByUploadId).not.toHaveBeenCalled();
        expect(refreshUploads).not.toHaveBeenCalled();
        await waitFor(() => expect(withdrawDeletionRequest).toHaveBeenCalledWith(["ris-1"]));
        expect(isLoadingScreenShown()).toBe(false);
    });

    it("failed delete with records left: tells the user to delete again and keeps the request", async () => {
        const { deleteByUploadId, withdrawDeletionRequest } = renderList({ primary: halfDeleted });

        await clickDelete();

        await waitFor(() =>
            expect(snackbar.error).toHaveBeenCalledWith(
                "2 of 10 records could not be deleted. Delete the upload again to retry."
            )
        );
        expect(deleteByUploadId).not.toHaveBeenCalled();
        expect(withdrawDeletionRequest).not.toHaveBeenCalled();
    });

    it("E1100 after part of the records went: same refusal text, and does not withdraw the request", async () => {
        const partly = getDeleteImportSummary({ total: 10, remaining: ["a"], failures: [E1100] });
        const { withdrawDeletionRequest } = renderList({ primary: partly });

        await clickDelete();

        await waitFor(() =>
            expect(snackbar.error).toHaveBeenCalledWith(
                expect.stringMatching(/This account is not allowed to delete these records/)
            )
        );
        expect(withdrawDeletionRequest).not.toHaveBeenCalled();
    });

    it("tells the user when the withdrawal itself fails", async () => {
        const { withdrawDeletionRequest } = renderList({ primary: refusedForPermission });
        withdrawDeletionRequest.mockReturnValue(Future.error<string, void>("down"));

        await clickDelete();

        await waitFor(() =>
            expect(snackbar.warning).toHaveBeenCalledWith(expect.stringMatching(/tell the GLASS team/))
        );
    });

    it("locked submission: shows why, writes no request and deletes nothing", async () => {
        const { deletePrimaryFile, withdrawDeletionRequest, deleteByUploadId } = renderList({
            primary: deleted(5),
            lockedBy: "Deletion refused: the data submission s1 is APPROVED, not open for changes.",
        });

        await clickDelete();

        await waitFor(() => expect(snackbar.error).toHaveBeenCalledWith(expect.stringContaining("is APPROVED")));
        expect(deletePrimaryFile).not.toHaveBeenCalled();
        expect(deleteByUploadId).not.toHaveBeenCalled();
        expect(withdrawDeletionRequest).not.toHaveBeenCalled();
    });

    it("Delete is disabled while the submission is locked", () => {
        state.submission = { title: "APPROVED", status: "APPROVED" };
        renderList({ primary: deleted(5) });

        const tableRow = screen.getByText("ris-1.csv").closest("tr") as HTMLElement;
        const button = Array.from(tableRow.querySelectorAll("button")).find(b => !b.textContent) as HTMLButtonElement;
        expect(button.disabled).toBe(true);
    });
});

describe("Individual upload deletion queued for the server", { timeout: 20_000 }, () => {
    beforeEach(() => {
        vi.clearAllMocks();
        state.maxRows = 1;
        state.submission = { title: "NOT COMPLETED", status: "NOT_COMPLETED" };
        state.queuedIds = [];
        state.queueResult = "queued";
        state.setToAsyncDeletions = (_id, onResult) => {
            const callbacks = onResult as { onQueued: () => void; onFailed: () => void };
            if (state.queueResult === "queued") callbacks.onQueued();
            else callbacks.onFailed();
        };
    });

    it("accepted: writes the request, queues the upload, deletes nothing in the browser and refreshes the list", async () => {
        const { requestDeletion, deletePrimaryFile, deleteByUploadId, refreshUploads, withdrawDeletionRequest } =
            renderList({ primary: deleted(5), row: uploadRow("IMPORTED", 5) });

        await clickDelete();

        await waitFor(() => expect(refreshUploads).toHaveBeenCalled());
        expect(requestDeletion).toHaveBeenCalledTimes(1);
        expect(deletePrimaryFile).not.toHaveBeenCalled();
        expect(deleteByUploadId).not.toHaveBeenCalled();
        expect(withdrawDeletionRequest).not.toHaveBeenCalled();
        expect(isLoadingScreenShown()).toBe(false);
    });

    it("keeps the loading screen up until the queue entry is saved", async () => {
        let queued: () => void = () => {};
        state.setToAsyncDeletions = (_id, onResult) => {
            queued = (onResult as { onQueued: () => void }).onQueued;
        };
        const { refreshUploads } = renderList({ primary: deleted(5) });

        await clickDelete();

        await waitFor(() => expect(isLoadingScreenShown()).toBe(true));
        expect(refreshUploads).not.toHaveBeenCalled();
        queued();
        await waitFor(() => expect(isLoadingScreenShown()).toBe(false));
    });

    it("not queued: withdraws the request again and takes the loading screen down", async () => {
        state.queueResult = "failed";
        const { withdrawDeletionRequest, refreshUploads } = renderList({ primary: deleted(5) });

        await clickDelete();

        await waitFor(() => expect(withdrawDeletionRequest).toHaveBeenCalledWith(["ris-1"]));
        expect(refreshUploads).not.toHaveBeenCalled();
        expect(isLoadingScreenShown()).toBe(false);
    });

    it("already queued: Delete is disabled, so a second request cannot be started from the screen", () => {
        state.queuedIds = ["ris-1"];
        const { requestDeletion } = renderList({ primary: deleted(5) });

        const tableRow = screen.getByText("ris-1.csv").closest("tr") as HTMLElement;
        const button = Array.from(tableRow.querySelectorAll("button")).find(b => b.textContent !== "ris-1.csv");
        expect((button as HTMLButtonElement).disabled).toBe(true);
        expect(requestDeletion).not.toHaveBeenCalled();
    });
});
