import { vi } from "vitest";
import { AsyncUploadProgress } from "../../../../entities/AsyncUploadProgress";
import { Future } from "../../../../entities/Future";
import { GlassAsyncUpload } from "../../../../entities/GlassAsyncUploads";
import { AsyncUploadProgressRepository } from "../../../../repositories/AsyncUploadProgressRepository";
import { COMPLETED_RETRY_FACTOR, mayHaveCompletedImport, splitByMaxAttempts } from "../AsyncUploadProgressTracker";

/*
 * An Individual/Fungal upload that used up its attempts is marked failed and the country is told to upload it
 * again. If its import had in fact finished (only the final status could not be saved), that second upload stores
 * every patient twice. A COMPLETED progress record is the proof that the import finished.
 */

const MAX_ATTEMPTS = 3;

function queueItem(uploadId: string, attempts: number): GlassAsyncUpload {
    return { uploadId, type: "primary", attempts, status: "PENDING" };
}

function progress(uploadId: string, state: AsyncUploadProgress["state"]): AsyncUploadProgress {
    return {
        uploadId,
        runId: "run01",
        orgUnit: "countryOu01",
        trackedEntityType: "tet01",
        state,
        heartbeatAt: "2026-11-10T08:00:00.000Z",
        savedIdChunks: 1,
    };
}

describe("splitByMaxAttempts", () => {
    it("marks as failed an upload that used its attempts without a finished import", () => {
        const uploads = [queueItem("fresh", 0), queueItem("spent", MAX_ATTEMPTS)];

        const result = splitByMaxAttempts(uploads, [], MAX_ATTEMPTS);

        expect(result.toFail).toEqual(["spent"]);
        expect(result.toContinue.map(upload => upload.uploadId)).toEqual(["fresh"]);
    });

    it("does not mark as failed an upload that used its attempts but whose import is COMPLETED", () => {
        const result = splitByMaxAttempts(
            [queueItem("imported", MAX_ATTEMPTS + 2)],
            [progress("imported", "COMPLETED")],
            MAX_ATTEMPTS
        );

        expect(result.toFail).toEqual([]);
        expect(result.toContinue.map(upload => upload.uploadId)).toEqual(["imported"]);
    });

    it("still marks as failed an upload whose record is not COMPLETED (an interrupted import is undone first)", () => {
        const result = splitByMaxAttempts(
            [queueItem("a", MAX_ATTEMPTS), queueItem("b", MAX_ATTEMPTS)],
            [progress("a", "IN_PROGRESS"), progress("b", "UNDO_REQUIRED")],
            MAX_ATTEMPTS
        );

        expect(result.toFail).toEqual(["a", "b"]);
    });

    it("drops, without a failed mark, a COMPLETED upload whose retries never succeed", () => {
        const limit = MAX_ATTEMPTS * COMPLETED_RETRY_FACTOR;
        const result = splitByMaxAttempts(
            [queueItem("stuck", limit), queueItem("recent", limit - 1)],
            [progress("stuck", "COMPLETED"), progress("recent", "COMPLETED")],
            MAX_ATTEMPTS
        );

        expect(result.toFail).toEqual([]);
        expect(result.toDrop).toEqual(["stuck"]);
        expect(result.toContinue.map(upload => upload.uploadId)).toEqual(["recent"]);
    });
});

describe("mayHaveCompletedImport", () => {
    const repositoryReturning = (result: ReturnType<AsyncUploadProgressRepository["get"]>) =>
        ({ get: vi.fn(() => result) } as unknown as AsyncUploadProgressRepository);

    it("is true for a COMPLETED record and false for no record or another state", async () => {
        const completed = repositoryReturning(Future.success(progress("up1", "COMPLETED")));
        const running = repositoryReturning(Future.success(progress("up1", "IN_PROGRESS")));
        const none = repositoryReturning(Future.success(undefined));

        await expect(mayHaveCompletedImport(completed, "up1").toPromise()).resolves.toBe(true);
        await expect(mayHaveCompletedImport(running, "up1").toPromise()).resolves.toBe(false);
        await expect(mayHaveCompletedImport(none, "up1").toPromise()).resolves.toBe(false);
    });

    it("is true when the record cannot be read: the upload is then not marked as failed", async () => {
        const unreadable = repositoryReturning(Future.error("DHIS2 is down"));

        await expect(mayHaveCompletedImport(unreadable, "up1").toPromise()).resolves.toBe(true);
    });
});
