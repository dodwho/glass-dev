import { vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Table } from "@material-ui/core";
import { Future } from "../../../../domain/entities/Future";
import { AppContext, AppContextState } from "../../../contexts/app-context";
import { CurrentModuleContext, defaultModuleContextState } from "../../../contexts/current-module-context";
import { DataFileHistoryItemProps } from "../DataFileTable";
import { DataFileTableBody } from "../DataFileTableBody";

/*
 * The upload lists no longer download the summary files: the arrow on a row comes from hasImportSummary, and the
 * file is read when the row is clicked. An unreadable file shows a message and does not break the table.
 */

const snackbar = { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() };

vi.mock("@eyeseetea/d2-ui-components", async importOriginal => ({
    ...(await importOriginal<typeof import("@eyeseetea/d2-ui-components")>()),
    useSnackbar: () => snackbar,
}));

const row = (id: string, hasImportSummary: boolean): DataFileHistoryItemProps => ({
    id,
    batchId: "batch",
    countryCode: "fra",
    fileType: "RIS",
    fileId: `file-${id}`,
    fileName: `${id}.csv`,
    inputLineNb: 0,
    outputLineNb: 0,
    period: "2024",
    specimens: [],
    status: "COMPLETED",
    uploadDate: "2024-05-01T10:00:00",
    dataSubmission: "submission",
    module: "module1",
    hasImportSummary,
});

function renderRows(
    rows: DataFileHistoryItemProps[],
    getImportSummaries: (id: string) => ReturnType<typeof Future.success> | ReturnType<typeof Future.error>
) {
    const compositionRoot = { glassUploads: { getImportSummaries: vi.fn(getImportSummaries) } };
    render(
        <AppContext.Provider value={{ compositionRoot } as unknown as AppContextState}>
            <CurrentModuleContext.Provider value={defaultModuleContextState}>
                <Table>
                    <DataFileTableBody rows={rows} />
                </Table>
            </CurrentModuleContext.Provider>
        </AppContext.Provider>
    );
    return compositionRoot.glassUploads.getImportSummaries;
}

describe("DataFileTableBody import summaries", () => {
    beforeEach(() => vi.clearAllMocks());

    it("reads no summary file while listing rows", () => {
        const getImportSummaries = renderRows([row("a", true), row("b", false)], () => Future.success({}));

        expect(getImportSummaries).not.toHaveBeenCalled();
    });

    it("shows the arrow only on rows that have a summary", () => {
        renderRows([row("a", true), row("b", false)], () => Future.success({}));

        const hasArrow = Array.from(document.querySelectorAll("tr")).map(tr => !!tr.querySelector("td:last-child svg"));
        expect(hasArrow).toEqual([true, false]);
    });

    it("reads the summary of the clicked row and opens it", async () => {
        const getImportSummaries = renderRows([row("a", true)], () =>
            Future.success({ importSummary: { nonBlockingErrors: [], blockingErrors: [] } })
        );

        await userEvent.click(screen.getByText("a.csv"));

        await waitFor(() => expect(screen.getByText("Data imported without errors")).toBeTruthy());
        expect(getImportSummaries).toHaveBeenCalledExactlyOnceWith("a");
    });

    it("does nothing when a row without a summary is clicked", async () => {
        const getImportSummaries = renderRows([row("b", false)], () => Future.success({}));

        await userEvent.click(screen.getByText("b.csv"));

        expect(getImportSummaries).not.toHaveBeenCalled();
        expect(snackbar.error).not.toHaveBeenCalled();
    });

    it("tells the user when the summary cannot be read, and keeps the table", async () => {
        renderRows([row("a", true)], () => Future.error("HTTP 500"));

        await userEvent.click(screen.getByText("a.csv"));

        await waitFor(() =>
            expect(snackbar.error).toHaveBeenCalledWith("The import summary of this upload could not be read: HTTP 500")
        );
        expect(screen.getByText("a.csv")).toBeTruthy();
    });
});
