import Papa from "papaparse";
import { Readable } from "stream";
import { excelSerialToIsoDate } from "../../../domain/utils/excelSerialDate";
import { Row } from "../../../domain/repositories/SpreadsheetXlsxRepository";
import i18n from "../../../locales";
import consoleLogger from "../../../utils/consoleLogger";
import { assertValidUtf8 } from "./fileEncoding";

const CSV_DEFAULT_CHUNK_SIZE = 5000;
const MAX_MALFORMED_ROWS_SHOWN = 10;

export function getTextValue(row: Row<string>, column: string): string {
    return row[column] || "";
}

// Cells are read as typed (READ_OPTIONS_NOTE), so a count like "1,567" arrives as text. Only exact thousands
// groups are accepted: before 1.6.45 the reader also turned "1,5" into 15.
const THOUSANDS_SEPARATED_WHOLE_NUMBER = /^\d{1,3}(,\d{3})+$/;

export function getNumberValue(row: Row<string>, column: string): number {
    const value = row[column];
    const text = typeof value === "string" ? value.trim() : "";
    return THOUSANDS_SEPARATED_WHOLE_NUMBER.test(text) ? +text.replace(/,/g, "") : +(value || 0);
}

/** As getNumberValue, but a blank or missing cell is null instead of 0. */
export function getNumberOrNull(row: Row<string>, column: string): number | null {
    const value = row[column];
    return value === undefined || value === null || String(value).trim() === "" ? null : getNumberValue(row, column);
}

/**
 * Parses a numeric cell, keeping "no value" distinct from zero: a blank or non-numeric cell yields
 * `undefined`, never a fabricated 0 or a NaN. Both spreadsheet readers (the streaming CSV parser and
 * the .xlsx reader) share this so the same file yields the same data in either format.
 */
export function toNumberOrUndefined(value: unknown): number | undefined {
    const stringValue = String(value ?? "").trim();
    if (stringValue === "") return undefined;
    const numberValue = Number(stringValue);
    return Number.isFinite(numberValue) ? numberValue : undefined;
}

// Reads a value from a date column. The spreadsheet reader keeps every cell as the literal text the
// user typed, so CSV dates arrive as strings (e.g. "2024-10-09") and are passed through untouched —
// letting date-format validation check exactly what was typed. A true .xlsx date cell instead arrives
// as an Excel serial *number*, which we convert to an ISO YYYY-MM-DD string. excelSerialToIsoDate uses
// serial arithmetic (no local time), so the calendar day is stable regardless of runtime timezone
// (SERIAL_DATE_NOTE: same result as SheetJS' SSF.format, which loads only when a spreadsheet is opened).
export function getDateValue(row: Row<string>, column: string): string {
    const value = row[column] as unknown;
    if (typeof value === "number") return excelSerialToIsoDate(value);
    if (typeof value === "string") return value;
    return "";
}

export function doesColumnExist(header: string[], column: string): boolean {
    return header.includes(column);
}

export function isCsvFile(file: Blob | File): boolean {
    return file.type.startsWith("text/csv") || ("name" in file && file.name.toLowerCase().endsWith(".csv"));
}

type CsvHeadersValidationResult = { valid: true } | { valid: false; missingHeaders: string[] };

/**
 * Validates that the required headers exist in the CSV file.
 * Reads only the first chunk of the CSV file for performance.
 */
export async function validateCsvHeaders(
    fileOrBlob: File | Blob,
    requiredHeaders: string[]
): Promise<CsvHeadersValidationResult> {
    return new Promise<CsvHeadersValidationResult>((resolve, reject) => {
        let isFirstChunk = true;
        let missingHeaders: string[] = [];
        const readable = createReadableInput(fileOrBlob);
        Papa.parse<Record<string, string>>(readable, {
            worker: true,
            header: true,
            skipEmptyLines: true,
            chunk: (results, parser) => {
                try {
                    if (isFirstChunk) {
                        consoleLogger.debug(`Validating CSV headers.`);
                        const headers = results.meta.fields || [];
                        missingHeaders = requiredHeaders.filter(col => !doesColumnExist(headers, col));

                        isFirstChunk = false;

                        resolve(missingHeaders.length > 0 ? { valid: false, missingHeaders } : { valid: true });
                        parser.abort();
                    }
                } catch (error) {
                    consoleLogger.error(`Error validating CSV headers: ${error}`);
                    reject(error);
                    parser.abort();
                }
            },
            complete: () => {
                consoleLogger.debug(
                    `Completed validating CSV headers. Missing headers: ${
                        missingHeaders.length > 0 ? missingHeaders.join(", ") : "none"
                    }`
                );
                resolve(missingHeaders.length > 0 ? { valid: false, missingHeaders } : { valid: true });
            },
            error: error => {
                consoleLogger.error(`Error validating CSV headers: ${error}`);
                reject(error);
            },
        });
    });
}

