import { createReplayRecordStubs } from "../replayRecordStubs";

describe("createReplayRecordStubs", () => {
    it("answers the three calls the import makes, as an upload with no list, and stores nothing", async () => {
        const { documentsStub, uploadsStub } = createReplayRecordStubs();

        const upload = await uploadsStub.getById("replay").runAsync();
        const saved = await documentsStub.save(new File([], "ids"), "EGASP").runAsync();
        const linked = await uploadsStub.setEventListFileId("replay", "doc").runAsync();

        expect(upload.data).toEqual({ id: "replay" });
        expect(saved.data).toBe("replay-document");
        expect(linked.error).toBeUndefined();
    });

    it("throws on any other call, so an unexpected write is noticed", () => {
        const { documentsStub, uploadsStub } = createReplayRecordStubs();

        expect(() => documentsStub.deleteDocumentApi("x")).toThrow("unexpected documents call deleteDocumentApi");
        expect(() => uploadsStub.getByIdIncludingDeleted("x")).toThrow(
            "unexpected uploads call getByIdIncludingDeleted"
        );
    });
});
