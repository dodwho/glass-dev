export type DateValidationError = {
    error: "date_format" | "invalid_date";
    row: number;
    column: string;
    value: string;
    message: string;
};

// Matches exactly YYYY-MM-DD with no surrounding text
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATE_PARTS_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * True when value is YYYY-MM-DD and that day exists in the Gregorian calendar (year 0000 counts as a leap year).
 * Pure arithmetic with no time zone and no moment: this runs several times for every row of a file, and the
 * strict moment parse it replaces was about a third of the CPU time in one profile of validating and mapping a
 * 10 MB Individual file.
 */
function isCalendarDate(value: string): boolean {
    const parts = ISO_DATE_PARTS_REGEX.exec(value);
    if (!parts) return false;
    const year = Number(parts[1]);
    const month = Number(parts[2]);
    const day = Number(parts[3]);
    if (month < 1 || month > 12 || day < 1) return false;
    const isLeapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const daysInMonth = month === 2 ? (isLeapYear ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
    return day <= daysInMonth;
}

/**
 * Validates a date string from a user-uploaded file.
 * Returns a DateValidationError if the value is present but invalid; undefined if absent or valid.
 */
export function validateDateField(
    value: string | null | undefined,
    fieldName: string,
    rowNumber: number
): DateValidationError | undefined {
    if (value === null || value === undefined || value === "") return undefined;

    if (!ISO_DATE_REGEX.test(value)) {
        return {
            error: "date_format",
            row: rowNumber,
            column: fieldName,
            value,
            message: `Invalid date format "${value}" in column "${fieldName}" at row ${rowNumber}. Expected format: YYYY-MM-DD (e.g., 2024-09-23). Please update your file and re-upload.`,
        };
    }

    if (!isCalendarDate(value)) {
        return {
            error: "invalid_date",
            row: rowNumber,
            column: fieldName,
            value,
            message: `Invalid date "${value}" in column "${fieldName}" at row ${rowNumber}. The date does not exist on the calendar. Please correct it and re-upload.`,
        };
    }

    return undefined;
}

/**
 * Validates multiple date columns in a single row.
 * Returns all errors found; empty array if all valid.
 */
export function validateAllDateFieldsInRow(
    row: Record<string, string>,
    dateColumnNames: string[],
    rowNumber: number
): DateValidationError[] {
    return dateColumnNames.flatMap(colName => {
        const error = validateDateField(row[colName], colName, rowNumber);
        return error ? [error] : [];
    });
}

/**
 * Returns the date string (YYYY-MM-DD) when it is a real calendar day, or null if the value is absent or is not.
 * Use this for internal date parsing after format validation has already passed.
 *
 * A valid value is returned exactly as given. The moment version parsed it in the local time zone and formatted
 * it back, which changes the date on a day that never existed locally: with TZ=Pacific/Apia "2011-12-30" came
 * back as "2011-12-31", and with TZ=Pacific/Kiritimati "1994-12-31" as "1995-01-01". Those two days are the only
 * differences in all 4.6 million strings (every year 0000-9999, month 00-13, day 00-32) compared in five zones.
 */
export function parseDateStrict(value: string | null | undefined): string | null {
    if (!value) return null;
    return isCalendarDate(value) ? value : null;
}
