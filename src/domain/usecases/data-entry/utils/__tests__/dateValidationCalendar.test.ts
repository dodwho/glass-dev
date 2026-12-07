import moment from "moment";
import { parseDateStrict, validateDateField } from "../dateValidation";

/**
 * dateValidation.ts no longer uses moment. These tests keep moment as the oracle (the code it replaced, copied
 * here) over a subset of the 5 million strings that were compared when the change was made: every year 0000-9999
 * for the days that decide leap years and month ends, the full month 00-13 x day 00-32 grid for 38 years, a list
 * of odd strings, and seeded random and one-character-changed strings.
 */
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function oldValidateDateField(value: string | null | undefined) {
    if (value === null || value === undefined || value === "") return undefined;
    if (!ISO_DATE_REGEX.test(value)) return "date_format";
    return moment(value, "YYYY-MM-DD", true).isValid() ? undefined : "invalid_date";
}

function oldParseDateStrict(value: string | null | undefined): string | null {
    if (!value || value === "") return null;
    const m = moment(value, "YYYY-MM-DD", true);
    return m.isValid() ? m.format("YYYY-MM-DD") : null;
}

const pad = (n: number, width: number) => String(n).padStart(width, "0");

/** Returns the strings on which the new code and the old code differ, with both answers. */
function differences(values: Array<string | null | undefined>): string[] {
    const found: string[] = [];
    for (const value of values) {
        const oldKind = oldValidateDateField(value);
        const newKind = validateDateField(value, "COL", 7)?.error;
        if (oldKind !== newKind) found.push(`validate ${JSON.stringify(value)}: old ${oldKind}, new ${newKind}`);
        const oldParsed = oldParseDateStrict(value);
        const newParsed = parseDateStrict(value);
        if (oldParsed !== newParsed) found.push(`parse ${JSON.stringify(value)}: old ${oldParsed}, new ${newParsed}`);
    }
    return found;
}

describe("date checks without moment, against the moment version they replaced", () => {
    it("agrees on odd strings: spaces, partial dates, other formats, signs, other digits, control characters", () => {
        const odd = [
            "",
            " ",
            null,
            undefined,
            "0",
            " 2024-01-01",
            "2024-01-01 ",
            "2024-01-01\n",
            "2024-01-01\r",
            "\t2024-01-01",
            "2024- 01-01",
            "2024-01 -01",
            "2024-01-01​",
            "2024-01-01﻿",
            "﻿2024-01-01",
            "2024",
            "2024-",
            "2024-01",
            "2024-01-",
            "2024-01-1",
            "2024-1-01",
            "2024-1-1",
            "24-01-01",
            "224-01-01",
            "02024-01-01",
            "12024-01-01",
            "2024-01-01T00:00:00",
            "2024-01-01T00:00:00Z",
            "2024-01-01Z",
            "2024-01-01+01:00",
            "2024-01-01 00:00",
            "20240101",
            "2024/01/01",
            "2024.01.01",
            "01-01-2024",
            "01/01/2024",
            "1/1/2024",
            "2024-01-01-",
            "2024-01-01x",
            "x2024-01-01",
            "+2024-01-01",
            "-2024-01-01",
            "-0001-01-01",
            "+002024-01-01",
            "٢٠٢٤-٠١-٠١",
            "２０２４-０１-０１",
            "2O24-01-01",
            "2024-0l-01",
            "2024-1e-01",
            "NaN",
            "null",
            "undefined",
            "Invalid date",
            "TRUE",
            "2024-01-01\u0000",
            "2024-01-01\n2024-01-02",
            "2024-01-01,2024-01-02",
            "0000-01-01",
            "0000-02-29",
            "0001-01-01",
            "0004-02-29",
            "0100-02-29",
            "0400-02-29",
            "1900-02-29",
            "2000-02-29",
            "2100-02-29",
            "2023-02-29",
            "2024-02-29",
            "2024-02-30",
            "2024-04-31",
            "2024-12-31",
            "2024-12-32",
            "2024-13-01",
            "2024-00-10",
            "2024-01-00",
            "9999-12-31",
            "9999-12-32",
        ];

        expect(differences(odd)).toEqual([]);
    });

    it("agrees on the leap-year and month-end days of every year from 0000 to 9999", () => {
        const monthsAndDays = [
            [2, 28],
            [2, 29],
            [2, 30],
            [4, 30],
            [4, 31],
            [12, 31],
        ] as const;
        const values: string[] = [];
        for (let year = 0; year <= 9999; year++) {
            for (const [month, day] of monthsAndDays) values.push(`${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`);
        }

        expect(differences(values)).toEqual([]);
    });

    it("agrees on every month 00-13 and day 00-32 of 38 years, among them the century and leap years", () => {
        const years = [0, 1, 4, 100, 400, 1600, 1700, 1800, 1899, 1900, 1901, 1999, 2000, 2001, 2003, 2004, 2016, 2019]
            .concat([2020, 2021, 2022, 2023, 2024, 2025, 2026, 2027, 2028, 2096, 2100, 2200, 2400, 3000, 4000])
            .concat([8000, 9996, 9997, 9998, 9999]);
        const values: string[] = [];
        for (const year of years) {
            for (let month = 0; month <= 13; month++) {
                for (let day = 0; day <= 32; day++) values.push(`${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`);
            }
        }

        expect(differences(values)).toEqual([]);
    });

    it("agrees on seeded random strings and on valid-looking dates with one character changed", () => {
        let seed = 12345;
        const next = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
        const alphabet = "0123456789-:/ TZ+.\n\t";
        const values: string[] = [];
        for (let i = 0; i < 20000; i++) {
            const length = Math.floor(next() * 13);
            let text = "";
            for (let k = 0; k < length; k++) text += alphabet[Math.floor(next() * alphabet.length)];
            values.push(text);
        }
        for (let i = 0; i < 20000; i++) {
            const year = pad(Math.floor(next() * 10000), 4);
            const date = `${year}-${pad(Math.floor(next() * 14), 2)}-${pad(Math.floor(next() * 33), 2)}`;
            const position = Math.floor(next() * date.length);
            const character = alphabet[Math.floor(next() * alphabet.length)];
            const kind = Math.floor(next() * 3);
            if (kind === 0) values.push(date.slice(0, position) + character + date.slice(position + 1));
            else if (kind === 1) values.push(date.slice(0, position) + date.slice(position + 1));
            else values.push(date.slice(0, position) + character + date.slice(position));
        }

        expect(differences(values)).toEqual([]);
    });
});

