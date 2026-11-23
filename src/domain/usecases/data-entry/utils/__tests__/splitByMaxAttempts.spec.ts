import { vi } from "vitest";
import { AsyncUploadProgress, UnknownAsyncUploadProgress } from "../../../../entities/AsyncUploadProgress";
import { Future } from "../../../../entities/Future";
import { GlassAsyncUpload } from "../../../../entities/GlassAsyncUploads";
import { AsyncUploadProgressRepository } from "../../../../repositories/AsyncUploadProgressRepository";
import { COMPLETED_RETRY_FACTOR, importProgressOf, splitByMaxAttempts } from "../AsyncUploadProgressTracker";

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

describe("splitByMaxAttempts with an UNKNOWN progress record (B-17)", () => {
    const unknown = (uploadId: string): UnknownAsyncUploadProgress => ({
        uploadId,
        state: "UNKNOWN",
        problem: 'unknown state "DONE"',
    });

    it("never marks it failed: the import may have stored data, and a failed mark invites a re-upload", () => {
        const result = splitByMaxAttempts([queueItem("odd", MAX_ATTEMPTS + 1)], [unknown("odd")], MAX_ATTEMPTS);

        expect(result.toFail).toEqual([]);
        expect(result.toContinue.map(upload => upload.uploadId)).toEqual(["odd"]);
    });

    it("is bounded: it leaves the queue without a failed mark after the same limit as a COMPLETED one", () => {
        const limit = MAX_ATTEMPTS * COMPLETED_RETRY_FACTOR;
        const result = splitByMaxAttempts([queueItem("odd", limit)], [unknown("odd")], MAX_ATTEMPTS);

        expect(result).toEqual({ toFail: [], toDrop: ["odd"], toContinue: [] });
    });
});

describe("importProgressOf", () => {
    const repositoryReturning = (result: ReturnType<AsyncUploadProgressRepository["get"]>) =>
        ({ get: vi.fn(() => result) } as unknown as AsyncUploadProgressRepository);

    it("is COMPLETED for a COMPLETED record and NOT_COMPLETED for no record or another state", async () => {
        const completed = repositoryReturning(Future.success(progress("up1", "COMPLETED")));
        const running = repositoryReturning(Future.success(progress("up1", "IN_PROGRESS")));
        const none = repositoryReturning(Future.success(undefined));

        await expect(importProgressOf(completed, "up1").toPromise()).resolves.toEqual({ state: "COMPLETED" });
        await expect(importProgressOf(running, "up1").toPromise()).resolves.toEqual({ state: "NOT_COMPLETED" });
        await expect(importProgressOf(none, "up1").toPromise()).resolves.toEqual({ state: "NOT_COMPLETED" });
    });

    it("is UNKNOWN, never COMPLETED, when the record cannot be read or used", async () => {
        const unreadable = repositoryReturning(Future.error("DHIS2 is down"));

        await expect(importProgressOf(unreadable, "up1").toPromise()).resolves.toEqual({
            state: "UNKNOWN",
            problem: "DHIS2 is down",
        });
    });
});
