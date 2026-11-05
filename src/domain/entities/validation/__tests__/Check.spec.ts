import { describe, expect, it, vi } from "vitest";
import { Check, checksToMarkdown, runChecks } from "../Check";

type Row = { line: number; value: string };

const info = { rules: ["RULE_A"], fields: ["value"], description: "d", reason: "r" };
const lineOf = (row: Row) => row.line;

describe("runChecks", () => {
    it("blocks on required and error entries, not on clear and warning ones, and groups lines by message", () => {
        const say = (kind: Check<Row>["kind"]): Check<Row> => ({
            ...info,
            kind,
            enabled: true,
            run: row => (row.value === "x" ? [kind] : []),
        });
        const checks = (["required", "error", "clear", "warning", "derived"] as const).map(say);
        const rows = [
            { line: 2, value: "x" },
            { line: 3, value: "y" },
            { line: 5, value: "x" },
        ];

        expect(runChecks(rows, checks, lineOf)).toEqual({
            blockingErrors: [
                { error: "required", count: 2, lines: [2, 5] },
                { error: "error", count: 2, lines: [2, 5] },
            ],
            nonBlockingErrors: [
                { error: "clear", count: 2, lines: [2, 5] },
                { error: "warning", count: 2, lines: [2, 5] },
                { error: "derived", count: 2, lines: [2, 5] },
            ],
        });
    });

    it("never runs a switched-off entry", () => {
        const run = vi.fn(() => ["should not appear"]);
        // A switched-off entry has no `run` by type; one is forced in to prove the runner does not call it.
        const switchedOff = { ...info, kind: "error", enabled: false, run } as unknown as Check<Row>;

        expect(runChecks([{ line: 2, value: "x" }], [switchedOff], lineOf)).toEqual({
            blockingErrors: [],
            nonBlockingErrors: [],
        });
        expect(run).not.toHaveBeenCalled();
    });

    it("runs the entries in list order on the same row", () => {
        const setValue: Check<Row> = {
            ...info,
            kind: "derived",
            enabled: true,
            run: row => {
                row.value = "changed";
                return [];
            },
        };
        const readValue: Check<Row> = { ...info, kind: "warning", enabled: true, run: row => [row.value] };

        expect(runChecks([{ line: 2, value: "x" }], [setValue, readValue], lineOf).nonBlockingErrors).toEqual([
            { error: "changed", count: 1, lines: [2] },
        ]);
    });
});

describe("checksToMarkdown", () => {
    it("prints one row per entry, marks switched-off ones and counts distinct rules", () => {
        const markdown = checksToMarkdown<Row>("TEST", [
            { ...info, kind: "error", enabled: true, run: () => [], description: "a | b" },
            { ...info, rules: ["RULE_A", "RULE_B"], kind: "warning", enabled: false },
        ]);

        expect(markdown).toContain("2 entries standing for 2 DHIS2 rules");
        expect(markdown).toContain("| 1 | error | yes | a \\| b | value | r | 1 | RULE_A |");
        expect(markdown).toContain("| 2 | warning | **no** | d | value | r | 2 | RULE_A, RULE_B |");
    });
});
