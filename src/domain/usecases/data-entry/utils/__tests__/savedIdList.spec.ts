import { getNeedsReviewImportSummary, mayHoldImportedRecords, parseSavedIdList } from "../savedIdList";

describe("parseSavedIdList", () => {
    it("reads an array of non-empty text ids", () => {
        expect(parseSavedIdList('["a0000000001","a0000000002"]')).toEqual({
            kind: "ids",
            ids: ["a0000000001", "a0000000002"],
        });
    });

    it("tells an empty list apart from a usable one", () => {
        expect(parseSavedIdList("[]")).toEqual({ kind: "empty" });
        expect(parseSavedIdList("  [ ]\n")).toEqual({ kind: "empty" });
    });

    it.each([
        ["empty text", ""],
        ["truncated JSON", '["a0000000001",'],
        ["not JSON", "a0000000001"],
        ["null", "null"],
        ["an object", "{}"],
        ["an object with ids", '{"ids":["a0000000001"]}'],
        ["a string", '"a0000000001"'],
        ["a number", "1"],
        ["a boolean", "true"],
        ["an empty id", '["a0000000001",""]'],
        ["a blank id", '["a0000000001"," "]'],
        ["a numeric id", '["a0000000001",1]'],
        ["a null id", '["a0000000001",null]'],
        ["a nested array", '[["a0000000001"]]'],
        ["an object id", '[{"id":"a0000000001"}]'],
    ])("never turns %s into an empty list", (_name, text) => {
        expect(parseSavedIdList(text).kind).toBe("unusable");
    });
});

describe("mayHoldImportedRecords", () => {
    it("is false only for an UPLOADED upload, whatever the case", () => {
        expect(mayHoldImportedRecords({ status: "UPLOADED" })).toBe(false);
        expect(mayHoldImportedRecords({ status: "uploaded" as never })).toBe(false);
    });

    it.each(["IMPORTED", "VALIDATED", "COMPLETED", "DELETED", "SOMETHING_ELSE"])("is true for %s", status => {
        expect(mayHoldImportedRecords({ status: status as never })).toBe(true);
    });

    it("is true when the status is missing", () => {
        expect(mayHoldImportedRecords({ status: undefined as never })).toBe(true);
    });
});

describe("getNeedsReviewImportSummary", () => {
    it("is an ERROR with plain text that does not carry the technical reason", () => {
        const summary = getNeedsReviewImportSummary({ id: "upload00001", status: "VALIDATED" }, "SyntaxError: boom");

        expect(summary.status).toBe("ERROR");
        expect(summary.importCount).toEqual({ imported: 0, updated: 0, ignored: 0, deleted: 0, total: 0 });
        expect(summary.blockingErrors).toHaveLength(1);
        expect(summary.blockingErrors[0]?.error).toContain("contact the GLASS team");
        expect(summary.blockingErrors[0]?.error).toContain("upload00001");
        expect(summary.blockingErrors[0]?.error).not.toContain("SyntaxError");
    });
});
