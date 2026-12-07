import _ from "lodash";
import { ImportSummary, getDefaultErrorImportSummary } from "../../../entities/data-entry/ImportSummary";
import { GlassUploads } from "../../../entities/GlassUploads";
import { Id } from "../../../entities/Ref";
import consoleLogger from "../../../../utils/consoleLogger";

/** What the saved list of an upload's record ids (the list written when the file was imported) holds. */
export type SavedIdList = { kind: "ids"; ids: Id[] } | { kind: "empty" } | { kind: "unusable"; reason: string };

/** Reads the saved list (repeated ids once, as the scope checks have always read it). It never throws and never turns a malformed value into an empty list. */
export function parseSavedIdList(text: string): SavedIdList {
    let value: unknown;
    try {
        value = JSON.parse(text);
    } catch {
        return { kind: "unusable", reason: "the saved list is not valid JSON" };
    }

    if (!Array.isArray(value)) return { kind: "unusable", reason: "the saved list is not an array" };
    if (value.length === 0) return { kind: "empty" };
    if (!value.every(id => typeof id === "string" && id.trim() !== "")) {
        return { kind: "unusable", reason: "the saved list holds an id that is not a non-empty text" };
    }
    return { kind: "ids", ids: _.uniq(value) };
}

/**
 * Used only when an upload has NO saved list at all. An UPLOADED upload without a list is treated as never imported;
 * any other status (IMPORTED, VALIDATED, COMPLETED, a missing or unknown one) may hold records in DHIS2, so the missing
 * list cannot prove that none are left. An empty or unusable list is refused for every status (owner decision M3), so
 * this check does not apply to it. The stored status is not validated, so the comparison ignores case, as
 * secondaryUploadMayHoldValues does.
 */
export function mayHoldImportedRecords(upload: Pick<GlassUploads, "status">): boolean {
    return upload.status?.toUpperCase() !== "UPLOADED";
}

/**
 * The result of a delete that cannot establish what was imported. It is an ERROR summary, so the callers keep their
 * data-deleted flag unset and the upload record in place. The technical reason goes to the log, not to the user.
 *
 * Callers return it before this attempt deletes anything, so it never claims more than "this attempt deleted nothing
 * more". Whether records were deleted before is read from the upload's data-deleted flag: set means an earlier attempt
 * deleted the main records (AMC products, events), so the text says part of the data is already gone instead of "Nothing
 * was deleted" (C1). The first log line is the one the support runbook searches for.
 */
export function getNeedsReviewImportSummary(
    upload: Pick<GlassUploads, "id" | "status"> & Partial<Pick<GlassUploads, "eventListDataDeleted">>,
    reason: string
): ImportSummary {
    const deletedEarlier = upload.eventListDataDeleted === true;
    consoleLogger.error(
        deletedEarlier
            ? `Upload ${upload.id} (status ${upload.status}) needs manual review, part of its data was deleted earlier and this attempt deleted nothing more: ${reason}`
            : `Upload ${upload.id} (status ${upload.status}) needs manual review, nothing was deleted: ${reason}`
    );
    return getDefaultErrorImportSummary({
        blockingErrors: [
            {
                error: deletedEarlier
                    ? `The data of this upload could not be fully deleted: part of it was deleted earlier, and the list of the rest of its saved records is missing or unusable. This attempt deleted nothing more. Please contact the GLASS team (upload ${upload.id}).`
                    : `The data of this upload could not be deleted because the list of its saved records is missing or unusable. Nothing was deleted. Please contact the GLASS team (upload ${upload.id}).`,
                count: 1,
            },
        ],
    });
}
