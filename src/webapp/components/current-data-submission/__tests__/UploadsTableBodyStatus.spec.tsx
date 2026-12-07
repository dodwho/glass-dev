import { vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Table } from "@material-ui/core";
import OldMuiThemeProvider from "material-ui/styles/MuiThemeProvider";
import muiThemeLegacy from "../../../pages/app/themes/dhis2-legacy.theme";
import { Future } from "../../../../domain/entities/Future";
import { GlassAsyncDeletion } from "../../../../domain/entities/GlassAsyncDeletions";
import { GlassAsyncUpload } from "../../../../domain/entities/GlassAsyncUploads";
import { GlassUploadsStatus } from "../../../../domain/entities/GlassUploads";
import { UploadsDataItem } from "../../../entities/uploads";
import { AppContext, AppContextState } from "../../../contexts/app-context";
import { CurrentModuleContext, defaultModuleContextState } from "../../../contexts/current-module-context";
import { UploadsTableBody } from "../UploadsTableBody";

/*
 * The Status cell of the list of uploads: what each upload is called, and what the user is told. IMPORTED is a stored
 * status kept as it is; only the words shown for it depend on the module and on what the upload record holds.
 * All data here is synthetic.
 */

vi.mock("@eyeseetea/d2-ui-components", async importOriginal => ({
    ...(await importOriginal<typeof import("@eyeseetea/d2-ui-components")>()),
    useSnackbar: () => ({ error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() }),
}));
vi.mock("../../../hooks/useStatusDataSubmission", () => ({
    useStatusDataSubmission: () => ({
        kind: "loaded",
        data: { title: "NOT COMPLETED", status: "NOT_COMPLETED" },
    }),
}));
vi.mock("../../../hooks/useGlassCaptureAccess", () => ({ useGlassCaptureAccess: () => true }));
/** The deletion queue the page reads; tests set it. */
const queue = vi.hoisted(() => ({ current: [] as GlassAsyncDeletion[] }));
vi.mock("../../../hooks/useGlassUploadsAsyncDeletions", () => ({
    useGlassUploadsAsyncDeletions: () => ({
        asyncDeletions: { kind: "loaded", data: queue.current },
        setToAsyncDeletions: () => {},
    }),
}));
vi.mock("../../../hooks/useGlassModule", () => ({
    useGlassModule: () => ({ kind: "loaded", data: { name: "module", maxNumberOfRowsToSyncDeletion: 1000 } }),
}));
vi.mock("../Questionnaires", () => ({ useQuestionnaires: () => [undefined] }));

const row = (id: string, status: GlassUploadsStatus, extra: Partial<UploadsDataItem> = {}): UploadsDataItem => ({
    id,
    batchId: "DS1",
    countryCode: "xx",
    fileType: "RIS File",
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
    correspondingRisUploadId: "",
    ...extra,
});

const blockingSummary = {
    nonBlockingErrors: [],
    blockingErrors: [{ error: "Value 5 for cell A was ignored by DHIS2", count: 1 }],
};

function renderList(options: { moduleName: string; rows: UploadsDataItem[]; asyncUploads?: GlassAsyncUpload[] }) {
    const { moduleName, rows, asyncUploads = [] } = options;
    const compositionRoot = {
        glassUploads: {
            getImportSummaries: () => Future.success({ importSummary: blockingSummary }),
            removeAsyncUploadById: () => Future.success(undefined),
        },
    };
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
                            allUploads={rows}
                            refreshUploads={() => {}}
                            refreshAsyncUploads={() => {}}
                            asyncUploads={asyncUploads}
                            showComplete={false}
                        />
                    </Table>
                </CurrentModuleContext.Provider>
            </AppContext.Provider>
        </OldMuiThemeProvider>
    );
}

/** The Status cell of the row for this file: the cell just before the one holding the file name. */
function statusCell(fileName: string): HTMLElement {
    return (screen.getByText(fileName).closest("td") as HTMLElement).previousElementSibling as HTMLElement;
}

const NON_AMC = "AMR - Individual";
const IMPORTED_WITH_ERRORS = "IMPORTED WITH ERRORS - DATA MAY BE IN GLASS";

