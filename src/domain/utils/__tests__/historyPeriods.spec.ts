import { readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    HistoryRule,
    asOfFromDate,
    expectedHistoryPeriods,
    hasHistoryPage,
    historyRuleFromModule,
    moduleHistory,
    openPeriod,
    parseAsOf,
} from "../historyPeriods";
import golden from "./historyPeriods.golden.json";

/*
 * Which periods every module must have in its History. Every test passes the date in; none reads the real clock
 * (T21 sets the system clock to 1999 to prove the function ignores it).
 */

const asOf = (iso: string) => parseAsOf(iso);
const years = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, i) => String(from - i));

const yearly: HistoryRule = { periodType: "YEARLY" };
const quarterly: HistoryRule = { periodType: "QUARTERLY" };

const T5 = ["2026Q3", "2026Q2", "2026Q1", ...years(2025, 2019).flatMap(y => [4, 3, 2, 1].map(q => `${y}Q${q}`))];

afterEach(() => vi.useRealTimers());

describe("expectedHistoryPeriods: annual modules", () => {
    it("T1 standard 7 years", () => {
        expect(expectedHistoryPeriods(yearly, asOf("2026-12-04"))).toEqual(years(2025, 2019));
    });

    it("T2 the flag adds the current year", () => {
        const rule = { ...yearly, populateCurrentYear: true };
        expect(expectedHistoryPeriods(rule, asOf("2026-12-04"))).toEqual(years(2026, 2019));
    });

    it("T3 the day before the year rolls over is the same as T1", () => {
        expect(expectedHistoryPeriods(yearly, asOf("2026-12-31"))).toEqual(years(2025, 2019));
    });

    it("T4 the day after the year rolls over drops 2019 and adds 2026", () => {
        expect(expectedHistoryPeriods(yearly, asOf("2027-01-01"))).toEqual(years(2026, 2020));
    });

    it("T11 an explicit startPeriod runs to last year", () => {
        expect(expectedHistoryPeriods({ ...yearly, startPeriod: 2020 }, asOf("2026-12-04"))).toEqual(years(2025, 2020));
    });

    it("T12 startPeriod boundaries", () => {
        const now = asOf("2026-12-04");
        expect(expectedHistoryPeriods({ ...yearly, startPeriod: 2025 }, now)).toEqual(["2025"]);
        expect(expectedHistoryPeriods({ ...yearly, startPeriod: 2026 }, now)).toEqual([]);
        expect(expectedHistoryPeriods({ ...yearly, startPeriod: 2026, populateCurrentYear: true }, now)).toEqual([
            "2026",
        ]);
    });

    it("T13 AMC as configured on DEV (start 2016, no flag)", () => {
        const amc = { ...yearly, startPeriod: 2016 };
        expect(expectedHistoryPeriods(amc, asOf("2026-12-04"))).toEqual(years(2025, 2016));
        expect(expectedHistoryPeriods(amc, asOf("2027-01-01"))).toEqual(years(2026, 2016));
    });

    it("T17 a startPeriod change moves the list, and removing it returns to 7 years", () => {
        const now = asOf("2026-12-04");
        expect(expectedHistoryPeriods({ ...yearly, startPeriod: 2018 }, now)).toEqual(years(2025, 2018));
        expect(expectedHistoryPeriods(yearly, now)).toEqual(years(2025, 2019));
    });

    it("treats a startPeriod of 0 or null as absent, as the page does today", () => {
        const now = asOf("2026-12-04");
        expect(expectedHistoryPeriods({ ...yearly, startPeriod: 0 }, now)).toEqual(years(2025, 2019));
        expect(expectedHistoryPeriods({ ...yearly, startPeriod: null as unknown as undefined }, now)).toEqual(
            years(2025, 2019)
        );
    });
});

