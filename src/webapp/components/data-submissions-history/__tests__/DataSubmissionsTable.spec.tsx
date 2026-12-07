import { createMemoryHistory } from "history";
import { Router } from "react-router-dom";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { vi } from "vitest";
import { DataSubmissionsRead } from "../../../../domain/entities/GlassDataSubmission";
import { toDataSubmissionRows } from "../../../hooks/useGlassDataSubmissionsByModuleAndOU";
import { DataSubmissionsTable } from "../DataSubmissionsTable";

/*
 * The History table with one blocked submission (MF-10): the row is visible, says only what a country may read, cannot
 * be opened and has no status.
 */

const DIAGNOSTIC =
    "Data submission bad: a status change was deleted after the current status was set: PENDING_APPROVAL was deleted: DHIS2 last changed it at 2026-12-01 by country_user_x";
const read: DataSubmissionsRead = {
    submissions: [{ id: "good", module: "AMC", orgUnit: "ou1", period: "2023", status: "COMPLETE", statusHistory: [] }],
    blocked: [{ id: "bad", module: "AMC", orgUnit: "ou1", period: "2024", diagnostic: DIAGNOSTIC }],
};

function renderTable() {
    const history = createMemoryHistory({ initialEntries: ["/history"] });
    render(
        <Router history={history}>
            <DataSubmissionsTable items={toDataSubmissionRows(read)} sortByColumn={vi.fn()} />
        </Router>
    );
    return history;
}

describe("DataSubmissionsTable with a blocked submission", () => {
    it("G-14: shows the blocked row with the country text, no chevron, and a click does not navigate", async () => {
        const history = renderTable();
        const row = screen.getByText("2024").closest("tr") as HTMLElement;

        expect(row.textContent).toContain("Blocked: needs GLASS support");
        expect(row.querySelector(".cta")).toBeNull();
        await userEvent.click(row);

        expect(history.location.pathname).toBe("/history");
    });

    it("still opens a normal row", async () => {
        const history = renderTable();

        await userEvent.click(screen.getByText("2023"));

        expect(history.location.pathname).toBe("/current-data-submission/");
        expect(history.location.search).toBe("?period=2023");
    });

    it("G-11: nothing on the page carries the diagnostic, a status history, a date or a DHIS2 user name", () => {
        renderTable();

        expect(document.body.textContent).not.toMatch(/country_user_x|deleted|PENDING_APPROVAL|2026-|updated/i);
    });
});