type SelectDistinctFromCsvResult<T extends string[]> = { rows: number; distinct: Map<T[number], Set<string>> };

type FieldCountMismatches = { total: number; firstRows: number[] };

/** Why a file with such rows is refused (FIELD_COUNT_NOTE). firstRows are file lines (LINE_NOTE), as on the server. */
export function fieldCountMismatchMessage({ total, firstRows }: FieldCountMismatches): string {
    return i18n.t(
        "{{total}} rows have a different number of values than the header row (the first ones are on lines {{rows}} of the file). A comma inside a value that is not in quotes shifts the columns. Put the value in quotes or remove the comma, then upload the file again.",
        { total, rows: firstRows.join(", ") }
    );
}

function addMismatchLines(mismatches: FieldCountMismatches, lines: number[]): void {
    mismatches.total += lines.length;
    mismatches.firstRows.push(...lines.slice(0, MAX_MALFORMED_ROWS_SHOWN - mismatches.firstRows.length));
}

/**
 * The rows of a whole delimited text (CSV, TSV, TXT) with more or fewer values than the header row (FIELD_COUNT_NOTE).
 * For text already in memory; the delimiter is detected as the spreadsheet reader does. Rows are not kept.
 * Lines are split as the spreadsheet reader splits them: PapaParse guesses ONE line ending from the start of the text,
 * so a file of CR LF lines with a stray bare LF line would have two lines joined into one row (Tanzania 2022 RIS).
 * CR LF becomes LF first; the number of lines does not change.
 */
export function findFieldCountMismatches(text: string): FieldCountMismatches {
    const mismatches: FieldCountMismatches = { total: 0, firstRows: [] };
    const { blankLines, rest } = splitLeadingBlankLines(text.replace(/\r\n/g, "\n"));
    let recordCount = blankLines;
    Papa.parse<Record<string, string>>(rest, {
        header: true,
        skipEmptyLines: false,
        step: results => {
            const record = { row: results.data, line: ++recordCount + 1 };
            addMismatchLines(mismatches, fieldCountMismatchLines(results.errors, [record], blankLines));
        },
    });
    return mismatches;
}

/**
 * Returns the row count and distinct values for the specified columns from a CSV file.
 * Reads the entire CSV file in chunks for performance. Fails if a row has more or fewer values than the header
 * row (FIELD_COUNT_NOTE), naming the first ones: this is the upload-time check, so such a file is refused when chosen.
 */
