// SERIAL_DATE_NOTE: Excel stores a date as a serial number of days (with a fractional part for the time). Two readers
// needed that conversion synchronously and took it from a spreadsheet library (xlsx-populate's numberToDate, SheetJS'
// SSF.format), which pulled those libraries into the first download. The conversions are small, so they live here and
// the libraries load only when a spreadsheet is opened. excelSerialDate.spec.ts compares both against the libraries.

const MS_PER_DAY = 24 * 60 * 60 * 1000;
// Excel counts 1900-02-29 as a real day (a known Excel bug): serial 60 is that day, later serials are one higher.
const EXCEL_LEAP_BUG_SERIAL = 60;
const MAX_SERIAL = 2958465; // 9999-12-31

/** The local-time Date of a serial, as xlsx-populate's numberToDate gives it (local midnight of 1900-01-00 + serial). */
export function excelSerialToDate(serial: number): Date {
    // xlsx-populate steps back one day from the serial after 1900-02-28 (59) on, which is how it undoes the bug.
    const adjusted = serial > EXCEL_LEAP_BUG_SERIAL - 1 ? serial - 1 : serial;
    const fullDays = Math.floor(adjusted);
    const partialMs = Math.round((adjusted - fullDays) * MS_PER_DAY);
    const date = new Date(new Date(1900, 0, 0).getTime() + partialMs);
    date.setDate(date.getDate() + fullDays);
    return date;
}

/**
 * The "YYYY-MM-DD" text of a serial, as SheetJS' SSF.format("yyyy-mm-dd", serial) gives it. Pure serial arithmetic (no
 * local time), so the calendar day is the same in every time zone. Out of range (below 0 or after 9999-12-31) is "".
 */
export function excelSerialToIsoDate(serial: number): string {
    const days = Math.floor(Number.isNaN(serial) ? 0 : serial);
    if (days < 0 || days > MAX_SERIAL) return "";
    if (days === 0) return "1900-01-00"; // Excel's day zero, which has no real date
    if (days === EXCEL_LEAP_BUG_SERIAL) return "1900-02-29";
    const date = new Date(Date.UTC(1899, 11, days < EXCEL_LEAP_BUG_SERIAL ? 31 + days : 30 + days));
    const pad = (value: number, size: number) => String(value).padStart(size, "0");
    return `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1, 2)}-${pad(date.getUTCDate(), 2)}`;
}
