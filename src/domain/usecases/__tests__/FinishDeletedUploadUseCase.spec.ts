import { describe, expect, it, vi } from "vitest";
import { Future } from "../../entities/Future";
import { GlassAsyncDeletion } from "../../entities/GlassAsyncDeletions";
import { GlassUploads } from "../../entities/GlassUploads";
import { GlassAsyncDeletionsRepository } from "../../repositories/GlassAsyncDeletionsRepository";
import { GlassUploadsRepository } from "../../repositories/GlassUploadsRepository";
import { FinishDeletedUploadUseCase } from "../FinishDeletedUploadUseCase";
import { UPLOAD_DELETED_FILES_LEFT } from "../DeleteDocumentInfoByUploadIdUseCase";

/*
 * A queue entry whose upload the queue read (live uploads only) did not return. In memory: the queue and the uploads
 * DHIS2 holds, deleted ones included. finishDeletion stands in for DeleteDocumentInfoByUploadIdUseCase (own spec).
 */

const REQUEST = { requestedBy: "fra.user", requestedAt: "2026-12-14T10:00:00.000Z", reason: "wrong file" };

function upload(id: string, overrides: Partial<GlassUploads> = {}): GlassUploads {
    return {
        id,
        orgUnit: "FRA",
        fileId: `file-${id}`,
        eventListFileId: `list-${id}`,
        status: "VALIDATED",
        deletionRequest: REQUEST,
        deleted: true,
        ...overrides,
    } as GlassUploads;
}

function setup(options: {
    uploads?: GlassUploads[];
    queue?: GlassAsyncDeletion[];
    readError?: string;
    finishErrors?: string[];
    removeError?: string;
}) {
    const queue = { entries: options.queue ?? [{ uploadId: "u1", attempts: 0, status: "PENDING" }] };
    const finishErrors = [...(options.finishErrors ?? [])];
    const steps: string[] = [];
    const asyncDeletions = {
        getById: vi.fn((id: string) => Future.success(queue.entries.find(entry => entry.uploadId === id))),
        setStatus: vi.fn((ids: string[], status: GlassAsyncDeletion["status"]) => {
            steps.push(`status ${status}`);
            queue.entries = queue.entries.map(entry => (ids.includes(entry.uploadId) ? { ...entry, status } : entry));
            return Future.success<void, string>(undefined);
        }),
        removeAsyncDeletions: vi.fn((ids: string[]) => {
            steps.push("remove");
            if (options.removeError) return Future.error<string, void>(options.removeError);
            queue.entries = queue.entries.filter(entry => !ids.includes(entry.uploadId));
            return Future.success<void, string>(undefined);
        }),
        incrementAsyncDeletionAttemptsAndResetStatus: vi.fn((id: string) => {
            steps.push("count attempt");
            queue.entries = queue.entries.map(entry =>
                entry.uploadId === id ? { ...entry, attempts: entry.attempts + 1, status: "PENDING" } : entry
            );
            return Future.success<void, string>(undefined);
        }),
    };
    const uploads = {
        getByIdIncludingDeleted: vi.fn((id: string) =>
            options.readError
                ? Future.error<string, GlassUploads | undefined>(options.readError)
                : Future.success<GlassUploads | undefined, string>((options.uploads ?? []).find(u => u.id === id))
        ),
    };
    const finishDeletion = vi.fn((deleted: GlassUploads) => {
        steps.push(`finish ${deleted.id}`);
        const error = finishErrors.shift();
        return error
            ? Future.error<string, { statusWarning: undefined }>(
                  `${UPLOAD_DELETED_FILES_LEFT} upload ${deleted.id}: ${error}`
              )
            : Future.success<{ statusWarning: string | undefined }, string>({ statusWarning: undefined });
    });
    const useCase = new FinishDeletedUploadUseCase(
        {
            glassAsyncDeletionsRepository: asyncDeletions as unknown as GlassAsyncDeletionsRepository,
            glassUploadsRepository: uploads as unknown as GlassUploadsRepository,
        },
        finishDeletion
    );
    return { run: (id = "u1") => useCase.execute(id).toPromise(), queue, steps, finishDeletion, asyncDeletions };
}

