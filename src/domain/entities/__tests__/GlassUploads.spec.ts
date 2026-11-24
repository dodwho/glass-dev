import {
    canCompleteUpload,
    GlassUploadsStatus,
    hasCalculatedData,
    secondaryUploadMayHoldValues,
} from "../GlassUploads";

const statuses: GlassUploadsStatus[] = ["UPLOADED", "IMPORTED", "VALIDATED", "COMPLETED", "DELETED"];

describe("canCompleteUpload", () => {
    // IMPORTED means DHIS2 reported errors after the data was saved; such an upload must be deleted, not completed.
    it("allows only a VALIDATED upload to be completed", () => {
        expect(statuses.filter(canCompleteUpload)).toEqual(["VALIDATED"]);
    });
});

describe("secondaryUploadMayHoldValues", () => {
    it("skips the values of an UPLOADED file in modules that import in the first step", () => {
        expect(statuses.filter(status => secondaryUploadMayHoldValues(status, false))).toEqual([
            "IMPORTED",
            "VALIDATED",
            "COMPLETED",
            "DELETED",
        ]);
        // Stored statuses are cast without validation (GlassUploadsProgramRepository), so a lower-case one can arrive.
        expect(secondaryUploadMayHoldValues("uploaded" as GlassUploadsStatus, false)).toBe(false);
    });

    // An AMR aggregate import cut off before its status was saved leaves values behind an UPLOADED upload (Norway 2024)
    it("deletes the values of an AMR aggregate (dry-run) file whatever its status", () => {
        expect(statuses.every(status => secondaryUploadMayHoldValues(status, true))).toBe(true);
    });
});

describe("hasCalculatedData", () => {
    it("is true only when the upload lists calculated events that were not deleted", () => {
        expect(hasCalculatedData({})).toBe(false);
        expect(hasCalculatedData({ calculatedEventListFileId: "list" })).toBe(true);
        expect(hasCalculatedData({ calculatedEventListFileId: "list", calculatedEventListDataDeleted: true })).toBe(
            false
        );
    });
});
