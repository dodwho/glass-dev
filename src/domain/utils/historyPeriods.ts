import { MODULE_NAMES } from "../entities/GlassModule";

/*
 * Which periods every module must have in its Data Submissions History. One pure function, so the History page, the
 * file History filter, the bulk loader and the Tracker tools cannot disagree. The date is always passed in: only
 * asOfFromDate reads a clock, and only its callers in the app pass it a `new Date()`.
 */

export type HistoryPeriodType = "YEARLY" | "QUARTERLY";

export type HistoryRule = { periodType: HistoryPeriodType; startPeriod?: number; populateCurrentYear?: boolean };

/** Month is 1-12. The day never matters: period lists depend only on the year and the month. */
export type AsOf = { year: number; month: number };

/** Annual modules: the 7 years before the as-of year. */
export const ANNUAL_WINDOW_YEARS = 7;
/** Quarterly modules: the open year plus the 7 years before it. */
export const QUARTERLY_WINDOW_YEARS = 8;

const MIN_START_PERIOD = 1900;
const MAX_START_PERIOD = 9999;

/** A module setting that cannot give a History range. Callers show `message` and must not pick a range instead. */
export class HistoryConfigError extends Error {
    constructor(readonly field: string, detail: string) {
        super(`History configuration error: ${field} ${detail}`);
        this.name = "HistoryConfigError";
    }
}

export function parseAsOf(isoDate: string): AsOf {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
    const [year, month, day] = match ? [Number(match[1]), Number(match[2]), Number(match[3])] : [0, 0, 0];
    const real = new Date(Date.UTC(year, month - 1, day));
    const isRealDate =
        match !== null &&
        real.getUTCFullYear() === year &&
        real.getUTCMonth() === month - 1 &&
        real.getUTCDate() === day;
    if (!isRealDate) throw new HistoryConfigError("date", `"${isoDate}" is not a real date in the form YYYY-MM-DD`);
    return { year, month };
}

/** The one place the app reads a clock: the local year and month of the date it is given. */
export function asOfFromDate(date: Date): AsOf {
    return { year: date.getFullYear(), month: date.getMonth() + 1 };
}

function assertAsOf({ year, month }: AsOf): void {
    if (!Number.isInteger(year)) throw new HistoryConfigError("year", `${year} is not a whole number`);
    if (!Number.isInteger(month) || month < 1 || month > 12) {
        throw new HistoryConfigError("month", `${month} is not a whole number from 1 to 12`);
    }
}

function assertPeriodType(periodType: unknown, field: string): asserts periodType is HistoryPeriodType {
    if (periodType !== "YEARLY" && periodType !== "QUARTERLY") {
        throw new HistoryConfigError(field, `"${String(periodType)}" is not YEARLY or QUARTERLY`);
    }
}

/** The open period is the previous calendar year, or the previous calendar quarter. */
export function openPeriod(periodType: HistoryPeriodType, asOf: AsOf): string {
    assertPeriodType(periodType, "periodType");
    assertAsOf(asOf);
    if (periodType === "YEARLY") return `${asOf.year - 1}`;
    const currentQuarter = Math.ceil(asOf.month / 3);
    return currentQuarter === 1 ? `${asOf.year - 1}Q4` : `${asOf.year}Q${currentQuarter - 1}`;
}

/** A 0, null or missing startPeriod means "no start period", as the History page has always treated it. */
function hasStartPeriod(startPeriod: unknown): boolean {
    return startPeriod !== undefined && startPeriod !== null && startPeriod !== 0;
}

function assertStartPeriod(startPeriod: unknown): asserts startPeriod is number {
    if (
        typeof startPeriod !== "number" ||
        !Number.isInteger(startPeriod) ||
        startPeriod < MIN_START_PERIOD ||
        startPeriod > MAX_START_PERIOD
    ) {
        throw new HistoryConfigError(
            "startPeriod",
            `${JSON.stringify(startPeriod)} is not a whole year from ${MIN_START_PERIOD} to ${MAX_START_PERIOD}`
        );
    }
}

