import { vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Table } from "@material-ui/core";
import OldMuiThemeProvider from "material-ui/styles/MuiThemeProvider";
import muiThemeLegacy from "../../../pages/app/themes/dhis2-legacy.theme";
import { Future } from "../../../../domain/entities/Future";
import { GlassUploads, GlassUploadsStatus } from "../../../../domain/entities/GlassUploads";
import { getDefaultErrorImportSummary, ImportSummary } from "../../../../domain/entities/data-entry/ImportSummary";
import { refusalErrors, unreadableErrors } from "../../../../domain/usecases/data-entry/amr/preflightSampleDelete";
import { resetStatusWarning, UploadDeleted } from "../../../../domain/usecases/DeleteDocumentInfoByUploadIdUseCase";
import { UploadsDataItem } from "../../../entities/uploads";
import { AppContext, AppContextState } from "../../../contexts/app-context";
import { CurrentModuleContext, defaultModuleContextState } from "../../../contexts/current-module-context";
import { UploadsTableBody } from "../UploadsTableBody";
import { getDeleteImportSummary } from "../../../../domain/usecases/data-entry/utils/deleteTrackerData";

/*
 * Deleting an upload from the list of uploads. The loading screen ("Deleting Files") covers the page while the delete
 * runs; it must come down whatever happens, or the user is stuck behind it and has to reload (3B-15).
 */

const snackbar = { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() };