export async function getRowCountAndSelectDistinctFromCsv<T extends string[]>(
    fileOrBlob: File | Blob,
    columns: T
): Promise<SelectDistinctFromCsvResult<T>> {
    await assertValidUtf8(fileOrBlob);
    return new Promise<SelectDistinctFromCsvResult<T>>((resolve, reject) => {
        const result = new Map(columns.map(col => [col, new Set<string>()])) as Map<T[number], Set<string>>;
        let rowCount = 0;
        let recordCount = 0;
        let leadingBlankLines = 0;
        const mismatches: FieldCountMismatches = { total: 0, firstRows: [] };
        const readable = createReadableInput(fileOrBlob);

        // Same numbering as the import (LINE_NOTE), so the browser and the server name the same file lines.
        Papa.parse<Record<string, string>>(readable, {
            worker: false, // WORKER_NOTE
            header: true,
            skipEmptyLines: false,
            beforeFirstChunk: text => {
                const { blankLines, rest } = splitLeadingBlankLines(text);
                recordCount = blankLines;
                leadingBlankLines = blankLines;
                return rest;
            },
            chunk: (results, parser) => {
                try {
                    consoleLogger.debug(`Processing CSV chunk with ${results.data.length} rows.`);
                    const numberedRecords = results.data.map(row => ({ row, line: ++recordCount + 1 }));
                    addMismatchLines(
                        mismatches,
                        fieldCountMismatchLines(results.errors, numberedRecords, leadingBlankLines)
                    );
                    for (const { row } of numberedRecords.filter(({ row }) => !isBlankRecord(row))) {
                        rowCount++;
                        for (const col of columns) {
                            const value = row[col];
                            if (value) {
                                result.get(col)?.add(value);
                            }
                        }
                    }
                } catch (error) {
                    consoleLogger.error(`Error processing CSV chunk: ${error}`);
                    reject(error);
                    parser.abort();
                }
            },
            complete: () => {
                consoleLogger.debug(`Completed processing CSV file with ${rowCount} rows.`);
                if (mismatches.total > 0) {
                    reject(new Error(fieldCountMismatchMessage(mismatches)));
                    return;
                }
                resolve({
                    rows: rowCount,
                    distinct: result,
                });
            },
            error: error => {
                consoleLogger.error(`Error processing CSV file: ${error}`);
                reject(error);
            },
        });
    });
}

// WORKER_NOTE: in the browser, PapaParse 5's `worker: true` posts the options to a Web Worker. A function option such
// as beforeFirstChunk cannot be posted (DataCloneError), and the worker's parser handle throws "Not implemented." on
// pause()/resume(). So the reads that use either run on the page. Node has no Web Worker and ignores the option.

// LINE_NOTE: PapaParse is told to keep blank lines (skipEmptyLines: false) only so every record can be counted:
// the file line of a record is its position + 1 (line 1 is the header). A blank line comes back as a record with
// one empty field, which is exactly what skipEmptyLines: true used to drop, so it is dropped here instead and the
// same rows reach the import as before. Limit: a quoted cell that spans several lines counts as one line.
function isBlankRecord(row: Record<string, string>): boolean {
    const values = Object.values(row);
    return values.length === 1 && values[0] === "";
}

// A record whose values are all blank: a line of spaces, or the lone "\r" a CR CR LF line ending leaves (found in
// Sierra Leone's 2024 RIS file). It is a blank line, not a row with missing values.
function isBlankLikeRecord(record: Record<string, unknown>): boolean {
    return Object.values(record)
        .flat()
        .every(value => String(value ?? "").trim() === "");
}

// FIELD_COUNT_NOTE: PapaParse flags a record with more or fewer values than the header (FieldMismatch) but still
// returns it, so after an unquoted comma every later value of the row sits one column to the right. The error's `row`
// counts the data records of the whole file from 0, so with LINE_NOTE that record is on line row + 2 + the blank lines
// above the header. A blank line is a record of one empty value: it is dropped, not an error. So is a row whose only
// extra values are blank (a trailing delimiter, `KOR,2024,DS1,`): its columns are not shifted, and SheetJS reads it.
function hasOnlyBlankExtraValues(row: Record<string, unknown>): boolean {
    const extra = row["__parsed_extra"];
    return Array.isArray(extra) && extra.every(value => String(value ?? "").trim() === "");
}

function fieldCountMismatchLines(
    errors: Papa.ParseError[],
    records: Array<{ row: Record<string, string>; line: number }>,
    leadingBlankLines: number
): number[] {
    const mismatchedLines = new Set(
        errors.filter(error => error.type === "FieldMismatch").map(error => (error.row ?? -1) + leadingBlankLines + 2)
    );
    return records
        .filter(
            ({ row, line }) => mismatchedLines.has(line) && !isBlankLikeRecord(row) && !hasOnlyBlankExtraValues(row)
        )
        .map(({ line }) => line);
}

/**
 * Blank lines (and a byte order mark) at the top of the file, before the header. With skipEmptyLines: false PapaParse
 * would take the first of them as the header, so they are cut off before parsing and counted as lines (LINE_NOTE).
 */
function splitLeadingBlankLines(text: string): { blankLines: number; rest: string } {
    const leading = /^\uFEFF?(?:\r\n|\r|\n)+/.exec(text)?.[0] ?? "";
    return { blankLines: leading.match(/\r\n|\r|\n/g)?.length ?? 0, rest: text.slice(leading.length) };
}

