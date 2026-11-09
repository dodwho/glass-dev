import { vi } from "vitest";
import { Future } from "../../entities/Future";
import { GlassAsyncDeletion } from "../../entities/GlassAsyncDeletions";
import { GlassUploads } from "../../entities/GlassUploads";
import { GlassAsyncDeletionsRepository } from "../../repositories/GlassAsyncDeletionsRepository";
import { GlassUploadsRepository } from "../../repositories/GlassUploadsRepository";
import { GetRequestedAsyncDeletionsUseCase } from "../GetRequestedAsyncDeletionsUseCase";

const REQUEST = { requestedBy: "fra.user", requestedAt: "2026-11-06T10:00:00.000Z", reason: "wrong year" };
// Valid DHIS2 uids (a letter, then 10 letters or digits).
const FORGED = "forgedUpld1";
const ASKED = "askedUpld01";
const MAXED = "maxedUpld01";
const RUNNING = "runningUp01";
const GONE = "goneUpload1";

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
            [entry(FORGED), entry(ASKED)],
            [upload(FORGED, false), upload(ASKED, true)]
        );

        const result = await useCase.execute().toPromise();

        expect(removeAsyncDeletions).toHaveBeenCalledExactlyOnceWith([FORGED]);
        expect(result.asyncUploadsToDelete.map(e => e.uploadId)).toEqual([ASKED]);
        expect(result.queuedUploads.map(u => u.id)).toEqual([ASKED]);
        expect(result.refusedUploads.map(u => u.id)).toEqual([FORGED]);
    });

    it("refuses forged attempts and status as well", async () => {
        const { useCase, removeAsyncDeletions } = build(
            [
                entry(MAXED, { attempts: 99 }),
                entry(RUNNING, { status: "DELETING", lastSeenAt: "2099-01-01T00:00:00.000Z" }),
            ],
            [upload(MAXED, false), upload(RUNNING, false)]
        );

        const result = await useCase.execute().toPromise();

        expect(removeAsyncDeletions).toHaveBeenCalledExactlyOnceWith([MAXED, RUNNING]);
        expect(result.asyncUploadsToDelete).toEqual([]);
    });

    it("de-queues an id that is not a uid without sending it to DHIS2, and keeps the rest", async () => {
        const { useCase, removeAsyncDeletions, getByIds } = build(
            [entry("xT06Missing1"), entry("bad;id"), entry(ASKED)],
            [upload(ASKED, true)]
        );

        const result = await useCase.execute().toPromise();

        expect(getByIds).toHaveBeenCalledExactlyOnceWith([ASKED]);
        expect(removeAsyncDeletions).toHaveBeenCalledExactlyOnceWith(["xT06Missing1", "bad;id"]);
        expect(result.malformedEntries.map(e => e.uploadId)).toEqual(["xT06Missing1", "bad;id"]);
        expect(result.asyncUploadsToDelete.map(e => e.uploadId)).toEqual([ASKED]);
    });

    it("keeps an entry whose upload was not found, for the missing-upload clean-up", async () => {
        const { useCase, removeAsyncDeletions } = build([entry(GONE)], []);

        const result = await useCase.execute().toPromise();

        expect(removeAsyncDeletions).not.toHaveBeenCalled();
        expect(result.asyncUploadsToDelete.map(e => e.uploadId)).toEqual([GONE]);
        expect(result.refusedUploads).toEqual([]);
    });

    it("writes nothing when every queued upload has a request", async () => {
        const { useCase, removeAsyncDeletions } = build([entry(ASKED)], [upload(ASKED, true)]);

        const result = await useCase.execute().toPromise();

        expect(removeAsyncDeletions).not.toHaveBeenCalled();
        expect(result.asyncUploadsToDelete.map(e => e.uploadId)).toEqual([ASKED]);
    });

    it("does not read uploads when the queue is empty or holds only malformed ids", async () => {
        for (const queue of [[], [entry("not-a-uid")]]) {
            const { useCase, getByIds } = build(queue, []);

            const result = await useCase.execute().toPromise();

            expect(getByIds).not.toHaveBeenCalled();
            expect(result.asyncUploadsToDelete).toEqual([]);
        }
    });
});
