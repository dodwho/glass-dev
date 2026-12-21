import { ImportSummary } from "../../../../entities/data-entry/ImportSummary";
import { getDeleteFailure } from "../deleteFailure";
import { getDeleteImportSummary } from "../deleteTrackerData";

const E1100_TEXT =
    "User: `abc12345678`, is lacking F_TEI_CASCADE_DELETE authority to delete TrackedEntity: `def12345678`.";

const success: ImportSummary = {
    status: "SUCCESS",
    importCount: { imported: 0, updated: 0, ignored: 0, deleted: 5, total: 5 },
    nonBlockingErrors: [],
    blockingErrors: [],
};

describe("getDeleteFailure", () => {
    it("is undefined when nothing failed", () => {
        expect(getDeleteFailure([success, undefined])).toBeUndefined();
    });

    it("recognises the E1100 refusal of a whole delete and says nothing was deleted", () => {
        const summary = getDeleteImportSummary({ total: 150, remaining: Array(150).fill("x"), failures: [E1100_TEXT] });

        expect(getDeleteFailure([summary])).toMatchObject({ noPermission: true, nothingDeleted: true });
    });

    it("does not call a partial delete 'nothing deleted'", () => {
        const summary = getDeleteImportSummary({ total: 150, remaining: ["a"], failures: [E1100_TEXT] });

        expect(getDeleteFailure([summary])).toMatchObject({ noPermission: true, nothingDeleted: false });
    });

    it("counts the other file of a pair: a SAMPLE delete that worked means something was deleted", () => {
        const refused = getDeleteImportSummary({ total: 3, remaining: ["a", "b", "c"], failures: [E1100_TEXT] });

        expect(getDeleteFailure([refused, success])?.nothingDeleted).toBe(false);
    });

    it("keeps the retry lead of an ordinary failure and does not call it a permission problem", () => {
        const summary = getDeleteImportSummary({
            total: 10,
            remaining: ["a", "b"],
            failures: ["Delete request failed: timeout"],
        });

        expect(getDeleteFailure([summary])).toEqual({
            noPermission: false,
            nothingDeleted: false,
            retryLead: "2 of 10 records could not be deleted. Delete the upload again to retry.",
        });
    });
});
