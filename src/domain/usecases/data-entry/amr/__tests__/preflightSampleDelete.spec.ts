import { describe, expect, it } from "vitest";
import { DataValue } from "../../../../entities/data-entry/DataValue";
import {
    MAX_PROBLEMS_SHOWN,
    orgUnitPeriodPairs,
    parseWholeCount,
    preflightSampleDelete,
    refusalErrors,
    sampleDeleteRefusalKind,
    unreadableErrors,
    validStoredValues,
} from "../preflightSampleDelete";
import { getDefaultErrorImportSummary } from "../../../../entities/data-entry/ImportSummary";

const cell = (n: number, value: string, overrides: Partial<DataValue> = {}): DataValue => ({
    orgUnit: "ou-a",
    period: "2025",
    dataElement: `de-${n}`,
    categoryOptionCombo: "coc-1",
    attributeOptionCombo: "aoc-ds1",
    value,
    ...overrides,
});

describe("parseWholeCount", () => {
    it.each([
        ["5", "5"],
        ["0", "0"],
        ["5.0", "5"],
        ["5.00", "5"],
        ["05", "5"],
        ["000", "0"],
        [" 12 ", "12"],
        ["12345678901234567890", "12345678901234567890"],
    ])("reads %j as the count %s", (value, count) => expect(parseWholeCount(value)).toBe(count));

    it.each(["", " ", "NaN", "abc", "2.5", "5.1", "-3", "+3", "1e3", "1,567", "5.", ".5", "0x10"])(
        "does not read %j as a count",
        value => expect(parseWholeCount(value)).toBeUndefined()
    );

    it("does not read a missing value or a number as a count (only DHIS2's text)", () => {
        expect(parseWholeCount(undefined)).toBeUndefined();
        expect(parseWholeCount(null)).toBeUndefined();
        expect(parseWholeCount(5)).toBeUndefined();
    });

    it("keeps 0 apart from missing", () => {
        expect(parseWholeCount("0")).toBe("0");
        expect(parseWholeCount("")).toBeUndefined();
    });
});