/**
 * Parses a CSV Blob in chunks, transforming each row according to the provided dataColumns specification.
 * Processes the CSV file in chunks and calls the onChunk callback for each chunk, with the file line of each row.
 */
export async function parseCsvBlobInChunks<T>(
    dataColumns: Array<{ key: string; type: "string" | "number" }>,
    fileOrBlob: Blob | File,
    chunkSize = CSV_DEFAULT_CHUNK_SIZE,
    /**
     * Callback to process each chunk; lines[i] is the file line of chunk[i], malformedLines the lines among them with
     * more or fewer values than the header (FIELD_COUNT_NOTE). Return false to stop processing following chunks
     */
    onChunk: (chunk: T[], lines: number[], malformedLines: number[]) => Promise<boolean>
): Promise<void> {
    await assertValidUtf8(fileOrBlob);
    consoleLogger.debug(`Starting to parse CSV in chunks of size ${chunkSize}.`);
    return new Promise<void>((resolve, reject) => {
        let currentChunk: T[] = [];
        let currentLines: number[] = [];
        let currentMalformedLines: number[] = [];
        let leadingBlankLines = 0;
        let recordCount = 0;
        let shouldContinue = true;
        // Terminal state: set once the stream is finished for good — because onChunk asked to
        // stop (returned false), threw, or the parser errored. PapaParse still fires `complete`
        // after `parser.abort()`, so without this guard the final drain would replay any rows
        // left in the buffer through onChunk again (e.g. re-importing rows after a failure).
        let isTerminated = false;
        const readable = createReadableInput(fileOrBlob);

        /**
         * Drains full `chunkSize` batches from the buffer, invoking onChunk for each one.
         * When `flushRemainder` is true (no more data will arrive) it also processes the
         * final partial batch. Draining until the buffer is back below `chunkSize` keeps its
         * size bounded regardless of how many rows each parser chunk delivers.
         */
        const drainBufferedChunks = async (flushRemainder: boolean): Promise<void> => {
            const threshold = flushRemainder ? 1 : chunkSize;
            while (currentChunk.length >= threshold && shouldContinue) {
                const chunkToProcess = currentChunk.slice(0, chunkSize);
                const linesToProcess = currentLines.slice(0, chunkSize);
                currentChunk = currentChunk.slice(chunkSize);
                currentLines = currentLines.slice(chunkSize);
                // Lines grow with the rows, so the malformed lines of this batch are those up to its last line.
                const lastLine = linesToProcess[linesToProcess.length - 1] ?? 0;
                const malformedLinesToProcess = currentMalformedLines.filter(line => line <= lastLine);
                currentMalformedLines = currentMalformedLines.filter(line => line > lastLine);
                shouldContinue = await onChunk(chunkToProcess, linesToProcess, malformedLinesToProcess);
            }
        };

        Papa.parse<Record<string, string>>(readable, {
            worker: false, // WORKER_NOTE
            header: true,
            skipEmptyLines: false,
            beforeFirstChunk: text => {
                const { blankLines, rest } = splitLeadingBlankLines(text);
                recordCount = blankLines;
                leadingBlankLines = blankLines;
                return rest;
            },
            chunk: async (results, parser) => {
                if (isTerminated) return;
                try {
                    consoleLogger.debug(`Processing CSV chunk with ${results.data.length} rows.`);

                    // Number every record, blank ones included, then keep only the non-blank rows (LINE_NOTE).
                    const numberedRecords = results.data.map(row => ({ row, line: ++recordCount + 1 }));
                    const keptRecords = numberedRecords.filter(({ row }) => !isBlankRecord(row));
                    currentMalformedLines.push(
                        ...fieldCountMismatchLines(results.errors, numberedRecords, leadingBlankLines)
                    );

                    // Transform CSV rows to the desired format
                    consoleLogger.debug(`Transforming CSV rows according to dataColumns specification.`);
                    const transformedRows = keptRecords.map(({ row }) => {
                        const data = dataColumns.map(column => {
                            if (column.type === "string") {
                                return {
                                    key: column.key,
                                    type: column.type,
                                    value: row[column.key] || "",
                                };
                            } else {
                                return {
                                    key: column.key,
                                    type: column.type,
                                    value: toNumberOrUndefined(row[column.key]),
                                };
                            }
                        });
                        return data as unknown as T;
                    });

                    consoleLogger.debug(`Adding ${transformedRows.length} transformed rows to current chunk.`);
                    currentChunk.push(...transformedRows);
                    currentLines.push(...keptRecords.map(({ line }) => line));

                    // Process full chunks as soon as the buffer reaches the desired size,
                    // draining it back below the limit so it never grows unbounded.
                    if (currentChunk.length >= chunkSize) {
                        consoleLogger.debug(
                            `Current chunk size ${currentChunk.length} reached limit ${chunkSize}, processing chunk.`
                        );

                        parser.pause();

                        await drainBufferedChunks(false);

                        if (!shouldContinue) {
                            consoleLogger.debug(`Processing stopped by onChunk callback. Aborting parser.`);
                            isTerminated = true;
                            parser.abort();
                            resolve();
                            return;
                        }

                        consoleLogger.debug(`Resuming parser for next chunk.`);
                        parser.resume();
                    }
                } catch (error) {
                    consoleLogger.error(`Error processing CSV chunk: ${error}`);
                    isTerminated = true;
                    parser.abort();
                    reject(error);
                }
            },
            complete: async () => {
                // Skip the final drain if we already stopped/aborted/errored: the promise is
                // settled and the buffered rows must not be replayed through onChunk.
                if (isTerminated) {
                    consoleLogger.debug(`Parsing already terminated; skipping final drain of buffered rows.`);
                    return;
                }
                try {
                    // Process any remaining rows in chunks respecting the chunkSize limit
                    consoleLogger.debug(`Processing remaining rows in final chunks.`);
                    await drainBufferedChunks(true);
                    consoleLogger.debug(`Completed processing remaining rows in final chunks.`);
                    resolve();
                } catch (error) {
                    consoleLogger.error(`Error processing final CSV chunk: ${error}`);
                    isTerminated = true;
                    reject(error);
                }
            },
            error: error => {
                consoleLogger.error(`Error processing CSV file: ${error}`);
                isTerminated = true;
                reject(error);
            },
        });
    });
}

