import { render, screen } from "@testing-library/react";
import { vi } from "vitest";
import { GlassModule } from "../../../../domain/entities/GlassModule";
import { OpenDataSubmissions } from "../OpenDataSubmissions";

/*
 * The landing page with one blocked submission (MF-10): a notice names it, with the reference to quote; it gets no card,
 * and the other open submissions keep theirs.
 */

const snackbar = { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() };

vi.mock("@eyeseetea/d2-ui-components", async importOriginal => ({
    ...(await importOriginal<typeof import("@eyeseetea/d2-ui-components")>()),
    useSnackbar: () => snackbar,
}));
vi.mock("../../module-card/ModuleCard", () => ({
    ModuleCard: ({ period, module }: { period: string; module: { name: string } }) => (
        <div data-testid="card">{`${module.name} ${period}`}</div>
    ),
}));
const hook = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock("../../../hooks/useOpenDataSubmissionsByOrgUnit", () => ({
    useOpenDataSubmissionsByOrgUnit: () => hook.current,
}));

const module = { id: "AMC", name: "AMC" } as GlassModule;
const open = { id: "ok", module: "AMC", orgUnit: "ou1", period: "2024", status: "NOT_COMPLETED", statusHistory: [] };

describe("OpenDataSubmissions with a blocked submission", () => {
    it("shows the notice with the country text and the reference, and no card for the blocked one", () => {
        hook.current = {
            kind: "loaded",
            data: {
                open: [{ dataSubmission: open, module }],
                blocked: [{ id: "ref12345678", period: "2023", moduleName: "AMC" }],
            },
        };

        render(<OpenDataSubmissions />);

        expect(screen.getAllByTestId("card").map(card => card.textContent)).toEqual(["AMC 2024"]);
        expect(screen.getByRole("alert").textContent).toContain("AMC");
        expect(screen.getByRole("alert").textContent).toContain("Blocked: needs GLASS support");
        expect(screen.getByRole("alert").textContent).toContain("ref12345678");
        expect(screen.getByRole("alert").textContent).toContain("2023");
    });

    it("shows no notice when nothing is blocked", () => {
        hook.current = { kind: "loaded", data: { open: [{ dataSubmission: open, module }], blocked: [] } };

        render(<OpenDataSubmissions />);

        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.getAllByTestId("card")).toHaveLength(1);
    });
});
