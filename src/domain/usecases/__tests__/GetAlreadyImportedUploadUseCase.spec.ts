import { GlassUploads } from "../../entities/GlassUploads";
import { findAlreadyImportedUpload, isStartedImport } from "../GetAlreadyImportedUploadUseCase";

const file = { fileName: "ris_2024.csv", fileType: "RIS", rows: 1500 };

function upload(overrides: Partial<GlassUploads>): GlassUploads {
    return {
        id: "upload1",
        batchId: "DS1",
        countryCode: "CPV",
        fileType: "RIS",
        fileId: "file1",
        fileName: "ris_2024.csv",
        inputLineNb: 0,
        outputLineNb: 0,
        period: "2024",
        specimens: [],
        status: "IMPORTED",
        uploadDate: "2026-09-01T10:00:00.000",
        dataSubmission: "ds1",
        module: "module1",
        orgUnit: "ou1",
        rows: 1500,
        correspondingRisUploadId: "",
        ...overrides,
    };
}

const noneQueued = new Set<string>();

describe("findAlreadyImportedUpload", () => {
    it.each(["IMPORTED", "VALIDATED", "COMPLETED"] as const)("finds the same file with status %s", status => {
        const existing = upload({ status });
        expect(findAlreadyImportedUpload([existing], noneQueued, file)).toBe(existing);
    });

    it("finds the same file waiting in the async-upload queue", () => {
        const existing = upload({ status: "UPLOADED" });
        expect(findAlreadyImportedUpload([existing], new Set(["upload1"]), file)).toBe(existing);
    });

    it("ignores an upload that was not imported and is not queued, so it can be retried", () => {
        expect(findAlreadyImportedUpload([upload({ status: "UPLOADED" })], noneQueued, file)).toBeUndefined();
    });

    it("ignores deleted uploads and uploads whose imported data was deleted", () => {
        const uploads = [upload({ status: "DELETED" }), upload({ status: "IMPORTED", eventListDataDeleted: true })];
        expect(findAlreadyImportedUpload(uploads, new Set(["upload1"]), file)).toBeUndefined();
    });

    it("treats a browser copy suffix as the same file, in either direction", () => {
        const original = upload({});
        const copy = upload({ id: "upload2", fileName: "ris_2024 (1).csv" });
        expect(findAlreadyImportedUpload([original], noneQueued, { ...file, fileName: "ris_2024 (1).csv" })).toBe(
            original
        );
        expect(findAlreadyImportedUpload([copy], noneQueued, file)).toBe(copy);
        expect(findAlreadyImportedUpload([copy], noneQueued, { ...file, fileName: "ris_2024 (12).csv" })).toBe(copy);
    });

    it("does not treat a year in brackets or other name changes as a copy suffix", () => {
        const uploads = [
            upload({ fileName: "ris (2023).csv" }),
            upload({ fileName: "ris_2024 (copy).csv" }),
            upload({ fileName: "ris_2024(1).csv" }),
        ];
        expect(findAlreadyImportedUpload(uploads, noneQueued, { ...file, fileName: "ris (2024).csv" })).toBeUndefined();
        expect(findAlreadyImportedUpload(uploads, noneQueued, file)).toBeUndefined();
    });

    it("ignores a file with a different name, type or number of rows", () => {
        const uploads = [
            upload({ fileName: "ris_2024_v2.csv" }),
            upload({ fileType: "SAMPLE" }),
            upload({ rows: 1499 }),
        ];
        expect(findAlreadyImportedUpload(uploads, noneQueued, file)).toBeUndefined();
    });

    // B-15: the id list is saved before the post, so a reload after a lost answer must not let the same file in again.
    describe("an upload whose import was started (id list saved, status still UPLOADED)", () => {
        const started = upload({ status: "UPLOADED", eventListFileId: "id-list" });

        it("refuses the same file after a reload, although the upload is not queued", () => {
            expect(findAlreadyImportedUpload([started], noneQueued, file)).toBe(started);
            expect(isStartedImport(started)).toBe(true);
        });

        it("lets the file in again once the rejected upload is deleted", () => {
            // Delete marks the list's data deleted, then removes the upload, which no longer comes back from DHIS2.
            const dataDeleted = { ...started, eventListDataDeleted: true };
            expect(findAlreadyImportedUpload([dataDeleted], noneQueued, file)).toBeUndefined();
            expect(findAlreadyImportedUpload([], noneQueued, file)).toBeUndefined();
        });

        it("does not affect an ordinary new file, or an upload that never started an import", () => {
            expect(findAlreadyImportedUpload([started], noneQueued, { ...file, fileName: "ris_2025.csv" })).toBe(
                undefined
            );
            expect(findAlreadyImportedUpload([started], noneQueued, { ...file, rows: 1499 })).toBeUndefined();
            expect(isStartedImport(upload({ status: "UPLOADED" }))).toBe(false);
            expect(isStartedImport(upload({ status: "IMPORTED", eventListFileId: "id-list" }))).toBe(false);
        });

        it("blocks any file for the period under the one-per-period rule", () => {
            expect(
                findAlreadyImportedUpload([started], noneQueued, { ...file, fileName: "other.xlsx" }, "one-per-period")
            ).toBe(started);
        });
    });

    describe("with the one-per-period rule", () => {
        const onePerPeriod = (uploads: GlassUploads[], queued = noneQueued) =>
            findAlreadyImportedUpload(uploads, queued, file, "one-per-period");

        it.each(["IMPORTED", "VALIDATED", "COMPLETED"] as const)(
            "finds a different file, of another type and size, with status %s",
            status => {
                const existing = upload({ status, fileName: "other.xlsx", fileType: "Substance Level Data", rows: 3 });
                expect(onePerPeriod([existing])).toBe(existing);
            }
        );

        it("finds a different file that is waiting in the async-upload queue", () => {
            const existing = upload({ status: "UPLOADED", fileName: "other.xlsx" });
            expect(onePerPeriod([existing], new Set(["upload1"]))).toBe(existing);
        });

        // The AMC delete removes the raw events, then the calculated ones; stopped in between, calculated data remains.
        it("finds an upload whose raw events were deleted but whose calculated events were not", () => {
            const halfDeleted = upload({
                status: "VALIDATED",
                eventListDataDeleted: true,
                calculatedEventListFileId: "calc-list",
            });
            expect(onePerPeriod([halfDeleted])).toBe(halfDeleted);
            expect(onePerPeriod([{ ...halfDeleted, calculatedEventListDataDeleted: true }])).toBeUndefined();
        });

        it("ignores uploads that hold no data, so the file can be replaced or retried", () => {
            const uploads = [
                upload({ status: "UPLOADED", fileName: "a.xlsx" }),
                upload({ status: "DELETED", fileName: "b.xlsx" }),
                upload({ status: "VALIDATED", fileName: "c.xlsx", eventListDataDeleted: true }),
            ];
            expect(onePerPeriod(uploads)).toBeUndefined();
        });
    });
});