describe("expectedHistoryPeriods: quarterly modules", () => {
    it("T5 Oct-Dec gives 31 quarters", () => {
        const result = expectedHistoryPeriods(quarterly, asOf("2026-12-04"));
        expect(result).toHaveLength(31);
        expect(result).toEqual(T5);
    });

    it("T6 the last day of March gives 32 quarters, starting at last year's Q4", () => {
        const result = expectedHistoryPeriods(quarterly, asOf("2026-03-31"));
        expect(result).toHaveLength(32);
        expect([result[0], result.at(-1)]).toEqual(["2025Q4", "2018Q1"]);
    });

    it("T7 the first day of April gives 29 quarters, 2018 has left", () => {
        const result = expectedHistoryPeriods(quarterly, asOf("2026-04-01"));
        expect(result).toHaveLength(29);
        expect([result[0], result.at(-1)]).toEqual(["2026Q1", "2019Q1"]);
    });

    it("T8 quarter boundaries Jun/Jul and Sep/Oct", () => {
        const sizeAndFirst = (iso: string) => {
            const r = expectedHistoryPeriods(quarterly, asOf(iso));
            return [r.length, r[0]];
        };
        expect(sizeAndFirst("2026-06-30")).toEqual([29, "2026Q1"]);
        expect(sizeAndFirst("2026-07-01")).toEqual([30, "2026Q2"]);
        expect(sizeAndFirst("2026-09-30")).toEqual([30, "2026Q2"]);
        expect(sizeAndFirst("2026-10-01")).toEqual([31, "2026Q3"]);
    });

    it("T9 year rollover adds 2026Q4 and drops nothing", () => {
        const before = expectedHistoryPeriods(quarterly, asOf("2026-12-31"));
        const after = expectedHistoryPeriods(quarterly, asOf("2027-01-01"));
        expect([before.length, before[0]]).toEqual([31, "2026Q3"]);
        expect([after.length, after[0], after.at(-1)]).toEqual([32, "2026Q4", "2019Q1"]);
        expect(after.slice(1)).toEqual(before);
    });

    it("T10 ignores startPeriod and the current-year flag", () => {
        const rule: HistoryRule = { ...quarterly, startPeriod: 2020, populateCurrentYear: true };
        expect(expectedHistoryPeriods(rule, asOf("2026-12-04"))).toEqual(T5);
    });

    it("does not validate startPeriod for a quarterly module, which never reads it", () => {
        const rule: HistoryRule = { ...quarterly, startPeriod: 20.5 };
        expect(expectedHistoryPeriods(rule, asOf("2026-12-04"))).toEqual(T5);
    });
});

describe("historyRuleFromModule", () => {
    const module = (over: Record<string, unknown>) => ({
        name: "AMC",
        dataSubmissionPeriod: "YEARLY",
        ...over,
    });

    it("T14 EAR has no History", () => {
        const rule = historyRuleFromModule(module({ name: "EAR" }));
        expect(rule).toBeUndefined();
        expect(expectedHistoryPeriods(rule, asOf("2026-12-04"))).toEqual([]);
        expect(hasHistoryPage("EAR")).toBe(false);
    });

    it("T15 the five History modules get a rule, with the values from the DEV audit of 13 Oct", () => {
        const rules = [
            historyRuleFromModule(module({ name: "AMR" })),
            historyRuleFromModule(module({ name: "AMR - Individual" })),
            historyRuleFromModule(module({ name: "AMR - Fungal" })),
            historyRuleFromModule(module({ name: "AMC", startPeriod: 2016 })),
            historyRuleFromModule(module({ name: "EGASP", populateCurrentYearInHistory: true })),
        ];
        expect(rules.every(rule => rule?.periodType === "YEARLY")).toBe(true);
        expect(rules[3]?.startPeriod).toBe(2016);
        expect(rules[4]?.populateCurrentYear).toBe(true);
        ["AMR", "AMR - Individual", "AMR - Fungal", "AMC", "EGASP"].forEach(name =>
            expect(hasHistoryPage(name)).toBe(true)
        );
    });

    it("T16 a module that becomes QUARTERLY gets the quarterly list and nothing else matters", () => {
        const rule = historyRuleFromModule(module({ dataSubmissionPeriod: "QUARTERLY", startPeriod: 2016 }));
        expect(expectedHistoryPeriods(rule, asOf("2026-12-04"))).toEqual(T5);
    });

    it("accepts a startPeriod stored as text, as the page does today", () => {
        expect(historyRuleFromModule(module({ startPeriod: "2016" }))?.startPeriod).toBe(2016);
    });

    it("treats an unset module name and the default empty module as having a page", () => {
        expect(hasHistoryPage("")).toBe(true);
    });
});

