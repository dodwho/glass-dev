import { vi } from "vitest";
import { AsyncUploadProgress, StoredAsyncUploadProgress } from "../../../../entities/AsyncUploadProgress";
import { Future } from "../../../../entities/Future";
import { AsyncUploadProgressRepository } from "../../../../repositories/AsyncUploadProgressRepository";
import { GlassUploadsRepository } from "../../../../repositories/GlassUploadsRepository";
import { TrackerRepository } from "../../../../repositories/TrackerRepository";
import { AsyncUploadProgressTracker, recoverInterruptedAsyncUploads } from "../AsyncUploadProgressTracker";

/*
 * B-17: a progress key that is there but cannot be used must never lead to a second import of the same file, and
 * nothing may be undone from it (its ids and run cannot be trusted).
 */

const params = { uploadId: "upload00001", orgUnit: "countryOu01", trackedEntityType: "CcgnfemKr5U" };

// Only these calls are provided: an undo (tracker reads, deletes) or an upload write would throw.
const untouchable = {
    trackerRepository: {} as TrackerRepository,
    glassUploadsRepository: {} as GlassUploadsRepository,
};

describe("an UNKNOWN progress record", () => {
    beforeEach(() => vi.spyOn(console, "error").mockImplementation(() => {}));
    afterEach(() => vi.restoreAllMocks());

    it("refuses to start the import, so a retry never imports the file a second time", async () => {
        const save = vi.fn(() => Future.success<void, string>(undefined));
        const asyncUploadProgressRepository = {
            get: () =>
                Future.error(`The progress record of upload ${params.uploadId} cannot be used: unknown state "DONE"`),
            save,
        } as unknown as AsyncUploadProgressRepository;

        const { error } = await AsyncUploadProgressTracker.start(
            { asyncUploadProgressRepository, ...untouchable },
            params
        ).runAsync();

        expect(error).toContain("cannot be used");
        expect(save).not.toHaveBeenCalled();
    });

    it("is never undone by the recovery", async () => {
        const unknown: StoredAsyncUploadProgress = { uploadId: "upload00002", state: "UNKNOWN", problem: "HTTP 500" };
        const completed: AsyncUploadProgress = {
            ...params,
            runId: "run00000001",
            state: "COMPLETED",
            heartbeatAt: "2026-11-20T10:00:00.000Z",
            savedIdChunks: 1,
        };
        const asyncUploadProgressRepository = {
            getAll: () => Future.success<StoredAsyncUploadProgress[], string>([unknown, completed]),
        } as unknown as AsyncUploadProgressRepository;

        const recovered = await recoverInterruptedAsyncUploads({
            asyncUploadProgressRepository,
            ...untouchable,
        }).toPromise();

        expect(recovered).toEqual([]);
    });
});