vi.mock("@eyeseetea/d2-ui-components", async importOriginal => ({
    ...(await importOriginal<typeof import("@eyeseetea/d2-ui-components")>()),
    useSnackbar: () => snackbar,
}));
/** The submission status the page reads; tests set it, the default is the editable NOT_COMPLETED. */
const submissionStatus = vi.hoisted(() => ({
    current: { title: "NOT COMPLETED", status: "NOT_COMPLETED" } as { title: string; status: string },
}));
/** When set, the deletion request fails with it (the submission is no longer in edit mode). */
const deletionRefusal: { current?: string } = {};
/** The upload "Complete" column (off unless a test turns it on) and the checked Complete it calls. */
const completeColumn = { shown: false, refusal: undefined as string | undefined };
const completeUpload = vi.fn((_id: string) =>
    completeColumn.refusal
        ? Future.error<string, void>(completeColumn.refusal)
        : Future.success<void, string>(undefined)
);
const setSubmissionStatus = vi.fn(() => Future.success<void, string>(undefined));
vi.mock("../../../hooks/useStatusDataSubmission", () => ({
    useStatusDataSubmission: () => ({ kind: "loaded", data: submissionStatus.current }),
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
    /** What deleting the SAMPLE values returns, per call (the last one repeats); a refused delete is an ERROR. */
    secondarySummaries?: ImportSummary[];
    /** What deleting the RIS values returns (default: deleted). */
    primarySummary?: ImportSummary;
    /** The error of the failing record delete (default "record is locked"). */
    recordDeleteError?: string;
    /** The error of the queue write that hands leftover documents to the deletion server. */
    queueError?: string;
}) {
    const { moduleName, rows, failingRecordDelete, pauseDownload, statusWarnings = {} } = options;
    const secondarySummaries = options.secondarySummaries ?? [deleted];
    let secondaryCalls = 0;
    // The order the two deletes actually ran in (a Future runs when it is forked, not when it is built).
    const deleteOrder: string[] = [];
    const deleteSecondaryFile = vi.fn(() =>
        Future.fromComputation<string, ImportSummary>(resolve => {
            deleteOrder.push("SAMPLE");
            resolve(secondarySummaries[Math.min(secondaryCalls++, secondarySummaries.length - 1)] as ImportSummary);
            return () => {};
        })
    );
    const deletePrimaryFile = vi.fn(() =>
        Future.fromComputation<string, ImportSummary>(resolve => {
            deleteOrder.push("RIS");
            resolve(options.primarySummary ?? deleted);
            return () => {};
        })
    );
    let release: () => void = () => {};
    const deleteByUploadId = vi.fn((id: string) =>
        id === failingRecordDelete
            ? Future.error<string, UploadDeleted>(options.recordDeleteError ?? "record is locked")
            : Future.success<UploadDeleted, string>({ statusWarning: statusWarnings[id] })
    );
    const download = vi.fn((_fileId: string) => Future.success<Blob, string>(new Blob(["raw file"])));
    const setToAsyncDeletions = vi.fn((_id: string) =>
        options.queueError ? Future.error<string, void>(options.queueError) : Future.success<void, string>(undefined)
    );
    const compositionRoot = {
        glassUploads: {
            requestDeletion: () =>
                deletionRefusal.current
                    ? Future.error<string, void>(deletionRefusal.current)
                    : Future.success<void, string>(undefined),
            withdrawDeletionRequest: () => Future.success<void, string>(undefined),
            removeAsyncUploadById: () => Future.success(undefined),
            setToAsyncDeletions,
            getImportSummaries: () => Future.success({ importSummary: { nonBlockingErrors: [], blockingErrors: [] } }),
            complete: completeUpload,
        },
        glassDataSubmission: { setStatus: setSubmissionStatus },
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
            deletePrimaryFile,
            deleteSecondaryFile,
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
                            showComplete={completeColumn.shown}
                        />
                    </Table>
                </CurrentModuleContext.Provider>
            </AppContext.Provider>
        </OldMuiThemeProvider>
    );
    return {
        deleteByUploadId,
        setToAsyncDeletions,
        deletePrimaryFile,
        deleteSecondaryFile,
        deleteOrder,
        download,
        refreshUploads,
        release: () => release(),
    };
}

function deleteButtonOf(fileName: string) {
    const uploadRow = screen.getByText(fileName).closest("tr") as HTMLElement;
    // The delete button holds only an icon; the file name button holds text.
    return Array.from(uploadRow.querySelectorAll("button")).find(button => !button.textContent) as HTMLButtonElement;
}

// English display titles (StatusMap.ts) and whether the submission is in edit mode.
const statusTitles: [string, string, boolean][] = [
    ["NOT_COMPLETED", "NOT COMPLETED", true],
    ["COMPLETE", "DATA TO BE APPROVED BY COUNTRY", true],
    ["PENDING_APPROVAL", "WAITING WHO APPROVAL", false],
    ["APPROVED", "APPROVED", false],
    ["REJECTED", "REJECTED BY WHO", true],
    ["PENDING_UPDATE_APPROVAL", "WAITING for WHO TO ACCEPT THE DATA UPDATE REQUEST", false],
    ["UPDATE_REQUEST_ACCEPTED", "DATA UPDATE REQUEST ACCEPTED", true],
];

describe("UploadsTableBody Delete button and submission status", () => {
    afterEach(() => {
        submissionStatus.current = { title: "NOT COMPLETED", status: "NOT_COMPLETED" };
        deletionRefusal.current = undefined;
    });

    it.each(statusTitles)("%s (%s): Delete enabled = %s", (status, title, editable) => {
        submissionStatus.current = { status, title };
        renderList({ moduleName: "AMC", rows: [row("u-1", "PRODUCT", "VALIDATED")] });

        expect(deleteButtonOf("u-1.csv").disabled).toBe(!editable);
    });

    // A translated or renamed title must not change what the user may do: the status code decides.
    it.each(statusTitles)("%s with any title: Delete enabled = %s", (status, _title, editable) => {
        const otherTitle = statusTitles.find(([, , otherEditable]) => otherEditable !== editable)?.[1] ?? "";
        submissionStatus.current = { status, title: otherTitle };
        renderList({ moduleName: "AMC", rows: [row("u-1", "PRODUCT", "VALIDATED")] });

        expect(deleteButtonOf("u-1.csv").disabled).toBe(!editable);
    });

    it("disables Delete for an unknown status", () => {
        submissionStatus.current = { status: "SOMETHING_NEW", title: "NOT COMPLETED" };
        renderList({ moduleName: "AMC", rows: [row("u-1", "PRODUCT", "VALIDATED")] });

        expect(deleteButtonOf("u-1.csv").disabled).toBe(true);
    });

    it("shows why a deletion was refused, and deletes nothing", async () => {
        deletionRefusal.current = "Deletion refused: the data submission s1 is APPROVED, not open for changes.";
        const { deleteByUploadId } = renderList({ moduleName: "AMC", rows: [row("u-1", "PRODUCT", "VALIDATED")] });

        await deleteUpload("u-1.csv");

        await waitFor(() =>
            expect(snackbar.error).toHaveBeenCalledWith(expect.stringContaining("s1 is APPROVED, not open for changes"))
        );
        expect(deleteByUploadId).not.toHaveBeenCalled();
    });
});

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

    // GLASS-170-SAMPLE-DELETE-PREFLIGHT-GUARD: a SAMPLE delete that refuses (some cell no longer holds the file's
    // count, or the stored values could not be read) returns an ERROR summary. The record must stay, nothing may say
    // "deleted", and the same upload must be deletable again.
    // The summaries the SAMPLE delete really returns, with ids that must never reach the screen.
    const refused = getDefaultErrorImportSummary({
        blockingErrors: refusalErrors(
            [
                {
                    cell: {
                        orgUnit: "ou-secret",
                        period: "2025",
                        dataElement: "de-secret",
                        categoryOptionCombo: "coc-secret",
                        attributeOptionCombo: "aoc-secret",
                        value: "5",
                    },
                    reason: "changed",
                    expected: "5",
                    found: "7777",
                },
            ],
            6
        ),
    });
    const unreadable = getDefaultErrorImportSummary({
        blockingErrors: unreadableErrors("404 Not Found secret-detail"),
    });
    const genericError = getDefaultErrorImportSummary({ blockingErrors: [{ error: "DHIS2 said no", count: 1 }] });
    const changedValuesMessage =
        "GLASS did not delete this upload because the data currently stored in GLASS differ from the uploaded file. Nothing was deleted. Please contact the GLASS team so the differences can be reviewed safely.";
    const unreadableMessage =
        "GLASS did not delete this upload because it could not check the data currently stored in GLASS. Nothing was deleted. Please try again later; if this keeps happening, please contact the GLASS team.";
    const genericMessage =
        "An Error occured deleting the data, exiting. Please try again or contact your administrator.";

    const pairRows = [row("ris-1", "RIS", "IMPORTED"), row("sample-1", "SAMPLE", "IMPORTED", "ris-1")];

    it.each([
        ["changed values", refused, changedValuesMessage],
        ["an unreadable store", unreadable, unreadableMessage],
        ["an unrelated ERROR", genericError, genericMessage],
    ])(
        "shows the fixed message for %s when a SAMPLE delete alone is refused, with no cell details",
        async (_n, summary, message) => {
            const { deleteByUploadId } = renderList({
                moduleName: "AMR - Individual",
                rows: [row("sample-1", "SAMPLE File", "IMPORTED")],
                secondarySummaries: [summary],
            });

            await deleteUpload("sample-1.csv");

            await waitFor(() => expect(snackbar.error).toHaveBeenCalledTimes(1));
            expect(snackbar.error).toHaveBeenCalledWith(message);
            expect(snackbar.error.mock.calls[0]?.[0]).not.toMatch(/secret|7777|org unit|category option combo/i);
            expect(snackbar.info).not.toHaveBeenCalled();
            expect(snackbar.success).not.toHaveBeenCalled();
            expect(deleteByUploadId).not.toHaveBeenCalled();
        }
    );

    it.each([
        ["changed values", refused, changedValuesMessage],
        ["an unreadable store", unreadable, unreadableMessage],
        ["an unrelated ERROR", genericError, genericMessage],
    ])(
        "shows the fixed message for %s when the SAMPLE delete of an AMR pair is refused, and starts no RIS delete",
        async (_n, summary, message) => {
            const { deleteByUploadId, deletePrimaryFile } = renderList({
                moduleName: "AMR",
                rows: pairRows,
                secondarySummaries: [summary],
            });

            await deleteUpload("ris-1.csv");

            await waitFor(() => expect(snackbar.error).toHaveBeenCalledTimes(1));
            expect(snackbar.error).toHaveBeenCalledWith(message);
            expect(snackbar.error.mock.calls[0]?.[0]).not.toMatch(/secret|7777|org unit|category option combo/i);
            expect(deletePrimaryFile).not.toHaveBeenCalled();
            expect(snackbar.info).not.toHaveBeenCalled();
            expect(deleteByUploadId).not.toHaveBeenCalled();
        }
    );

    // Not a rollback: the SAMPLE values are gone when the RIS delete fails, so the message is the generic one, both
    // records stay, and a second try (the SAMPLE cells are gone, so it succeeds) goes on to the RIS values.
    it("keeps both records and shows the generic message when the RIS delete reports an ERROR after the SAMPLE delete succeeded", async () => {
        const { deleteByUploadId, deletePrimaryFile, deleteOrder } = renderList({
            moduleName: "AMR",
            rows: pairRows,
            primarySummary: genericError,
        });

        await deleteUpload("ris-1.csv");

        await waitFor(() => expect(snackbar.error).toHaveBeenCalledWith(genericMessage));
        expect(deleteOrder).toEqual(["SAMPLE", "RIS"]);
        expect(deletePrimaryFile).toHaveBeenCalledTimes(1);
        expect(deleteByUploadId).not.toHaveBeenCalled();
    });

    it("keeps the upload record, says nothing was deleted and takes the loading screen down when the SAMPLE delete is refused", async () => {
        const { deleteByUploadId, deleteSecondaryFile, refreshUploads } = renderList({
            moduleName: "AMR - Individual",
            rows: [row("sample-1", "SAMPLE File", "IMPORTED")],
            secondarySummaries: [refused],
        });

        await deleteUpload("sample-1.csv");

        await waitFor(() => expect(snackbar.error).toHaveBeenCalledWith(changedValuesMessage));
        expect(deleteSecondaryFile).toHaveBeenCalledTimes(1);
        expect(deleteByUploadId).not.toHaveBeenCalled();
        expect(refreshUploads).not.toHaveBeenCalled();
        expect(snackbar.info).not.toHaveBeenCalled();
        expect(isLoadingScreenShown()).toBe(false);
    });

    it("keeps both records of an AMR pair when the SAMPLE delete is refused, and never starts the RIS delete", async () => {
        const { deleteByUploadId, deletePrimaryFile, refreshUploads } = renderList({
            moduleName: "AMR",
            rows: [row("ris-1", "RIS", "IMPORTED"), row("sample-1", "SAMPLE", "IMPORTED", "ris-1")],
            secondarySummaries: [refused],
        });

        await deleteUpload("ris-1.csv");

        await waitFor(() => expect(snackbar.error).toHaveBeenCalledWith(changedValuesMessage));
        expect(deletePrimaryFile).not.toHaveBeenCalled();
        expect(deleteByUploadId).not.toHaveBeenCalled();
        expect(refreshUploads).not.toHaveBeenCalled();
        expect(snackbar.info).not.toHaveBeenCalled();
        expect(isLoadingScreenShown()).toBe(false);
    });

    it("deletes the RIS values only after the SAMPLE delete succeeded, then both records", async () => {
        const { deleteByUploadId, deleteOrder } = renderList({
            moduleName: "AMR",
            rows: [row("ris-1", "RIS", "IMPORTED"), row("sample-1", "SAMPLE", "IMPORTED", "ris-1")],
        });

        await deleteUpload("ris-1.csv");

        await waitFor(() => expect(deleteByUploadId).toHaveBeenCalledTimes(2));
        expect(deleteOrder).toEqual(["SAMPLE", "RIS"]);
    });

    it("lets the same upload be deleted again after a refusal, and deletes its record once the delete succeeds", async () => {
        const { deleteByUploadId, deleteSecondaryFile } = renderList({
            moduleName: "AMR - Individual",
            rows: [row("sample-1", "SAMPLE File", "IMPORTED")],
            secondarySummaries: [refused, deleted],
        });

        await deleteUpload("sample-1.csv");
        await waitFor(() => expect(snackbar.error).toHaveBeenCalledTimes(1));
        expect(deleteByUploadId).not.toHaveBeenCalled();

        await deleteUpload("sample-1.csv");

        await waitFor(() => expect(deleteByUploadId).toHaveBeenCalledWith("sample-1"));
        expect(deleteSecondaryFile).toHaveBeenCalledTimes(2);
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

    /** The use case's own text for a reset that was sent and could not be confirmed. */
    const notReset = (id: string) =>
        resetStatusWarning(
            { id, module: "module1", orgUnit: "ou", period: "2024" } as GlassUploads,
            "Data submission ds1 could not be confirmed (timeout). Reload the page and check its status before trying again; do not repeat the action.",
            true
        );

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
            expect.objectContaining({ level: "info", message: "5 stored records deleted for the EGASP file." })
        );
    });
});

