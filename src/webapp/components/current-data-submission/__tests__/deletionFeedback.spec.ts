import { describe, expect, it } from "vitest";
import { ImportSummary } from "../../../../domain/entities/data-entry/ImportSummary";
import { getDeleteImportSummary } from "../../../../domain/usecases/data-entry/utils/deleteTrackerData";
import { getDeletedCountText, getDeleteRefusalText, getUploadNotRemovedText } from "../deletionFeedback";

const summary = (deleted: number, total = deleted): ImportSummary => ({
    status: "SUCCESS",
    importCount: { imported: 0, updated: 0, ignored: 0, deleted, total },
    nonBlockingErrors: [],
    blockingErrors: [],
});

const E1100 = "User: `test_Ireland`, is lacking F_TEI_CASCADE_DELETE authority to delete TrackedEntity: `abc`";

describe("what the delete messages say", () => {
    // Was: "150 rows deleted" from the upload's row count while DHIS2 deleted none (FIR-3).
    it("the count is the one DHIS2 confirmed, never the file's rows", () => {
        expect(getDeletedCountText("RIS", summary(148, 150))).toBe("148 stored records deleted for the RIS file.");
        expect(getDeletedCountText("RIS", summary(0))).toBe("No stored records were found to delete for the RIS file.");
        expect(getDeletedCountText("RIS", undefined)).toBe("No stored records were found to delete for the RIS file.");
    });

    it("an E1100 refusal is shown as it is, and does not invite a retry", () => {
        const refused = getDeleteImportSummary({ total: 150, remaining: Array(150).fill("x"), failures: [E1100] });

        const text = getDeleteRefusalText(refused, undefined);

        expect(text).toMatch(/^This account is not allowed to delete these records:/);
        expect(text).toContain("Deleting again will fail the same way");
        expect(text).toContain("contact the GLASS team");
    });

    it("any other delete error keeps the generic message (undefined here)", () => {
        const partial = getDeleteImportSummary({
            total: 10,
            remaining: ["a"],
            failures: ["Delete request failed: 503"],
        });

        expect(getDeleteRefusalText(partial)).toBeUndefined();
        expect(partial.blockingErrors[0]?.error).toBe(
            "1 of 10 records could not be deleted. Delete the upload again to retry."
        );
    });

    it("a half-removed upload says what is left and what happens next, with the reason as it is", () => {
        const base = { fileName: "ris_2024.csv", error: "UPLOAD DELETED, FILES LEFT: upload u1: 503 / gateway" };

        expect(getUploadNotRemovedText({ ...base, filesLeft: false, queued: false })).toMatch(
            /^ris_2024\.csv: Its data was deleted, but the upload itself could not be removed\. It is still in the list: delete it again to finish\. \(.*503 \/ gateway\)$/
        );
        expect(getUploadNotRemovedText({ ...base, filesLeft: true, queued: true })).toContain(
            "GLASS will remove the file automatically; nothing else is needed."
        );
        expect(getUploadNotRemovedText({ ...base, filesLeft: true, queued: false })).toContain(
            "Please contact the GLASS team so they can remove it."
        );
    });
});