/**
 * Creates a readable input for Papa Parse based on the environment.
 * In Node.js, returns a true streaming ReadableStream from the blob.
 * In browser, returns the File directly.
 * If a Blob is provided in browser, throws an error.
 */
function createReadableInput(fileOrBlob: Blob | File): File | NodeJS.ReadableStream {
    const isNode = typeof process !== "undefined" && process.versions != null && process.versions.node != null;

    if (isNode) {
        // In Node.js, stream the blob in chunks to avoid OOM: chunks of 1 MB
        const chunkSize = 1 * 1024 * 1024;
        let position = 0;
        let isFirstChunk = true;
        const fileSize = fileOrBlob.size;

        const readable = new Readable({
            async read() {
                try {
                    if (position >= fileSize) {
                        this.push(null); // End of stream
                        return;
                    }

                    const end = Math.min(position + chunkSize, fileSize);
                    const slice = fileOrBlob.slice(position, end);
                    const arrayBuffer = await slice.arrayBuffer();
                    let buffer: Buffer = Buffer.from(arrayBuffer);

                    // Remove UTF-8 BOM once, if present
                    if (isFirstChunk) {
                        buffer = stripUtf8Bom(buffer);
                        isFirstChunk = false;
                    }

                    position = end;
                    this.push(buffer);
                } catch (error) {
                    this.destroy(error as Error);
                }
            },
        });
        // Emit text decoded as one UTF-8 stream: papaparse would otherwise decode each 1 MB chunk on its own,
        // garbling a multi-byte character (e.g. "µ") that falls across a chunk boundary.
        readable.setEncoding("utf8");
        return readable;
    } else if (!(fileOrBlob instanceof global.File)) {
        throw new Error("In browser environment, input must be a File.");
    }

    return fileOrBlob;
}

/**
 * Removes UTF-8 BOM (EF BB BF) from the beginning of a buffer if present.
 * Some CSV blobs include a BOM even when the original file does not.
 */
function stripUtf8Bom(buffer: Buffer): Buffer {
    if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
        return buffer.slice(3);
    }
    return buffer;
}