describe("UploadsTableBody Complete and submission status", { timeout: 20_000 }, () => {
    beforeEach(() => {
        vi.clearAllMocks();
        completeColumn.shown = true;
    });
    afterEach(() => {
        completeColumn.shown = false;
        completeColumn.refusal = undefined;
    });

    async function completeUploadOf(fileName: string) {
        const uploadRow = screen.getByText(fileName).closest("tr") as HTMLElement;
        // Delete and Complete hold only icons; Complete is the second.
        const completeButton = Array.from(uploadRow.querySelectorAll("button")).filter(
            button => !button.textContent
        )[1];
        await userEvent.click(completeButton as HTMLElement);
        await userEvent.click(screen.getByRole("button", { name: "Complete" }));
    }

    it("completes through the checked use case", async () => {
        renderList({ moduleName: "AMC", rows: [row("u-1", "PRODUCT", "VALIDATED")] });

        await completeUploadOf("u-1.csv");

        await waitFor(() => expect(completeUpload).toHaveBeenCalledWith("u-1"));
    });

    it("shows why Complete was refused, and does not change the submission status", async () => {
        completeColumn.refusal = "Complete refused: the data submission s1 is APPROVED, not open for changes.";
        renderList({ moduleName: "AMC", rows: [row("u-1", "PRODUCT", "VALIDATED")] });

        await completeUploadOf("u-1.csv");

        await waitFor(() =>
            expect(snackbar.error).toHaveBeenCalledWith(expect.stringContaining("s1 is APPROVED, not open for changes"))
        );
        expect(setSubmissionStatus).not.toHaveBeenCalled();
    });
});

