import _ from "lodash";
import { Future, FutureData } from "../../../domain/entities/Future";
import {
    CustomDataColumns,
    CustomDataElementNumber,
    CustomDataElementString,
    FileRows,
} from "../../../domain/entities/data-entry/amr-individual-fungal-external/RISIndividualFungalData";
import { RISIndividualFungalDataRepository } from "../../../domain/repositories/data-entry/RISIndividualFungalDataRepository";
import { Row, Spreadsheet } from "../../../domain/repositories/SpreadsheetXlsxRepository";
import { AMR_INDIVIDUAL_FUNGAL_DATE_COLUMNS } from "../../../domain/usecases/data-entry/amr-individual-fungal/RISIndividualFungalFileValidations";
import consoleLogger from "../../../utils/consoleLogger";
import { getFileLine, SpreadsheetXlsxDataSource } from "../SpreadsheetXlsxDefaultRepository";
import {
    doesColumnExist,
    getDateValue,
    getRowCountAndSelectDistinctFromCsv,
    getTextValue,
    isCsvFile,
    parseCsvBlobInChunks,
    toNumberOrUndefined,
    validateCsvHeaders,
} from "../utils/CSVUtils";

const DATE_COLUMN_KEYS: string[] = AMR_INDIVIDUAL_FUNGAL_DATE_COLUMNS;

// AMR - INDIVIDUAL and AMR - FUNGAL MODULE: RIS INDIVIDUAL & FUNGAL DATA FILE
export class RISIndividualFungalDataCSVDefaultRepository implements RISIndividualFungalDataRepository {
    private mapRowToCustomDataColumns(dataColumns: CustomDataColumns, row: Row<string>): CustomDataColumns {
        return dataColumns.map(column => {
            // Date columns are normalized to ISO strings (handles both CSV literals and .xlsx serials).
            if (DATE_COLUMN_KEYS.includes(column.key))
                return {
                    key: column.key,
                    type: "string",
                    value: getDateValue(row, column.key),
                } as CustomDataElementString;
            else if (column.type === "string")
                return {
                    key: column.key,
                    type: column.type,
                    value: getTextValue(row, column.key),
                } as CustomDataElementString;
            // Same conversion as the streaming CSV parser, so a .xlsx and a .csv of the same file
            // produce identical data: a blank or non-numeric cell stays empty instead of becoming 0.
            else
                return {
                    key: column.key,
                    type: column.type,
                    value: toNumberOrUndefined(row[column.key]),
                } as CustomDataElementNumber;
        });
    }

    private mapSheetRows(dataColumns: CustomDataColumns, spreadsheet: Spreadsheet): FileRows {
        const sheetRows = spreadsheet.sheets[0]?.rows ?? []; //Only one sheet for AMR Individual & Fungal
        return {
            rows: sheetRows.map(row => this.mapRowToCustomDataColumns(dataColumns, row)),
            lines: sheetRows.map(getFileLine),
        };
    }

    get(dataColumns: CustomDataColumns, file: File): FutureData<FileRows> {
        return Future.fromPromise(new SpreadsheetXlsxDataSource().read(file)).map(spreadsheet =>
            this.mapSheetRows(dataColumns, spreadsheet)
        );
    }

    validate(
        dataColumns: CustomDataColumns,
        file: File | Blob
    ): FutureData<{ isValid: boolean; specimens: string[]; rows: number }> {
        if (isCsvFile(file)) {
            consoleLogger.debug("Validating CSV file");
            return this.validateCsv(
                file,
                dataColumns.map(col => col.key)
            );
        }

        const readPromise = new SpreadsheetXlsxDataSource().readFromBlob(file);
        return Future.fromPromise(readPromise).map(spreadsheet => {
            const sheet = spreadsheet.sheets[0]; //Only one sheet for AMR RIS

            const headerRow = sheet?.headers;

            if (headerRow) {
                const allRISIndividualFungalColsPresent = dataColumns.every(col => doesColumnExist(headerRow, col.key));

                const uniqSpecimens = _(sheet.rows)
                    .uniqBy("SPECIMEN")
                    .value()
                    .map(row => (row["SPECIMEN"] ? row["SPECIMEN"] : ""));

                return {
                    isValid: allRISIndividualFungalColsPresent ? true : false,
                    rows: sheet.rows.length,
                    specimens: uniqSpecimens,
                };
            } else
                return {
                    isValid: false,
                    rows: 0,
                    specimens: [],
                };
        });
    }

    private validateCsv(
        file: File | Blob,
        requiredColumns: string[]
    ): FutureData<{ isValid: boolean; specimens: string[]; rows: number }> {
        return Future.fromPromise(
            validateCsvHeaders(file, requiredColumns).then(headerValidationResult => {
                if (!headerValidationResult.valid) {
                    return {
                        isValid: false,
                        rows: 0,
                        specimens: [],
                    };
                }
                return getRowCountAndSelectDistinctFromCsv(file, ["SPECIMEN"]).then(distinctResult => {
                    return {
                        isValid: true,
                        rows: distinctResult.rows,
                        specimens: Array.from(distinctResult.distinct.get("SPECIMEN") || []),
                    };
                });
            })
        );
    }

    getFromBlob(dataColumns: CustomDataColumns, blob: Blob): FutureData<FileRows> {
        return Future.fromPromise(new SpreadsheetXlsxDataSource().readFromBlob(blob)).map(spreadsheet =>
            this.mapSheetRows(dataColumns, spreadsheet)
        );
    }

    getFromBlobInChunks(
        dataColumns: CustomDataColumns,
        blob: Blob,
        chunkSize: number,
        onChunk: (chunk: FileRows) => FutureData<boolean>
    ): FutureData<void> {
        if (isCsvFile(blob)) {
            return Future.fromPromise(
                parseCsvBlobInChunks<CustomDataColumns>(dataColumns, blob, chunkSize, (rows, lines, malformedLines) =>
                    onChunk({ rows, lines, malformedLines }).toPromise()
                )
            );
        } else {
            // xlsx (and other non-CSV) files are not streamed: read the whole file into memory as before,
            // then hand the rows to the caller in chunkSize slices so it gets the same chunked contract as CSV.
            consoleLogger.debug("Non-CSV file detected: reading it fully into memory before chunking rows.");
            return this.getFromBlob(dataColumns, blob).flatMap(fileRows =>
                this.emitRowsInChunks(fileRows, chunkSize, onChunk)
            );
        }
    }

    private emitRowsInChunks(
        fileRows: FileRows,
        chunkSize: number,
        onChunk: (chunk: FileRows) => FutureData<boolean>
    ): FutureData<void> {
        const chunk = { rows: fileRows.rows.slice(0, chunkSize), lines: fileRows.lines.slice(0, chunkSize) };
        if (chunk.rows.length === 0) return Future.success(undefined);

        const remainingRows = { rows: fileRows.rows.slice(chunkSize), lines: fileRows.lines.slice(chunkSize) };
        return onChunk(chunk).flatMap(shouldContinue => {
            if (!shouldContinue) return Future.success(undefined);
            return this.emitRowsInChunks(remainingRows, chunkSize, onChunk);
        });
    }
}