describe("moduleHistory (what the pages use)", () => {
    const now = asOf("2026-12-04");

    it("gives the list for a module, quarterly when its name is in the quarterly list", () => {
        expect(moduleHistory({ moduleName: "AMC", startPeriod: 2016 }, [], now)).toEqual({
            kind: "periods",
            periods: years(2025, 2016),
        });
        expect(moduleHistory({ moduleName: "AMR" }, ["AMR"], now)).toEqual({ kind: "periods", periods: T5 });
    });

    it("gives no periods for EAR, whatever its settings", () => {
        expect(moduleHistory({ moduleName: "EAR", startPeriod: "x" }, [], now)).toEqual({
            kind: "periods",
            periods: [],
        });
    });

    it("returns the configuration error for a bad startPeriod, and never a range", () => {
        const result = moduleHistory({ moduleName: "AMC", startPeriod: "soon" }, [], now);
        expect(result.kind).toBe("configError");
        expect((result as { message: string }).message).toMatch(/startPeriod/);
    });

    it("reports a bad date as an error too, never as a range", () => {
        const result = moduleHistory({ moduleName: "AMC" }, [], { year: 2026, month: 13 });
        expect(result.kind).toBe("configError");
        expect((result as { message: string }).message).toMatch(/month/);
    });
});

describe("parseAsOf and asOfFromDate", () => {
    it("T19 accepts a real date, including a leap day", () => {
        expect(parseAsOf("2028-02-29")).toEqual({ year: 2028, month: 2 });
    });

    it.each(["2027-02-29", "2026-13-01", "2026-00-10", "26-1-1", "2026-12-04T10:00", "", "tomorrow"])(
        "T19 rejects %s",
        bad => {
            expect(() => parseAsOf(bad)).toThrow(/date/i);
        }
    );

    it("reads the local year and month of a Date", () => {
        expect(asOfFromDate(new Date(2026, 11, 31, 23, 59))).toEqual({ year: 2026, month: 12 });
    });
});

describe("openPeriod", () => {
    it("is the previous year, or the previous quarter", () => {
        expect(openPeriod("YEARLY", asOf("2026-12-04"))).toBe("2025");
        expect(openPeriod("QUARTERLY", asOf("2026-12-04"))).toBe("2026Q3");
        expect(openPeriod("QUARTERLY", asOf("2026-01-15"))).toBe("2025Q4");
        expect(openPeriod("QUARTERLY", asOf("2026-04-01"))).toBe("2026Q1");
    });
});

describe("T18 leap day", () => {
    it("gives the same lists on 29 Feb and 1 Mar 2028", () => {
        for (const rule of [yearly, quarterly]) {
            expect(expectedHistoryPeriods(rule, asOf("2028-02-29"))).toEqual(
                expectedHistoryPeriods(rule, asOf("2028-03-01"))
            );
        }
        expect(expectedHistoryPeriods(yearly, asOf("2028-02-29"))).toEqual(years(2027, 2021));
        const q = expectedHistoryPeriods(quarterly, asOf("2028-02-29"));
        expect([q.length, q[0], q.at(-1)]).toEqual([32, "2027Q4", "2020Q1"]);
    });
});

describe("T20 pure and ordered", () => {
    const rules: HistoryRule[] = [
        yearly,
        { ...yearly, populateCurrentYear: true },
        { ...yearly, startPeriod: 2016 },
        quarterly,
    ];

    it.each(rules.map((rule, i) => [i, rule] as const))("rule %i", (_i, rule) => {
        const frozen = Object.freeze({ ...rule });
        const input = asOf("2026-12-04");
        const first = expectedHistoryPeriods(frozen, input);
        expect(expectedHistoryPeriods(frozen, input)).toEqual(first);
        expect(input).toEqual({ year: 2026, month: 12 });
        expect(new Set(first).size).toBe(first.length);
        const pattern = rule.periodType === "YEARLY" ? /^\d{4}$/ : /^\d{4}Q[1-4]$/;
        first.forEach(period => expect(period).toMatch(pattern));
        const sorted = [...first].sort().reverse();
        expect(first).toEqual(sorted);
    });
});

