import { DataSubmissionsRead, GlassDataSubmission } from "../../../domain/entities/GlassDataSubmission";
import { toDataSubmissionRows } from "../useGlassDataSubmissionsByModuleAndOU";
import { splitOpenDataSubmissions } from "../useOpenDataSubmissionsByOrgUnit";

/*
 * What the two list hooks hand to the screens when one submission is blocked (MF-10): the blocked one is a row with no
 * status, the diagnostic never leaves the hook, and a blocked submission is never an open card.
 */

const DIAGNOSTIC =
    "Data submission bad: a status change was deleted after the current status was set: PENDING_APPROVAL (2026-11-30T09:12:01.123) was deleted: DHIS2 last changed it at 2026-12-01 by country_user_x";

const submission = (id: string, overrides: Partial<GlassDataSubmission> = {}): GlassDataSubmission => ({
    id,
    module: "AMC",
    orgUnit: "ou1",
    period: "2023",
    status: "COMPLETE",
    statusHistory: [],
    ...overrides,
});

const read: DataSubmissionsRead = {
    submissions: [submission("old", { period: "2022" }), submission("new", { period: "2025" })],
    blocked: [{ id: "bad", module: "AMC", orgUnit: "ou1", period: "2024", diagnostic: DIAGNOSTIC }],
};

describe("toDataSubmissionRows", () => {
    it("lists the blocked submission among the others, newest period first, with no status and no diagnostic", () => {
        const rows = toDataSubmissionRows(read);

        expect(rows).toEqual([
            { kind: "submission", id: "new", period: "2025", status: "COMPLETE" },
            { kind: "blocked", id: "bad", period: "2024", status: "BLOCKED" },
            { kind: "submission", id: "old", period: "2022", status: "COMPLETE" },
        ]);
        expect(JSON.stringify(rows)).not.toMatch(/country_user_x|deleted|PENDING_APPROVAL|2026-/);
    });

    it("keeps the row of a submission with a status exactly as before when nothing is blocked", () => {
        expect(toDataSubmissionRows({ submissions: [submission("a")], blocked: [] })).toEqual([
            { kind: "submission", id: "a", period: "2023", status: "COMPLETE" },
        ]);
    });
});

describe("splitOpenDataSubmissions", () => {
    const modules = [{ id: "AMC", name: "AMC" }] as Parameters<typeof splitOpenDataSubmissions>[1];
    const open = (id: string, status: GlassDataSubmission["status"]) => submission(id, { period: "2024", status });

    it("makes cards of the open submissions of accessible modules and a notice entry of each blocked one, never a card", () => {
        const result = splitOpenDataSubmissions(
            {
                submissions: [open("a", "NOT_COMPLETED"), open("done", "APPROVED")],
                blocked: [
                    { id: "bad", module: "AMC", orgUnit: "ou1", period: "2024", diagnostic: DIAGNOSTIC },
                    { id: "hidden", module: "OTHER", orgUnit: "ou1", period: "2024", diagnostic: DIAGNOSTIC },
                ],
            },
            modules
        );

        expect(result.open.map(item => item.dataSubmission.id)).toEqual(["a"]);
        expect(result.blocked).toEqual([{ id: "bad", period: "2024", moduleName: "AMC" }]);
        expect(JSON.stringify(result)).not.toMatch(/country_user_x|deleted/);
    });
});
