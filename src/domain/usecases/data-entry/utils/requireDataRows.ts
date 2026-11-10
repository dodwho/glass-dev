import i18n from "../../../../locales";
import { ConsistencyError } from "../../../entities/data-entry/ImportSummary";
import { Future, FutureData } from "../../../entities/Future";

export function noDataRowsMessage(): string {
    return i18n.t("The file has no data rows. Add the data below the column headers and upload it again.");
}

/** The same refusal as a blocking error, for imports that read the whole file before they check it. */
export function noDataRowsError(): ConsistencyError {
    return { error: noDataRowsMessage(), count: 1 };
}

/**
 * A file with the right columns but no data rows is refused when it is chosen: importing it would store nothing and
 * still look like a finished upload. The Future error is the message the person uploading sees.
 */
export function requireDataRows<T extends { isValid: boolean; rows: number }>(validation: T): FutureData<T> {
    return validation.isValid && validation.rows <= 0 ? Future.error(noDataRowsMessage()) : Future.success(validation);
}
