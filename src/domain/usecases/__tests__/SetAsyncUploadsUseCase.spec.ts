import { vi } from "vitest";
import { Future } from "../../entities/Future";
import { GlassAsyncUpload } from "../../entities/GlassAsyncUploads";
import { GlassAsyncUploadsRepository } from "../../repositories/GlassAsyncUploadsRepository";
import { GlassUploadsRepository } from "../../repositories/GlassUploadsRepository";
import { SetAsyncUploadsUseCase, UPLOAD_NOT_QUEUED_ERROR } from "../SetAsyncUploadsUseCase";

const UPLOAD = "askedUpld01";
const OTHER = "otherUpld02";

const entry = (uploadId: string): GlassAsyncUpload => ({ uploadId, type: "primary", attempts: 0, status: "PENDING" });

/**
 * `lostSaves` saves are overwritten by a concurrent writer before the re-read (the entry is gone again);
 * later saves stay. The fake append is idempotent, like the real repository.
 */
function build(options: { lostSaves?: number; initial?: GlassAsyncUpload[]; saveError?: string; readError?: string }) {
    const queue: GlassAsyncUpload[] = [...(options.initial ?? [])];
    let saves = 0;
    const setAsyncUploadById = vi.fn((primary?: string, secondary?: string) => {
        saves++;
        if (options.saveError) return Future.error<string, void>(options.saveError);
        const uploadId = primary ?? secondary ?? "";
        if (saves > (options.lostSaves ?? 0) && !queue.some(item => item.uploadId === uploadId)) {
            queue.push({ ...entry(uploadId), type: primary ? "primary" : "secondary" });
        }
        return Future.success<void, string>(undefined);
    });
    const getAsyncUploads = vi.fn(() =>
        options.readError ? Future.error<string, GlassAsyncUpload[]>(options.readError) : Future.success([...queue])
    );
    const removeAsyncUploadById = vi.fn(() => Future.success<void, string>(undefined));
    const removeAsyncUploads = vi.fn(() => Future.success<void, string>(undefined));
    const glassAsyncUploadsRepository = {
        setAsyncUploadById,
        getAsyncUploads,
        removeAsyncUploadById,
        removeAsyncUploads,
    } as unknown as GlassAsyncUploadsRepository;
    const removeUpload = vi.fn();
    const glassUploadsRepository = { delete: removeUpload } as unknown as GlassUploadsRepository;
    const useCase = new SetAsyncUploadsUseCase({ glassAsyncUploadsRepository, glassUploadsRepository }, 0);
    return {
        useCase,
        setAsyncUploadById,
        getAsyncUploads,
        removeAsyncUploadById,
        removeAsyncUploads,
        removeUpload,
        queue,
    };
}