describe("preflightSampleDelete", () => {
    it("lets exact matches through, 5 against 5.0 too, and a real zero against a stored zero", () => {
        const candidates = [cell(1, "5"), cell(2, "5"), cell(3, "0")];
        const stored = [cell(1, "5"), cell(2, "5.0"), cell(3, "0")];
        expect(preflightSampleDelete(candidates, stored)).toEqual({ kind: "safe", toDelete: candidates, notStored: 0 });
    });

    it("drops a cell DHIS2 holds nothing for, counting it, and never reads that as a zero or as another cell", () => {
        const candidates = [cell(1, "5"), cell(2, "0"), cell(3, "7")];
        const stored = [cell(1, "5"), cell(3, "7")];
        expect(preflightSampleDelete(candidates, stored)).toEqual({
            kind: "safe",
            toDelete: [candidates[0], candidates[2]],
            notStored: 1,
        });
    });

    it("does not let a stored value of another coordinate stand in for a missing one", () => {
        const candidates = [cell(1, "5")];
        const otherCells = [
            cell(1, "5", { orgUnit: "ou-b" }),
            cell(1, "5", { period: "2024" }),
            cell(1, "5", { dataElement: "de-9" }),
            cell(1, "5", { categoryOptionCombo: "coc-2" }),
            cell(1, "5", { attributeOptionCombo: "aoc-ds2" }),
        ];
        expect(preflightSampleDelete(candidates, otherCells)).toEqual({ kind: "safe", toDelete: [], notStored: 1 });
    });

    it("refuses everything when 1 of 10 differs: no cell of the nine exact ones is returned", () => {
        const candidates = Array.from({ length: 10 }, (_v, n) => cell(n, "5"));
        const stored = candidates.map((c, n) => (n === 9 ? { ...c, value: "7" } : c));
        const result = preflightSampleDelete(candidates, stored);
        expect(result.kind).toBe("refused");
        if (result.kind === "refused") {
            expect(result.problems).toEqual([{ cell: candidates[9], reason: "changed", expected: "5", found: "7" }]);
        }
    });

    it.each([
        ["a stored 0 against a file 7", "7", "0", "changed"],
        ["a file 0 against a stored 7", "0", "7", "changed"],
        ["a stored value that is not a count", "5", "abc", "stored-not-a-count"],
        ["a stored decimal", "5", "5.5", "stored-not-a-count"],
        ["a stored negative", "5", "-5", "stored-not-a-count"],
        ["a stored empty text", "5", "", "stored-not-a-count"],
        ["a file value NaN against a stored value", "NaN", "5", "file-not-a-count"],
        ["a file value that is empty against a stored value", "", "0", "file-not-a-count"],
        ["a file decimal against a stored value", "2.5", "2", "file-not-a-count"],
    ])("refuses %s", (_name, expected, found, reason) => {
        const candidates = [cell(1, expected)];
        const result = preflightSampleDelete(candidates, [cell(1, found)]);
        expect(result).toEqual({ kind: "refused", problems: [{ cell: candidates[0], reason, expected, found }] });
    });

    it("does not refuse a file value that is not a count when DHIS2 holds nothing there", () => {
        expect(preflightSampleDelete([cell(1, "NaN"), cell(2, "")], [])).toEqual({
            kind: "safe",
            toDelete: [],
            notStored: 2,
        });
    });

    it("refuses a cell DHIS2 returns twice", () => {
        const result = preflightSampleDelete([cell(1, "5")], [cell(1, "5"), cell(1, "5")]);
        expect(result.kind === "refused" && result.problems.map(p => p.reason)).toEqual(["stored-twice"]);
    });

    it.each(["orgUnit", "period", "dataElement", "categoryOptionCombo", "attributeOptionCombo"] as const)(
        "refuses a cell with no %s, even when it looks held",
        part => {
            const candidate = cell(1, "5", { [part]: "" });
            const result = preflightSampleDelete([candidate], [candidate]);
            expect(result.kind === "refused" && result.problems.map(p => p.reason)).toEqual(["cell-not-addressable"]);
        }
    );

    it("refuses a coordinate the file repeats with different values, accepts one repeated with the same value", () => {
        const stored = [cell(1, "5")];
        expect(preflightSampleDelete([cell(1, "3"), cell(1, "5")], stored).kind).toBe("refused");
        expect(preflightSampleDelete([cell(1, "5"), cell(1, "5.0")], stored).kind).toBe("safe");
    });

    it("never returns a cell that was not a candidate", () => {
        const stored = [cell(1, "5"), cell(2, "5"), cell(3, "5")];
        const result = preflightSampleDelete([cell(2, "5")], stored);
        expect(result.kind === "safe" && result.toDelete).toEqual([cell(2, "5")]);
    });

    it("takes the expected value from the evidence given, so a write record can replace the file's value", () => {
        const candidates = [cell(1, "5")];
        const stored = [cell(1, "9")];
        expect(preflightSampleDelete(candidates, stored).kind).toBe("refused");
        expect(preflightSampleDelete(candidates, stored, () => "9")).toEqual({
            kind: "safe",
            toDelete: candidates,
            notStored: 0,
        });
    });

    it("checks every organisation unit and period it is given", () => {
        const candidates = [cell(1, "5"), cell(1, "5", { period: "2024" }), cell(1, "5", { orgUnit: "ou-b" })];
        const stored = [cell(1, "5"), cell(1, "5", { period: "2024" }), cell(1, "6", { orgUnit: "ou-b" })];
        expect(preflightSampleDelete(candidates, stored).kind).toBe("refused");
    });

    it("has nothing to refuse or delete when there are no candidates", () => {
        expect(preflightSampleDelete([], [cell(1, "5")])).toEqual({ kind: "safe", toDelete: [], notStored: 0 });
    });
});