describe("T21 clock independence", () => {
    it("ignores the system clock", () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("1999-01-01T12:00:00"));
        expect(expectedHistoryPeriods(yearly, asOf("2026-12-04"))).toEqual(years(2025, 2019));
        expect(expectedHistoryPeriods(quarterly, asOf("2026-12-04"))).toEqual(T5);
    });
});

describe("T22 invalid rule", () => {
    const now = asOf("2026-12-04");

    it("names startPeriod when it is not a whole year", () => {
        expect(() => expectedHistoryPeriods({ ...yearly, startPeriod: 20.5 }, now)).toThrow(/startPeriod/);
        expect(() => expectedHistoryPeriods({ ...yearly, startPeriod: 1899 }, now)).toThrow(/startPeriod/);
        expect(() => expectedHistoryPeriods({ ...yearly, startPeriod: 10000 }, now)).toThrow(/startPeriod/);
        expect(() => expectedHistoryPeriods({ ...yearly, startPeriod: "x" as unknown as number }, now)).toThrow(
            /startPeriod/
        );
    });

    it("names startPeriod when the module setting is text that is not a year, or empty text", () => {
        const base = { name: "AMC", dataSubmissionPeriod: "YEARLY" };
        expect(() => historyRuleFromModule({ ...base, startPeriod: "x" })).toThrow(/startPeriod/);
        expect(() => historyRuleFromModule({ ...base, startPeriod: "" })).toThrow(/startPeriod/);
        expect(() => historyRuleFromModule({ ...base, startPeriod: "20.5" })).toThrow(/startPeriod/);
    });

    it("names the period type when it is unknown", () => {
        expect(() => expectedHistoryPeriods({ periodType: "MONTHLY" as "YEARLY" }, now)).toThrow(/periodType/);
        expect(() => historyRuleFromModule({ name: "AMC", dataSubmissionPeriod: "WEEKLY" })).toThrow(
            /dataSubmissionPeriod/
        );
    });

    it("names the month when it is outside 1-12", () => {
        expect(() => expectedHistoryPeriods(yearly, { year: 2026, month: 0 })).toThrow(/month/);
        expect(() => expectedHistoryPeriods(yearly, { year: 2026, month: 13 })).toThrow(/month/);
        expect(() => expectedHistoryPeriods(yearly, { year: 2026, month: 1.5 })).toThrow(/month/);
    });
});

describe("T23 equals what the old helpers returned", () => {
    const rules: Record<string, HistoryRule> = {
        quarterly,
        yearly,
        yearlyWithCurrentYear: { ...yearly, populateCurrentYear: true },
        yearlyStart2016: { ...yearly, startPeriod: 2016 },
        yearlyStart2016WithCurrentYear: { ...yearly, startPeriod: 2016, populateCurrentYear: true },
    };

    it.each(Object.keys(golden))("%s", date => {
        const expected = golden[date as keyof typeof golden] as Record<string, string[]>;
        Object.entries(rules).forEach(([name, rule]) => {
            expect(expectedHistoryPeriods(rule, asOf(date)), `${name} on ${date}`).toEqual(expected[name]);
        });
    });
});

describe("T24 one list for every caller", () => {
    const SRC = join(__dirname, "..", "..", "..");
    const OLD_NAMES = /\b(getLastNYears|getLastNYearsQuarters|getRangeOfYears)\b/;

    function sourceFiles(dir: string): string[] {
        return readdirSync(dir).flatMap(entry => {
            const path = join(dir, entry);
            if (statSync(path).isDirectory()) return entry === "locales" ? [] : sourceFiles(path);
            return /\.(ts|tsx)$/.test(entry) && !/\.spec\./.test(entry) ? [path] : [];
        });
    }

    it("no file computes a History range with the old helpers any more", () => {
        const offenders = sourceFiles(SRC).filter(file => OLD_NAMES.test(readFileSync(file, "utf8")));
        expect(offenders).toEqual([]);
    });

    it("the three callers import the shared function", () => {
        const callers = [
            "webapp/components/data-submissions-history/hooks/usePopulateDataSubmissionHistory.ts",
            "webapp/components/data-file-history/Filter.tsx",
            "scripts/utils/amuBulkUploadPolicy.ts",
        ];
        callers.forEach(file => {
            expect(readFileSync(join(SRC, file), "utf8"), file).toMatch(/historyPeriods/);
        });
    });
});