describe("UploadsTableBody status label", () => {
    afterEach(() => {
        queue.current = [];
    });

    it.each<[GlassUploadsStatus, string]>([
        ["UPLOADED", "UPLOADED"],
        ["VALIDATED", "VALIDATED"],
        ["COMPLETED", "COMPLETED"],
    ])("keeps the existing label for a %s upload", (status, label) => {
        renderList({ moduleName: NON_AMC, rows: [row("u-1", status)] });

        expect(statusCell("u-1.csv").textContent).toBe(label);
    });

    it("keeps IMPORTED for an AMC upload, where IMPORTED is a step before the calculation", () => {
        renderList({ moduleName: "AMC", rows: [row("u-1", "IMPORTED", { hasImportSummary: true })] });

        expect(statusCell("u-1.csv").textContent).toBe("IMPORTED");
    });

    it("says an IMPORTED upload with a saved error summary has errors and may hold data", () => {
        renderList({ moduleName: NON_AMC, rows: [row("u-1", "IMPORTED", { hasImportSummary: true })] });

        expect(statusCell("u-1.csv").textContent).toBe(IMPORTED_WITH_ERRORS);
    });

    it("does not call an IMPORTED upload without an error summary failed, but still warns about the data", () => {
        renderList({ moduleName: NON_AMC, rows: [row("u-1", "IMPORTED")] });

        const text = statusCell("u-1.csv").textContent ?? "";
        expect(text).toBe("IMPORTED - DATA MAY BE IN GLASS");
        expect(text).not.toMatch(/error|fail/i);
    });

    it("uses the same words in the visible label and in its tooltip", () => {
        renderList({ moduleName: NON_AMC, rows: [row("u-1", "IMPORTED", { hasImportSummary: true })] });

        const labelled = statusCell("u-1.csv").querySelector("[title]") as HTMLElement;
        expect(labelled.textContent).toBe(IMPORTED_WITH_ERRORS);
        expect(labelled.title.startsWith(IMPORTED_WITH_ERRORS)).toBe(true);
        expect(labelled.title).toContain("may already be in GLASS");
        expect(labelled.title).toContain("delete this upload");
    });

    it("tells waiting to be imported apart from importing", () => {
        renderList({
            moduleName: NON_AMC,
            rows: [row("u-1", "UPLOADED"), row("u-2", "UPLOADED")],
            asyncUploads: [
                { uploadId: "u-1", type: "primary", attempts: 0, status: "PENDING" },
                { uploadId: "u-2", type: "primary", attempts: 0, status: "UPLOADING" },
            ],
        });

        expect(statusCell("u-1.csv").textContent).toBe("MARKED TO BE UPLOADED");
        expect(statusCell("u-2.csv").textContent).toBe("UPLOADING ASYNC IN PROGRESS");
    });

    it("tells an import whose result was not confirmed apart from a plain UPLOADED upload", () => {
        renderList({
            moduleName: NON_AMC,
            rows: [row("u-1", "UPLOADED", { eventListFileId: "list-1" }), row("u-2", "UPLOADED")],
        });

        expect(statusCell("u-1.csv").textContent).toBe("IMPORT NOT CONFIRMED");
        expect(statusCell("u-2.csv").textContent).toBe("UPLOADED");
    });

    it("does not call an import not confirmed once its data was deleted", () => {
        renderList({
            moduleName: NON_AMC,
            rows: [row("u-1", "UPLOADED", { eventListFileId: "list-1", eventListDataDeleted: true })],
        });

        expect(statusCell("u-1.csv").textContent).toBe("UPLOADED");
    });

    it("tells a queued deletion apart from a deletion that is running", () => {
        queue.current = [
            { uploadId: "u-1", attempts: 0, status: "PENDING" },
            { uploadId: "u-2", attempts: 1, status: "DELETING" },
        ];
        renderList({ moduleName: NON_AMC, rows: [row("u-1", "VALIDATED"), row("u-2", "VALIDATED")] });

        expect(statusCell("u-1.csv").textContent).toBe("DELETE QUEUED");
        expect(statusCell("u-2.csv").textContent).toBe("DELETING");
    });

    it("shows a failed deletion in the status, says what to do, and keeps the delete button disabled", () => {
        renderList({ moduleName: NON_AMC, rows: [row("u-1", "IMPORTED", { errorAsyncDeleting: true })] });

        const cell = statusCell("u-1.csv");
        expect(cell.textContent).toBe("DELETE FAILED - CONTACT GLASS TEAM");
        expect((cell.querySelector("[title]") as HTMLElement).title).toContain("Nothing was marked as deleted");
        const deleteButton = Array.from((cell.closest("tr") as HTMLElement).querySelectorAll("button")).find(button =>
            /error deleting/.test(button.textContent ?? "")
        );
        expect(deleteButton?.disabled).toBe(true);
    });

    it("shows a status it does not know, in capitals, without failing", () => {
        renderList({ moduleName: NON_AMC, rows: [row("u-1", "something_new" as GlassUploadsStatus)] });

        expect(statusCell("u-1.csv").textContent).toBe("SOMETHING_NEW");
    });

    it("opens the error summary of an IMPORTED upload with a first line about the data in GLASS", async () => {
        renderList({ moduleName: NON_AMC, rows: [row("u-1", "IMPORTED", { hasImportSummary: true })] });

        await userEvent.click(statusCell("u-1.csv"));

        await waitFor(() => expect(screen.getByText(/Value 5 for cell A was ignored/)).toBeTruthy());
        expect(
            screen.getByText(
                "Some data from this file may already be in GLASS. Delete this upload before uploading the file again."
            )
        ).toBeTruthy();
    });
});
