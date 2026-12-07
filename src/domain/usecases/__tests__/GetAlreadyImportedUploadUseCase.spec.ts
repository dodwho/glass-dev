import { vi } from "vitest";
import { Future } from "../../entities/Future";
import { GlassUploads } from "../../entities/GlassUploads";
import {
    findAlreadyImportedUpload,
    GetAlreadyImportedUploadUseCase,
    isSameFile,
    isStartedImport,
    isUnresolvedUpload,
} from "../GetAlreadyImportedUploadUseCase";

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

    // Deliberate change: healthy (COMPLETED) uploads, because beside an IMPORTED one any different file is now refused.
    it("does not treat a year in brackets or other name changes as a copy suffix", () => {
        const uploads = [
            upload({ status: "COMPLETED", fileName: "ris (2023).csv" }),
            upload({ status: "COMPLETED", fileName: "ris_2024 (copy).csv" }),
            upload({ status: "COMPLETED", fileName: "ris_2024(1).csv" }),
        ];
        expect(findAlreadyImportedUpload(uploads, noneQueued, { ...file, fileName: "ris (2024).csv" })).toBeUndefined();
        expect(findAlreadyImportedUpload(uploads, noneQueued, file)).toBeUndefined();
    });

    // Deliberate change: this case used to expect "allowed" for an IMPORTED upload. An IMPORTED upload is unresolved
    // (see "an unresolved earlier upload"), so only healthy uploads (VALIDATED, COMPLETED) let a different file in.
    it("ignores a file with a different name, type or number of rows beside a healthy upload", () => {
        const uploads = [
            upload({ status: "COMPLETED", fileName: "ris_2024_v2.csv" }),
            upload({ status: "COMPLETED", fileType: "SAMPLE" }),
            upload({ status: "COMPLETED", rows: 1499 }),
        ];
        expect(findAlreadyImportedUpload(uploads, noneQueued, file)).toBeUndefined();
    });

    // Known gap R1 (not closed by the unresolved-upload guard): beside a HEALTHY upload a renamed or re-counted
    // corrected file cannot be told from a legitimate second file (Cote d'Ivoire 2022 holds 11 files), so it is allowed.
    it.each(["VALIDATED", "COMPLETED"] as const)(
        "allows a genuinely distinct second file beside a healthy %s upload (pins gap R1)",
        status => {
            const existing = upload({ status });
            expect(
                findAlreadyImportedUpload([existing], noneQueued, { ...file, fileName: "ris_2024_feb.csv", rows: 1200 })
            ).toBeUndefined();
            expect(
                findAlreadyImportedUpload([existing], noneQueued, { ...file, fileName: "ris_2024_v2.csv" })
            ).toBeUndefined();
            expect(findAlreadyImportedUpload([existing], noneQueued, { ...file, rows: 1499 })).toBeUndefined();
        }
    );

    it("allows a different file beside an upload that is only queued", () => {
        const queued = upload({ status: "UPLOADED" });
        expect(
            findAlreadyImportedUpload([queued], new Set(["upload1"]), { ...file, fileName: "ris_2024_feb.csv" })
        ).toBeUndefined();
    });

    // The unresolved-upload guard: an earlier upload of the same type that may still hold data refuses any new file.
    describe("an unresolved earlier upload (same file type, same-file rule)", () => {
        const renamed = { ...file, fileName: "ris_2024_corrected.csv" };
        const recounted = { ...file, rows: 1499 };
        const renamedAndRecounted = { ...file, fileName: "ris_2024_corrected.csv", rows: 1480 };
        const imported = upload({ status: "IMPORTED" });

        it.each([
            ["a renamed file", renamed],
            ["a file with a changed row count", recounted],
            ["a renamed file with a changed row count", renamedAndRecounted],
        ])("blocks %s while the IMPORTED upload still holds data", (_label, candidate) => {
            expect(findAlreadyImportedUpload([imported], noneQueued, candidate)).toBe(imported);
        });

        it("blocks a different file while a started import has an unknown outcome", () => {
            const started = upload({ status: "UPLOADED", eventListFileId: "id-list" });
            expect(findAlreadyImportedUpload([started], noneQueued, renamedAndRecounted)).toBe(started);
        });

        it.each(["COMPLETED", "VALIDATED", "IMPORTED"] as const)(
            "blocks a different file while a closed failed deletion of a %s upload left its data",
            status => {
                const deleteFailed = upload({ status, errorAsyncDeleting: true });
                expect(findAlreadyImportedUpload([deleteFailed], noneQueued, renamedAndRecounted)).toBe(deleteFailed);
            }
        );

        it("allows the replacement once the data is deleted or the upload record is gone", () => {
            const dataDeleted = [
                upload({ status: "IMPORTED", eventListDataDeleted: true }),
                upload({ id: "u2", status: "COMPLETED", errorAsyncDeleting: true, eventListDataDeleted: true }),
                upload({ id: "u3", status: "UPLOADED", eventListFileId: "id-list", eventListDataDeleted: true }),
            ];
            expect(findAlreadyImportedUpload(dataDeleted, noneQueued, renamedAndRecounted)).toBeUndefined();
            expect(findAlreadyImportedUpload([], noneQueued, renamedAndRecounted)).toBeUndefined();
        });

        it("still blocks the exact same file (existing rule)", () => {
            expect(findAlreadyImportedUpload([imported], noneQueued, file)).toBe(imported);
        });

        it("does not block a file of another type, such as RIS beside an unresolved SAMPLE File", () => {
            const sample = upload({ status: "IMPORTED", fileType: "SAMPLE" });
            expect(findAlreadyImportedUpload([sample], noneQueued, renamedAndRecounted)).toBeUndefined();
        });

        it("does not block when the upload has never held data (UPLOADED, no id list, not queued)", () => {
            expect(
                findAlreadyImportedUpload([upload({ status: "UPLOADED" })], noneQueued, renamedAndRecounted)
            ).toBeUndefined();
        });

        it("classifies the unresolved states", () => {
            expect(isUnresolvedUpload(upload({ status: "IMPORTED" }))).toBe(true);
            expect(isUnresolvedUpload(upload({ status: "IMPORTED", eventListDataDeleted: true }))).toBe(false);
            expect(isUnresolvedUpload(upload({ status: "UPLOADED", eventListFileId: "id-list" }))).toBe(true);
            expect(isUnresolvedUpload(upload({ status: "COMPLETED", errorAsyncDeleting: true }))).toBe(true);
            expect(isUnresolvedUpload(upload({ status: "COMPLETED" }))).toBe(false);
            expect(isUnresolvedUpload(upload({ status: "VALIDATED" }))).toBe(false);
            expect(isUnresolvedUpload(upload({ status: "UPLOADED" }))).toBe(false);
        });

        it("tells the same file from a different one", () => {
            expect(isSameFile(imported, file)).toBe(true);
            expect(isSameFile(upload({ fileName: "ris_2024 (1).csv" }), file)).toBe(true);
            expect(isSameFile(imported, renamed)).toBe(false);
            expect(isSameFile(imported, recounted)).toBe(false);
            expect(isSameFile(imported, { ...file, fileType: "SAMPLE" })).toBe(false);
        });

        it("changes nothing under the one-per-period rule (any live file already blocks)", () => {
            expect(findAlreadyImportedUpload([imported], noneQueued, renamedAndRecounted, "one-per-period")).toBe(
                imported
            );
            expect(
                findAlreadyImportedUpload(
                    [upload({ status: "COMPLETED" })],
                    noneQueued,
                    renamedAndRecounted,
                    "one-per-period"
                )
            ).toBeDefined();
            expect(
                findAlreadyImportedUpload(
                    [upload({ status: "COMPLETED", errorAsyncDeleting: true, eventListDataDeleted: true })],
                    noneQueued,
                    renamedAndRecounted,
                    "one-per-period"
                )
            ).toBeUndefined();
        });
    });

    // The scope (module, org unit, year) is set by the query, not by the predicate: pin that the candidate's own are used.
    describe("GetAlreadyImportedUploadUseCase.execute", () => {
        const stranded = upload({ status: "IMPORTED", period: "2024", orgUnit: "ou1", module: "module1" });

        function run(candidate: { moduleId: string; orgUnit: string; period: string }) {
            const getUploadsByModuleOUPeriod = vi.fn((params: { moduleId: string; orgUnit: string; period: string }) =>
                Future.success(
                    [stranded].filter(
                        u => u.module === params.moduleId && u.orgUnit === params.orgUnit && u.period === params.period
                    )
                )
            );
            const useCase = new GetAlreadyImportedUploadUseCase({
                glassUploadsRepository: { getUploadsByModuleOUPeriod },
                glassAsyncUploadsRepository: { getAsyncUploads: () => Future.success([]) },
            } as unknown as ConstructorParameters<typeof GetAlreadyImportedUploadUseCase>[0]);
            let result: unknown = "not run";
            useCase.execute({ ...candidate, file: { ...file, fileName: "other.csv", rows: 7 }, rule: "same-file" }).run(
                value => (result = value),
                error => {
                    throw new Error(String(error));
                }
            );
            return { result, getUploadsByModuleOUPeriod };
        }

        it("blocks a different file for the same module, org unit and year", () => {
            const { result, getUploadsByModuleOUPeriod } = run({ moduleId: "module1", orgUnit: "ou1", period: "2024" });
            expect(result).toBe(stranded);
            expect(getUploadsByModuleOUPeriod).toHaveBeenCalledWith({
                moduleId: "module1",
                orgUnit: "ou1",
                period: "2024",
            });
        });

        it.each([
            ["a different year", { moduleId: "module1", orgUnit: "ou1", period: "2025" }],
            ["a different org unit", { moduleId: "module1", orgUnit: "ou2", period: "2024" }],
            ["a different module", { moduleId: "module2", orgUnit: "ou1", period: "2024" }],
        ])("does not block %s", (_label, candidate) => {
            const { result, getUploadsByModuleOUPeriod } = run(candidate);
            expect(result).toBeUndefined();
            expect(getUploadsByModuleOUPeriod).toHaveBeenCalledWith(candidate);
        });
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

        // Deliberate change: a different file used to be allowed here. Its outcome is unknown, so any file of the same
        // type is refused until the started import is deleted (the unresolved-upload guard).
        it("refuses a different file of the same type too, but not a file of another type", () => {
            expect(findAlreadyImportedUpload([started], noneQueued, { ...file, fileName: "ris_2025.csv" })).toBe(
                started
            );
            expect(findAlreadyImportedUpload([started], noneQueued, { ...file, rows: 1499 })).toBe(started);
            expect(findAlreadyImportedUpload([started], noneQueued, { ...file, fileType: "SAMPLE" })).toBeUndefined();
        });

        it("does not affect an upload that never started an import", () => {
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
