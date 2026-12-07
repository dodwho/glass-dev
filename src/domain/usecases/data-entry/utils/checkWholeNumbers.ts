import i18n from "../../../../locales";
import { ConsistencyError } from "../../../entities/data-entry/ImportSummary";
import { groupLineErrors } from "./groupLineErrors";

/**
 * DHIS2 keeps these counts only as whole numbers 0 or higher (INTEGER_ZERO_OR_POSITIVE) and ignores any other value,
 * after the rest of the file is saved; reported here before import instead. A blank cell (null) is left to other checks,
 * unless its column is in requiredColumns: then it is reported as missing, which is not the same as a reported 0.
 */
export function checkWholeNumbers<Row extends { line: number }>(
    rows: Row[],
    columns: Array<keyof Row & string>,
    requiredColumns: Array<keyof Row & string> = []
): ConsistencyError[] {
    return groupLineErrors(
        rows.flatMap(row =>
            columns.flatMap(column => {
                const value = row[column];
                if (value === null || value === undefined) {
                    return requiredColumns.includes(column)
                        ? [
                              {
                                  error: i18n.t(
                                      "{{column}} is required and is blank or missing. Enter a whole number 0 or higher (0 if none)",
                                      { column }
                                  ),
                                  line: row.line,
                              },
                          ]
                        : [];
                }
                return typeof value === "number" && Number.isInteger(value) && value >= 0
                    ? []
                    : [
                          {
                              error: i18n.t("{{column}} must be a whole number 0 or higher, such as 0, 25 or 1,234", {
                                  column,
                              }),
                              line: row.line,
                          },
                      ];
            })
        )
    );
}
