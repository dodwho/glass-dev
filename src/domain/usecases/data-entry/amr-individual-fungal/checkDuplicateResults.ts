import i18n from "../../../../locales";
import {
    CustomDataColumns,
    withLines,
} from "../../../entities/data-entry/amr-individual-fungal-external/RISIndividualFungalData";
import { ConsistencyError } from "../../../entities/data-entry/ImportSummary";

/** Checks rows of one file, chunk after chunk: it remembers the results already seen in the file. */
export type DuplicateResultChecker = (rows: CustomDataColumns[], lines: number[]) => ConsistencyError[];

// DUPLICATE_KEY_NOTE: one row is one result: an isolate of a patient, taken on a date from a specimen, tested against an
// antibiotic (an antifungal in a Fungal file). The isolate and antibiotic alone do not identify it: countries number
// ISOLATEID again for each patient or hospital. Run over the 2024 and 2025 files of PROD (405 AMR uploads, 36 of them
// Individual or Fungal), (ISOLATEID, ANTIBIOTIC) alone repeated in 29 of the 36 files, up to 266,206 rows in one file;
// the key below repeated in 7, a few rows each. This is the key of the Python validator (validate_amr_individual.py),
// without COUNTRY and YEAR, which every row of a file must already share. A row missing any of these values cannot be
// matched, so it is left out.
const RESULT_KEY_COLUMNS = [
    "PATIENT_ID",
    "AGE",
    "GENDER",
    "SPECIMEN",
    "PATHOGEN",
    "ANTIBIOTIC",
    "ISOLATEID",
    "SAMPLE_DATE",
];
const KEY_SEPARATOR = "\u0000";

/**
 * A new checker for one file (WP2-31). It blocks a row that repeats the result (DUPLICATE_KEY_NOTE) of an earlier row of
 * the same file: each such row would be imported as a separate record, and removing imported individual records is
 * slow. The error lists the repeating rows; the first row of a result is not listed.
 */
export function createDuplicateResultChecker(): DuplicateResultChecker {
    const seen = new Set<string>();

    return (rows, lines) => {
        const repeatedLines = withLines(rows, lines).flatMap(({ item: row, line }) => {
            const key = getResultKey(row);
            if (key === undefined) return [];
            if (seen.has(key)) return [line];
            seen.add(key);
            return [];
        });

        return repeatedLines.length === 0
            ? []
            : [
                  {
                      error: i18n.t(
                          "These rows repeat an earlier row: the same patient, age, gender, specimen, pathogen, antibiotic, isolate and sample date. Keep one row for each result, then upload the file again."
                      ),
                      count: repeatedLines.length,
                      lines: repeatedLines,
                  },
              ];
    };
}

function getResultKey(row: CustomDataColumns): string | undefined {
    const values = RESULT_KEY_COLUMNS.map(column => String(row.find(item => item.key === column)?.value ?? "").trim());
    return values.some(value => value === "") ? undefined : values.join(KEY_SEPARATOR);
}
