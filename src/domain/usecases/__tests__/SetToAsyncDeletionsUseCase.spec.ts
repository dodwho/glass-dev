import { vi } from "vitest";
import { Future } from "../../entities/Future";
import { GlassAsyncDeletion } from "../../entities/GlassAsyncDeletions";
import { GlassAsyncDeletionsRepository } from "../../repositories/GlassAsyncDeletionsRepository";
import { GlassAsyncUploadsRepository } from "../../repositories/GlassAsyncUploadsRepository";
import { GlassUploadsRepository } from "../../repositories/GlassUploadsRepository";
import { DELETION_NOT_RECORDED_ERROR, SetToAsyncDeletionsUseCase } from "../SetToAsyncDeletionsUseCase";

const UPLOAD = "askedUpld01";

/** `lostSaves` saves are overwritten by a concurrent writer before the re-read; later ones stay. */
function build(lostSaves: number) {
    const queue: GlassAsyncDeletion[] = [];
    let saves = 0;
    const setToAsyncDeletions = vi.fn((uploadId: string) => {
        saves++;
        if (saves > lostSaves) queue.push({ uploadId, attempts: 0, status: "PENDING" });
        return Future.success<void, string>(undefined);
    });
    const glassAsyncDeletionsRepository = {
        setToAsyncDeletions,
        getById: (uploadId: string) => Future.success(queue.find(entry => entry.uploadId === uploadId)),
    } as unknown as GlassAsyncDeletionsRepository;
    const glassAsyncUploadsRepository = {
        getAsyncUploads: () => Future.success([]),
    } as unknown as GlassAsyncUploadsRepository;
    const useCase = new SetToAsyncDeletionsUseCase(
        {
            glassAsyncDeletionsRepository,
            glassAsyncUploadsRepository,
            glassUploadsRepository: {} as GlassUploadsRepository,
        },
        0
    );
    return { useCase, setToAsyncDeletions, queue };
}

describe("SetToAsyncDeletionsUseCase", () => {
    it("saves once when the request is still in the queue on re-read", async () => {
        const { useCase, setToAsyncDeletions, queue } = build(0);

        await useCase.execute(UPLOAD).toPromise();

        expect(setToAsyncDeletions).toHaveBeenCalledTimes(1);
        expect(queue.map(entry => entry.uploadId)).toEqual([UPLOAD]);
    });

    it("saves again when a concurrent write removed the request", async () => {
        const { useCase, setToAsyncDeletions, queue } = build(2);

        await useCase.execute(UPLOAD).toPromise();

        expect(setToAsyncDeletions).toHaveBeenCalledTimes(3);
        expect(queue.map(entry => entry.uploadId)).toEqual([UPLOAD]);
    });

    it("fails with a clear message after three lost saves", async () => {
        const { useCase, setToAsyncDeletions } = build(3);

        await expect(useCase.execute(UPLOAD).toPromise()).rejects.toBe(DELETION_NOT_RECORDED_ERROR);
        expect(setToAsyncDeletions).toHaveBeenCalledTimes(3);
    });
});
