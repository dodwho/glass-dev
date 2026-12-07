import { asOfFromDate, openPeriod } from "../domain/utils/historyPeriods";

export const getCurrentOpenYearlyPeriod = () => openPeriod("YEARLY", asOfFromDate(new Date()));

export const getCurrentOpenQuarterlyPeriod = () => openPeriod("QUARTERLY", asOfFromDate(new Date()));

export const getCurrentYear = () => {
    return new Date().getFullYear();
};

export function periodToYearMonthDay(period: string): string {
    const yearOnlyMatch = period.match(/^(\d{4})$/);
    if (yearOnlyMatch) {
        const year = yearOnlyMatch[1];
        return `${year}-01-01`;
    }

    const quarterMatch = period.match(/^(\d{4})Q([1-4])$/);
    if (quarterMatch) {
        const [, year, qStr] = quarterMatch;
        const q = Number(qStr);

        const quarterStartMonthMap: Record<number, string> = {
            1: "01", // Q1
            2: "04", // Q2
            3: "07", // Q3
            4: "10", // Q4
        };

        const month = quarterStartMonthMap[q];

        return `${year}-${month}-01`;
    }

    throw new Error(`Invalid period format: ${period}`);
}
