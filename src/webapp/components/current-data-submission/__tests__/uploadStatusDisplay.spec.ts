import { GlassUploadsStatus } from "../../../../domain/entities/GlassUploads";
import { getUploadDisplayState, getUploadStatusText, UploadActivity } from "../uploadStatusDisplay";

const idle: UploadActivity = {
    moduleName: "AMR - Individual",
    waitingToImport: false,
    importing: false,
    deleteFailed: false,
};
const upload = (status: string, extra = {}) => ({ status: status as GlassUploadsStatus, ...extra });

describe("getUploadDisplayState", () => {
    it("keeps the stored status for healthy uploads, whatever its case", () => {
        expect(getUploadDisplayState(upload("UPLOADED"), idle)).toBe("UPLOADED");
        expect(getUploadDisplayState(upload("VALIDATED"), idle)).toBe("VALIDATED");
        expect(getUploadDisplayState(upload("completed"), idle)).toBe("COMPLETED");
        expect(getUploadDisplayState(upload("something_new"), idle)).toBe("OTHER");
    });

    it("shows IMPORTED as it is in AMC, even with an error summary", () => {
        expect(
            getUploadDisplayState(upload("IMPORTED", { hasImportSummary: true }), { ...idle, moduleName: "AMC" })
        ).toBe("IMPORTED");
    });

    it("tells IMPORTED with an error summary from IMPORTED without one in the other modules", () => {
        expect(getUploadDisplayState(upload("IMPORTED", { hasImportSummary: true }), idle)).toBe(
            "IMPORTED_WITH_ERRORS"
        );
        expect(getUploadDisplayState(upload("IMPORTED"), idle)).toBe("IMPORTED_NO_SUMMARY");
    });

    it("calls an UPLOADED upload with an undeleted id list an import not confirmed", () => {
        expect(getUploadDisplayState(upload("UPLOADED", { eventListFileId: "list" }), idle)).toBe(
            "IMPORT_NOT_CONFIRMED"
        );
        expect(
            getUploadDisplayState(upload("UPLOADED", { eventListFileId: "list", eventListDataDeleted: true }), idle)
        ).toBe("UPLOADED");
    });

    it("tells waiting from importing, and queued deletion from a running one", () => {
        expect(getUploadDisplayState(upload("UPLOADED"), { ...idle, waitingToImport: true })).toBe("WAITING");
        expect(getUploadDisplayState(upload("UPLOADED"), { ...idle, importing: true })).toBe("IMPORTING");
        expect(getUploadDisplayState(upload("VALIDATED"), { ...idle, deletion: "PENDING" })).toBe("DELETE_QUEUED");
        expect(getUploadDisplayState(upload("VALIDATED"), { ...idle, deletion: "DELETING" })).toBe("DELETING");
    });

    it("lets a failed deletion win over every other state, and a deletion over an import", () => {
        const busy = { ...idle, waitingToImport: true, importing: true, deletion: "DELETING" as const };

        expect(
            getUploadDisplayState(upload("IMPORTED", { hasImportSummary: true }), { ...busy, deleteFailed: true })
        ).toBe("DELETE_FAILED");
        expect(getUploadDisplayState(upload("UPLOADED"), busy)).toBe("DELETING");
    });
});

describe("getUploadStatusText", () => {
    const states = [
        "UPLOADED",
        "WAITING",
        "IMPORTING",
        "IMPORT_NOT_CONFIRMED",
        "IMPORTED",
        "IMPORTED_NO_SUMMARY",
        "IMPORTED_WITH_ERRORS",
        "VALIDATED",
        "COMPLETED",
        "DELETE_QUEUED",
        "DELETING",
        "DELETE_FAILED",
    ] as const;

    it.each(states)("%s: the tooltip starts with the visible label", state => {
        const { label, description } = getUploadStatusText(state, "");

        expect(label).not.toBe("");
        expect(description?.startsWith(label)).toBe(true);
    });

    it("has a different label for every state, so no two are confused", () => {
        const labels = states.map(state => getUploadStatusText(state, "").label);

        expect(new Set(labels).size).toBe(states.length);
    });

    it("never says a data-holding IMPORTED state is nothing to worry about", () => {
        expect(getUploadStatusText("IMPORTED_WITH_ERRORS", "").description).toContain("may already be in GLASS");
        expect(getUploadStatusText("IMPORTED_NO_SUMMARY", "").description).toContain("may already be in GLASS");
    });

    it("shows an unknown stored status in capitals, with no tooltip", () => {
        expect(getUploadStatusText("OTHER", "something_new")).toEqual({ label: "SOMETHING_NEW" });
    });
});