describe("parseDateStrict", () => {
    it("returns a valid date exactly as given", () => {
        expect(parseDateStrict("2024-02-29")).toBe("2024-02-29");
        expect(parseDateStrict("0000-01-01")).toBe("0000-01-01");
    });

    it("returns null for nothing, for the wrong format and for a day that does not exist", () => {
        expect(parseDateStrict(undefined)).toBeNull();
        expect(parseDateStrict(null)).toBeNull();
        expect(parseDateStrict("")).toBeNull();
        expect(parseDateStrict("23/09/2024")).toBeNull();
        expect(parseDateStrict("2023-02-29")).toBeNull();
        expect(parseDateStrict("2024-04-31")).toBeNull();
    });
});

describe("a day that never existed in a time zone (the one documented difference from moment)", () => {
    // A day skipped when a zone moved across the date line: moment parses it in local time and formats it back as
    // the next day. The new code has no time zone, so it returns the date the file holds. Of 5 million strings
    // compared in five zones, these two were the only differences.
    const skippedDays = [
        { zone: "Pacific/Apia", value: "2011-12-30", momentGives: "2011-12-31" },
        { zone: "Pacific/Kiritimati", value: "1994-12-31", momentGives: "1995-01-01" },
    ];
    const originalZone = process.env.TZ;

    afterEach(() => {
        if (originalZone === undefined) delete process.env.TZ;
        else process.env.TZ = originalZone;
    });

    it.each(skippedDays)("keeps $value as written in $zone and still accepts it as a real date", ({ zone, value }) => {
        process.env.TZ = zone;

        expect(parseDateStrict(value)).toBe(value);
        expect(validateDateField(value, "COL", 1)).toBeUndefined();
    });

    it.each(skippedDays)("shows what moment did with $value in $zone", ({ zone, value, momentGives }) => {
        process.env.TZ = zone;
        // The old answer is only asserted when this process really runs in the zone (a platform that ignores a
        // run-time TZ change must not fail the test); the result of the run is recorded in the investigation log.
        const [year, month, day] = value.split("-").map(Number) as [number, number, number];
        const dayDoesNotExistLocally = new Date(year, month - 1, day).getDate() !== day;
        if (dayDoesNotExistLocally) expect(oldParseDateStrict(value)).toBe(momentGives);
    });
});