describe("SetAsyncUploadsUseCase", () => {
    let warn: { mock: { calls: unknown[][] }; mockRestore: () => void };
    beforeEach(() => {
        warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    });
    afterEach(() => warn.mockRestore());

    it("saves once and does not log when the entry is in the queue on re-read", async () => {
        const { useCase, setAsyncUploadById, queue } = build({});

        await useCase.execute(UPLOAD, undefined).toPromise();

        expect(setAsyncUploadById).toHaveBeenCalledTimes(1);
        expect(setAsyncUploadById).toHaveBeenCalledWith(UPLOAD, undefined);
        expect(queue.map(item => item.uploadId)).toEqual([UPLOAD]);
        expect(warn).not.toHaveBeenCalled();
    });

    it("keeps the unrelated entries of the queue as they were", async () => {
        const { useCase, queue } = build({ initial: [entry("first00001"), entry("second0002")] });

        await useCase.execute(UPLOAD, undefined).toPromise();

        expect(queue.map(item => item.uploadId)).toEqual(["first00001", "second0002", UPLOAD]);
    });

    it("an upload that is already queued is not queued twice", async () => {
        const { useCase, queue } = build({ initial: [entry(UPLOAD)] });

        await useCase.execute(UPLOAD, undefined).toPromise();
        await useCase.execute(UPLOAD, undefined).toPromise();

        expect(queue.filter(item => item.uploadId === UPLOAD)).toHaveLength(1);
    });

    it("queues independent uploads one after the other without retries", async () => {
        const { useCase, setAsyncUploadById, queue } = build({});

        await useCase.execute(UPLOAD, undefined).toPromise();
        await useCase.execute(OTHER, undefined).toPromise();

        expect(setAsyncUploadById).toHaveBeenCalledTimes(2);
        expect(queue.map(item => item.uploadId)).toEqual([UPLOAD, OTHER]);
    });

    it("reads back a secondary-only upload by its own id", async () => {
        const { useCase, queue } = build({});

        await useCase.execute(undefined, UPLOAD).toPromise();

        expect(queue).toEqual([{ ...entry(UPLOAD), type: "secondary" }]);
    });

    it("reads back the primary id when both ids are given", async () => {
        const { useCase, queue } = build({});

        await useCase.execute(UPLOAD, OTHER).toPromise();

        expect(queue.map(item => item.uploadId)).toEqual([UPLOAD]);
    });

    it("saves again when a concurrent write removed the entry, and logs it once", async () => {
        const { useCase, setAsyncUploadById, queue } = build({ lostSaves: 1 });

        await useCase.execute(UPLOAD, undefined).toPromise();

        expect(setAsyncUploadById).toHaveBeenCalledTimes(2);
        expect(queue.map(item => item.uploadId)).toEqual([UPLOAD]);
        expect(warn.mock.calls.map(call => call[0])).toEqual([
            `[async-uploads enqueue guard] READBACK_MISSING uploadId=${UPLOAD} attempt=1/3 queueSize=0 action=RETRY`,
        ]);
    });

    it("succeeds on the third and last attempt after two lost saves", async () => {
        const { useCase, setAsyncUploadById, queue } = build({ lostSaves: 2 });

        await useCase.execute(UPLOAD, undefined).toPromise();

        expect(setAsyncUploadById).toHaveBeenCalledTimes(3);
        expect(queue.map(item => item.uploadId)).toEqual([UPLOAD]);
        expect(warn).toHaveBeenCalledTimes(2);
    });

    it("fails with a clear message after three lost saves, and never saves a fourth time", async () => {
        const { useCase, setAsyncUploadById } = build({ lostSaves: 3 });

        await expect(useCase.execute(UPLOAD, undefined).toPromise()).rejects.toBe(UPLOAD_NOT_QUEUED_ERROR);

        expect(setAsyncUploadById).toHaveBeenCalledTimes(3);
        expect(warn.mock.calls.map(call => call[0])).toEqual([
            `[async-uploads enqueue guard] READBACK_MISSING uploadId=${UPLOAD} attempt=1/3 queueSize=0 action=RETRY`,
            `[async-uploads enqueue guard] READBACK_MISSING uploadId=${UPLOAD} attempt=2/3 queueSize=0 action=RETRY`,
            `[async-uploads enqueue guard] READBACK_MISSING uploadId=${UPLOAD} attempt=3/3 queueSize=0 action=GIVE_UP`,
        ]);
    });

    it("never logs file names or anything but the upload id and queue counts", async () => {
        const { useCase } = build({ lostSaves: 3, initial: [entry("first00001")] });

        await expect(useCase.execute(UPLOAD, undefined).toPromise()).rejects.toBe(UPLOAD_NOT_QUEUED_ERROR);

        for (const call of warn.mock.calls) {
            expect(call).toHaveLength(1);
            expect(call[0]).toMatch(
                /^\[async-uploads enqueue guard\] READBACK_MISSING uploadId=\w+ attempt=\d\/3 queueSize=\d+ action=(RETRY|GIVE_UP)$/
            );
        }
    });

    it("does not delete the upload or touch the queue on failure, so it stays available for recovery", async () => {
        const { useCase, removeAsyncUploadById, removeAsyncUploads, removeUpload, queue } = build({
            lostSaves: 3,
            initial: [entry("first00001")],
        });

        await expect(useCase.execute(UPLOAD, undefined).toPromise()).rejects.toBe(UPLOAD_NOT_QUEUED_ERROR);

        expect(removeAsyncUploadById).not.toHaveBeenCalled();
        expect(removeAsyncUploads).not.toHaveBeenCalled();
        expect(removeUpload).not.toHaveBeenCalled();
        expect(queue.map(item => item.uploadId)).toEqual(["first00001"]);
    });

    it("passes a save error on and does not read back or retry", async () => {
        const { useCase, setAsyncUploadById, getAsyncUploads } = build({ saveError: "boom" });

        await expect(useCase.execute(UPLOAD, undefined).toPromise()).rejects.toBe("boom");

        expect(setAsyncUploadById).toHaveBeenCalledTimes(1);
        expect(getAsyncUploads).not.toHaveBeenCalled();
    });

    it("fails, and does not report the upload as queued, when the read-back itself fails", async () => {
        const { useCase, setAsyncUploadById } = build({ readError: "no read" });

        await expect(useCase.execute(UPLOAD, undefined).toPromise()).rejects.toBe("no read");

        expect(setAsyncUploadById).toHaveBeenCalledTimes(1);
    });

    it("refuses a call with neither id before reading or writing anything", async () => {
        const { useCase, setAsyncUploadById } = build({});
        setAsyncUploadById.mockImplementation(() =>
            Future.error<string, void>("At least one of the primary or secondary upload id must be provided")
        );

        await expect(useCase.execute(undefined, undefined).toPromise()).rejects.toMatch(/At least one/);
    });
});