export type HistoryModuleSettings = {
    name: string;
    dataSubmissionPeriod: string;
    startPeriod?: unknown;
    populateCurrentYearInHistory?: boolean;
};

/** EAR is the only module without a History page (signals only). */
export function hasHistoryPage(moduleName: string): boolean {
    return moduleName !== MODULE_NAMES.EAR;
}

/**
 * The module's History rule, or undefined when it has no History page. A startPeriod stored as text ("2016") is
 * accepted as a number, as it always has been; one that is not a whole year throws instead of being ignored.
 */
export function historyRuleFromModule(module: HistoryModuleSettings): HistoryRule | undefined {
    if (!hasHistoryPage(module.name)) return undefined;
    assertPeriodType(module.dataSubmissionPeriod, "dataSubmissionPeriod");

    const populateCurrentYear = Boolean(module.populateCurrentYearInHistory);
    const raw = module.startPeriod;
    // Empty text stays text, so it is refused below instead of becoming 0 ("no start period").
    const startPeriod = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;

    if (!hasStartPeriod(startPeriod) || module.dataSubmissionPeriod === "QUARTERLY") {
        // A quarterly module never reads startPeriod, so a bad value there cannot change its list.
        return { periodType: module.dataSubmissionPeriod, populateCurrentYear };
    }
    assertStartPeriod(startPeriod);
    return { periodType: module.dataSubmissionPeriod, startPeriod, populateCurrentYear };
}

function quarterlyPeriods(asOf: AsOf): string[] {
    const [openYear, openQuarter] = openPeriod("QUARTERLY", asOf).split("Q").map(Number) as [number, number];
    const quarters = (year: number, from: number) => Array.from({ length: from }, (_, i) => `${year}Q${from - i}`);

    const earlierYears = Array.from({ length: QUARTERLY_WINDOW_YEARS - 1 }, (_, i) => openYear - 1 - i);
    return [...quarters(openYear, openQuarter), ...earlierYears.flatMap(year => quarters(year, 4))];
}

function yearlyPeriods(rule: HistoryRule, asOf: AsOf): string[] {
    const { startPeriod, populateCurrentYear } = rule;
    if (hasStartPeriod(startPeriod)) {
        assertStartPeriod(startPeriod);
        const maxYear = populateCurrentYear ? asOf.year : asOf.year - 1;
        return Array.from({ length: Math.max(maxYear - startPeriod + 1, 0) }, (_, i) => `${maxYear - i}`);
    }
    const lastYears = Array.from({ length: ANNUAL_WINDOW_YEARS }, (_, i) => `${asOf.year - 1 - i}`);
    return populateCurrentYear ? [`${asOf.year}`, ...lastYears] : lastYears;
}

/** The periods a module must have in its History on the given date, newest first. [] when it has no History. */
export function expectedHistoryPeriods(rule: HistoryRule | undefined, asOf: AsOf): string[] {
    if (!rule) return [];
    assertPeriodType(rule.periodType, "periodType");
    assertAsOf(asOf);
    return rule.periodType === "QUARTERLY" ? quarterlyPeriods(asOf) : yearlyPeriods(rule, asOf);
}

export type ModuleHistory = { kind: "periods"; periods: string[] } | { kind: "configError"; message: string };

/**
 * What the History page and the file History filter need: the module's periods, or the message to show when its
 * settings cannot give a range. The module is quarterly when its name is in `quarterlyModuleNames`.
 */
export function moduleHistory(
    access: { moduleName: string; startPeriod?: unknown; populateCurrentYearInHistory?: boolean },
    quarterlyModuleNames: string[],
    asOf: AsOf
): ModuleHistory {
    try {
        const rule = historyRuleFromModule({
            name: access.moduleName,
            dataSubmissionPeriod: quarterlyModuleNames.includes(access.moduleName) ? "QUARTERLY" : "YEARLY",
            startPeriod: access.startPeriod,
            populateCurrentYearInHistory: access.populateCurrentYearInHistory,
        });
        return { kind: "periods", periods: expectedHistoryPeriods(rule, asOf) };
    } catch (error) {
        if (error instanceof HistoryConfigError) return { kind: "configError", message: error.message };
        throw error;
    }
}
