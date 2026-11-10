import i18n from "../../../../locales";
import { ConsistencyError } from "../../../entities/data-entry/ImportSummary";

/**
 * Rows of a CSV with more or fewer values than the header row: the values of such a row sit in the wrong columns.
 * The usual cause is a comma inside a value that is not in quotes. `malformedLines` are the file lines the reader found.
 */
export function checkFieldCount(malformedLines: number[] = []): ConsistencyError[] {
    return malformedLines.length === 0
        ? []
        : [
              {
                  error: i18n.t(
                      "These rows have a different number of values than the header row. A comma inside a value that is not in quotes shifts the columns. Put the value in quotes or remove the comma, then upload the file again."
                  ),
                  count: malformedLines.length,
                  lines: malformedLines,
              },
          ];
}
