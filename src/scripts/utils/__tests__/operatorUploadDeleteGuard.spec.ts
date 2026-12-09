import { describe, expect, it, vi } from "vitest";
import { GlassUploads } from "../../../domain/entities/GlassUploads";
import { deleteUploadsIfResolved, getUnresolvedUploadRefusal } from "../operatorUploadDeleteGuard";

function upload(overrides: Partial<GlassUploads> = {}): GlassUploads {
    return {
        id: "up1",
        status: "IMPORTED",
        ...overrides,
    } as GlassUploads;
}

function readUpload(uploads: Record<string, GlassUploads>, id: string): Promise<GlassUploads> {
    const found = uploads[id];
    return found ? Promise.resolve(found) : Promise.reject(`no upload ${id}`);
}

describe("getUnresolvedUploadRefusal", () => {
    it("refuses an upload whose primary list is saved and its data not marked deleted, for any status", () => {
        for (const status of ["UPLOADED", "IMPORTED", "VALIDATED", "COMPLETED"] as const) {
            expect(getUnresolvedUploadRefusal(upload({ status, eventListFileId: "list" }))).toContain(
                "its list of imported records"
            );
        }
    });

    it("refuses an upload whose calculated list is saved and its data not marked deleted", () => {
        expect(getUnresolvedUploadRefusal(upload({ calculatedEventListFileId: "calc" }))).toContain(
            "its list of calculated records"
        );
    });

    it("names both lists when both are unresolved, and still refuses when only the calculated one is", () => {
        const both = getUnresolvedUploadRefusal(upload({ eventListFileId: "l", calculatedEventListFileId: "c" }));
        expect(both).toContain("imported records and its list of calculated records");
        const mixed = getUnresolvedUploadRefusal(
            upload({ eventListFileId: "l", eventListDataDeleted: true, calculatedEventListFileId: "c" })
        );
        expect(mixed).toContain("its list of calculated records");
        expect(mixed).not.toContain("imported records");
    });

    it("allows an upload whose lists are all marked as data deleted (the app deleted the data)", () => {
        expect(
            getUnresolvedUploadRefusal(
                upload({
                    eventListFileId: "l",
                    eventListDataDeleted: true,
                    calculatedEventListFileId: "c",
                    calculatedEventListDataDeleted: true,
                })
            )
        ).toBeUndefined();
    });

    it("keeps today's rule for an UPLOADED upload with no list: no refusal added (not proof of no data)", () => {
        expect(getUnresolvedUploadRefusal(upload({ status: "UPLOADED" }))).toBeUndefined();
    });
});

describe("deleteUploadsIfResolved", () => {
    it("deletes nothing when one upload of several is unresolved, even after safe ones", async () => {
        const uploads: Record<string, GlassUploads> = {
            a: upload({ id: "a", eventListFileId: "l", eventListDataDeleted: true }),
            b: upload({ id: "b", eventListFileId: "l" }),
            c: upload({ id: "c", status: "UPLOADED" }),
        };
        const getUpload = vi.fn((id: string) => readUpload(uploads, id));
        const deleteOne = vi.fn(() => Promise.resolve("deleted"));

        const outcome = await deleteUploadsIfResolved({ uploadIds: ["a", "b", "c"], getUpload, deleteOne });

        expect(outcome).toEqual({ refusal: expect.stringContaining("Upload b") });
        expect(deleteOne).not.toHaveBeenCalled();
    });

    it("deletes nothing when an upload cannot be read", async () => {
        const getUpload = vi.fn(() => Promise.reject("timeout"));
        const deleteOne = vi.fn(() => Promise.resolve("deleted"));

        const outcome = await deleteUploadsIfResolved({ uploadIds: ["a"], getUpload, deleteOne });

        expect(outcome).toEqual({ refusal: expect.stringContaining("could not be read") });
        expect(deleteOne).not.toHaveBeenCalled();
    });

    it("deletes every upload, in order, when all are resolved (data deleted, or never imported)", async () => {
        const uploads: Record<string, GlassUploads> = {
            a: upload({ id: "a", eventListFileId: "l", eventListDataDeleted: true }),
            c: upload({ id: "c", status: "UPLOADED" }),
        };
        const getUpload = vi.fn((id: string) => readUpload(uploads, id));
        const deleteOne = vi.fn((id: string) => Promise.resolve(`deleted ${id}`));

        const outcome = await deleteUploadsIfResolved({ uploadIds: ["a", "c"], getUpload, deleteOne });

        expect(outcome).toEqual({ results: ["deleted a", "deleted c"] });
        expect(deleteOne.mock.calls.map(([id]) => id)).toEqual(["a", "c"]);
    });
});