describe("orgUnitPeriodPairs", () => {
    it("lists each organisation unit and period once, in order of appearance, skipping those that cannot be read", () => {
        const candidates = [
            cell(1, "5"),
            cell(2, "5"),
            cell(1, "5", { period: "2024" }),
            cell(1, "5", { orgUnit: "ou-b" }),
            cell(1, "5", { orgUnit: "" }),
            cell(1, "5", { period: "" }),
        ];
        expect(orgUnitPeriodPairs(candidates)).toEqual([
            { orgUnit: "ou-a", period: "2025" },
            { orgUnit: "ou-a", period: "2024" },
            { orgUnit: "ou-b", period: "2025" },
        ]);
    });
});

describe("validStoredValues", () => {
    it("accepts a list of complete values, and an empty list", () => {
        expect(validStoredValues([cell(1, "5")])).toEqual([cell(1, "5")]);
        expect(validStoredValues([])).toEqual([]);
    });

    it.each([
        ["undefined", undefined],
        ["null", null],
        ["text", "oops"],
        ["an object", { dataValues: [] }],
        ["a number value", [{ ...cell(1, "5"), value: 5 }]],
        ["a missing coordinate part", [{ ...cell(1, "5"), attributeOptionCombo: undefined }]],
        ["a null entry", [cell(1, "5"), null]],
    ])("rejects %s", (_name, response) => expect(validStoredValues(response)).toBeUndefined());
});

describe("refusalErrors", () => {
    it("leads with the count and says nothing was deleted, then lists at most the first problems per reason", () => {
        const problems = Array.from({ length: 30 }, (_v, n) => ({
            cell: cell(n, "5"),
            reason: "changed" as const,
            expected: "5",
            found: "7",
        }));
        const [lead, changed, ...rest] = refusalErrors(problems, 40);

        expect(rest).toEqual([]);
        expect(lead?.error).toContain("Nothing was deleted: 30 of the 40 values");
        expect(lead?.count).toBe(30);
        expect(changed?.count).toBe(30);
        expect(changed?.error.split("; ")).toHaveLength(MAX_PROBLEMS_SHOWN);
    });

    it("does not call a matching value this upload's data", () => {
        const text = refusalErrors([{ cell: cell(1, "5"), reason: "changed", expected: "5", found: "7" }], 1)
            .map(e => e.error)
            .join(" ");
        expect(text).not.toMatch(/this upload's data|owned|owner/i);
    });
});

describe("sampleDeleteRefusalKind", () => {
    const problem = { cell: cell(1, "5"), reason: "changed" as const, expected: "5", found: "7" };
    const summaryOf = (blockingErrors: Array<{ error: string; count: number }>) =>
        getDefaultErrorImportSummary({ blockingErrors });

    it("recognises the two refusals the preflight writes", () => {
        expect(sampleDeleteRefusalKind(summaryOf(refusalErrors([problem], 6)))).toBe("changed-values");
        expect(sampleDeleteRefusalKind(summaryOf(unreadableErrors("404 Not Found")))).toBe("unreadable");
    });

    it("recognises neither a success, a missing summary, nor any other ERROR", () => {
        const success = { status: "SUCCESS", blockingErrors: refusalErrors([problem], 6) };
        expect(sampleDeleteRefusalKind(success)).toBeUndefined();
        expect(sampleDeleteRefusalKind(undefined)).toBeUndefined();
        expect(sampleDeleteRefusalKind(summaryOf([]))).toBeUndefined();
        expect(sampleDeleteRefusalKind(summaryOf([{ error: "An error occured", count: 1 }]))).toBeUndefined();
        expect(
            sampleDeleteRefusalKind(summaryOf([{ error: "Nothing was deleted: other reason", count: 1 }]))
        ).toBeUndefined();
    });
});
