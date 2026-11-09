import { vi } from "vitest";
import { Future } from "../../entities/Future";
import { GlassAsyncDeletion } from "../../entities/GlassAsyncDeletions";
import { GlassUploads } from "../../entities/GlassUploads";
import { GlassAsyncDeletionsRepository } from "../../repositories/GlassAsyncDeletionsRepository";
import { GlassUploadsRepository } from "../../repositories/GlassUploadsRepository";
import { GetRequestedAsyncDeletionsUseCase } from "../GetRequestedAsyncDeletionsUseCase";

const REQUEST = { requestedBy: "fra.user", requestedAt: "2026-11-06T10:00:00.000Z", reason: "wrong year" };

function entry(uploadId: string, overrides: Partial<GlassAsyncDeletion> = {}): GlassAsyncDeletion {
    return { uploadId, attempts: 0, status: "PENDING", ...overrides };
}

function upload(id: string, withRequest: boolean): GlassUploads {
    return {
        id,
        orgUnit: "FRA",
        module: "AMR",
        period: "2024",
        fileName: `${id}.csv`,
        ...(withRequest ? { deletionRequest: REQUEST } : {}),
    } as GlassUploads;
}

function build(queue: GlassAsyncDeletion[], uploads: GlassUploads[]) {
    const removeAsyncDeletions = vi.fn(() => Future.success<void, string>(undefined));
    const getByIds = vi.fn(() => Future.success<GlassUploads[], string>(uploads));
    const glassAsyncDeletionsRepository = {
        getAsyncDeletions: () => Future.success(queue),
        removeAsyncDeletions,
    } as unknown as GlassAsyncDeletionsRepository;
    // Only reads are provided: any write to an upload (delete, error flag) would throw.
    const glassUploadsRepository = { getByIds } as unknown as GlassUploadsRepository;
    const useCase = new GetRequestedAsyncDeletionsUseCase({ glassAsyncDeletionsRepository, glassUploadsRepository });
    return { useCase, removeAsyncDeletions, getByIds };
}

describe("GetRequestedAsyncDeletionsUseCase", () => {
    it("de-queues an upload with no request, leaves it untouched and keeps the next one", async () => {
        const { useCase, removeAsyncDeletions } = build(
            [entry("forged"), entry("asked")],
            [upload("forged", false), upload("asked", true)]
        );

        const result = await useCase.execute().toPromise();

        expect(removeAsyncDeletions).toHaveBeenCalledExactlyOnceWith(["forged"]);
        expect(result.asyncUploadsToDelete.map(e => e.uploadId)).toEqual(["asked"]);
        expect(result.queuedUploads.map(u => u.id)).toEqual(["asked"]);
        expect(result.refusedUploads.map(u => u.id)).toEqual(["forged"]);
    });

    it("refuses forged attempts and status as well", async () => {
        const { useCase, removeAsyncDeletions } = build(
            [
                entry("maxed", { attempts: 99 }),
                entry("running", { status: "DELETING", lastSeenAt: "2099-01-01T00:00:00.000Z" }),
            ],
            [upload("maxed", false), upload("running", false)]
        );

        const result = await useCase.execute().toPromise();

        expect(removeAsyncDeletions).toHaveBeenCalledExactlyOnceWith(["maxed", "running"]);
        expect(result.asyncUploadsToDelete).toEqual([]);
    });

    it("keeps an entry whose upload was not found, for the missing-upload clean-up", async () => {
        const { useCase, removeAsyncDeletions } = build([entry("gone")], []);

        const result = await useCase.execute().toPromise();

        expect(removeAsyncDeletions).not.toHaveBeenCalled();
        expect(result.asyncUploadsToDelete.map(e => e.uploadId)).toEqual(["gone"]);
        expect(result.refusedUploads).toEqual([]);
    });

    it("writes nothing when every queued upload has a request", async () => {
        const { useCase, removeAsyncDeletions } = build([entry("asked")], [upload("asked", true)]);

        const result = await useCase.execute().toPromise();

        expect(removeAsyncDeletions).not.toHaveBeenCalled();
        expect(result.asyncUploadsToDelete.map(e => e.uploadId)).toEqual(["asked"]);
    });

    it("does not read uploads when the queue is empty", async () => {
        const { useCase, getByIds } = build([], []);

        const result = await useCase.execute().toPromise();

        expect(getByIds).not.toHaveBeenCalled();
        expect(result.asyncUploadsToDelete).toEqual([]);
    });
});