describe("FinishDeletedUploadUseCase", () => {
    it("finishes the documents of an upload deleted by a run that failed on them, then removes the entry", async () => {
        const { run, queue, steps, finishDeletion } = setup({ uploads: [upload("u1")] });

        expect(await run()).toEqual({ kind: "finished", statusWarning: undefined });
        // Marked DELETING first, so a second process that re-reads the entry skips it.
        expect(steps).toEqual(["status DELETING", "finish u1", "remove"]);
        expect(finishDeletion).toHaveBeenCalledWith(expect.objectContaining({ id: "u1", fileId: "file-u1" }));
        expect(queue.entries).toEqual([]);
    });

    it("keeps the entry and counts one attempt when the documents fail again, and finishes on the next run", async () => {
        const { run, queue, steps } = setup({ uploads: [upload("u1")], finishErrors: ["HTTP 503"] });

        const first = await run();
        expect(first.kind).toBe("retry");
        expect(first.kind === "retry" && first.reason).toContain("HTTP 503");
        expect(queue.entries).toEqual([{ uploadId: "u1", attempts: 1, status: "PENDING" }]);

        expect((await run()).kind).toBe("finished");
        expect(queue.entries).toEqual([]);
        expect(steps.filter(step => step.startsWith("finish"))).toEqual(["finish u1", "finish u1"]);
    });

    it("a status warning of the shared delete is passed on, never hidden", async () => {
        const { run, finishDeletion } = setup({ uploads: [upload("u1", { status: "COMPLETED" })] });
        finishDeletion.mockImplementationOnce(() =>
            Future.success<{ statusWarning: string | undefined }, string>({ statusWarning: "reset refused" })
        );

        expect(await run()).toEqual({ kind: "finished", statusWarning: "reset refused" });
    });

    it("documents deleted but the entry cannot be removed: finished, and says so", async () => {
        const { run } = setup({ uploads: [upload("u1")], removeError: "DataStore write failed" });

        const result = await run();

        expect(result).toEqual(
            expect.objectContaining({ kind: "finished", queueNotRemoved: expect.stringContaining("DataStore") })
        );
    });

    it("drops an entry whose id DHIS2 does not hold at all, and deletes nothing", async () => {
        const { run, queue, finishDeletion } = setup({ uploads: [] });

        expect((await run()).kind).toBe("dropped");
        expect(queue.entries).toEqual([]);
        expect(finishDeletion).not.toHaveBeenCalled();
    });

    // Any logged-in account can write the queue: an entry alone never deletes anything.
    it("drops an entry whose deleted upload carries no deletion request, and deletes nothing", async () => {
        const { run, queue, finishDeletion } = setup({ uploads: [upload("u1", { deletionRequest: undefined })] });

        expect((await run()).kind).toBe("dropped");
        expect(queue.entries).toEqual([]);
        expect(finishDeletion).not.toHaveBeenCalled();
    });

    it("never finishes a live upload: one attempt counted, the entry kept, nothing deleted", async () => {
        const { run, queue, finishDeletion } = setup({ uploads: [upload("u1", { deleted: false })] });

        expect((await run()).kind).toBe("retry");
        expect(queue.entries).toEqual([{ uploadId: "u1", attempts: 1, status: "PENDING" }]);
        expect(finishDeletion).not.toHaveBeenCalled();
    });

    it("a failed read keeps the entry untouched: nothing is written or deleted", async () => {
        const { run, queue, steps } = setup({ uploads: [upload("u1")], readError: "HTTP 502" });

        expect(await run()).toEqual({ kind: "kept", reason: "the upload could not be read: HTTP 502" });
        expect(queue.entries).toEqual([{ uploadId: "u1", attempts: 0, status: "PENDING" }]);
        expect(steps).toEqual([]);
    });

    it("skips an entry another process already holds (not PENDING when re-read)", async () => {
        const { run, finishDeletion, steps } = setup({
            uploads: [upload("u1")],
            queue: [{ uploadId: "u1", attempts: 0, status: "DELETING" }],
        });

        expect(await run()).toEqual({ kind: "skipped" });
        expect(finishDeletion).not.toHaveBeenCalled();
        expect(steps).toEqual([]);
    });

    it("a duplicate request for the same upload finishes it once", async () => {
        const { run, finishDeletion } = setup({
            uploads: [upload("u1")],
            queue: [
                { uploadId: "u1", attempts: 0, status: "PENDING" },
                { uploadId: "u1", attempts: 0, status: "PENDING" },
            ],
        });

        expect((await run()).kind).toBe("finished");
        // Both entries left with the first; the second request finds no entry and does nothing.
        expect(await run()).toEqual({ kind: "skipped" });
        expect(finishDeletion).toHaveBeenCalledTimes(1);
    });
});