/*
 * 14 Dec recovery fixes in the browser delete: a half-removed upload says what is left and hands its leftover documents
 * to the deletion server; refusals the user can act on are shown as they are; the success message uses DHIS2's counts.
 */
describe("UploadsTableBody delete feedback", { timeout: 20_000 }, () => {
    beforeEach(() => vi.clearAllMocks());

    const FILES_LEFT = "UPLOAD DELETED, FILES LEFT: upload up-1: HTTP 503";
    const errorShown = () => snackbar.error.mock.calls.map(call => String(call[0])).join("\n");

    it("record deleted, documents left: they are queued for the deletion server and the list is refreshed", async () => {
        const { setToAsyncDeletions, refreshUploads } = renderList({
            moduleName: "EGASP",
            rows: [row("up-1", "EGASP", "VALIDATED")],
            failingRecordDelete: "up-1",
            recordDeleteError: FILES_LEFT,
        });

        await deleteUpload("up-1.csv");

        await waitFor(() => expect(snackbar.error).toHaveBeenCalled());
        expect(setToAsyncDeletions).toHaveBeenCalledWith("up-1");
        expect(errorShown()).toContain("GLASS will remove the file automatically");
        expect(errorShown()).toContain("HTTP 503");
        expect(snackbar.info).not.toHaveBeenCalled(); // no success message for a half-finished delete
        expect(refreshUploads).toHaveBeenCalled();
        expect(isLoadingScreenShown()).toBe(false);
    });

    it("record deleted, documents left and the queue write fails: the user is told to contact the GLASS team", async () => {
        renderList({
            moduleName: "EGASP",
            rows: [row("up-1", "EGASP", "VALIDATED")],
            failingRecordDelete: "up-1",
            recordDeleteError: FILES_LEFT,
            queueError: "DataStore write failed",
        });

        await deleteUpload("up-1.csv");

        await waitFor(() => expect(errorShown()).toContain("Please contact the GLASS team so they can remove it."));
        expect(isLoadingScreenShown()).toBe(false);
    });

    it("record not deleted: nothing is queued, the user is told to delete again, and the list is refreshed", async () => {
        const { setToAsyncDeletions, refreshUploads } = renderList({
            moduleName: "EGASP",
            rows: [row("up-1", "EGASP", "VALIDATED")],
            failingRecordDelete: "up-1",
        });

        await deleteUpload("up-1.csv");

        await waitFor(() => expect(errorShown()).toContain("It is still in the list: delete it again to finish."));
        expect(setToAsyncDeletions).not.toHaveBeenCalled();
        expect(refreshUploads).toHaveBeenCalled();
    });

    it("an E1100 refusal is shown as it is and nothing else is deleted", async () => {
        const refused = getDeleteImportSummary({
            total: 150,
            remaining: Array(150).fill("x"),
            failures: ["User: `u`, is lacking F_TEI_CASCADE_DELETE authority to delete TrackedEntity: `x`"],
        });
        const { deleteByUploadId } = renderList({
            moduleName: "AMR - Fungal",
            rows: [row("up-1", "RIS Fungal", "VALIDATED")],
            primarySummary: refused,
        });

        await deleteUpload("up-1.csv");

        await waitFor(() => expect(errorShown()).toMatch(/^This account is not allowed to delete these records:/));
        expect(errorShown()).not.toMatch(/Please try again/);
        expect(deleteByUploadId).not.toHaveBeenCalled();
    });

    it("the success message counts what DHIS2 deleted, not the file's rows", async () => {
        renderList({
            moduleName: "EGASP",
            rows: [row("up-1", "EGASP", "VALIDATED")],
            primarySummary: { ...deleted, importCount: { ...deleted.importCount, deleted: 0, total: 0 } },
        });

        await deleteUpload("up-1.csv");

        await waitFor(() =>
            expect(snackbar.info).toHaveBeenCalledWith("No stored records were found to delete for the EGASP file.")
        );
    });
});
