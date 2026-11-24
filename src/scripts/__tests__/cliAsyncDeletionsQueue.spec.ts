import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Future, FutureData } from "../../domain/entities/Future";
import { GlassAsyncDeletion, GlassAsyncDeletionStatus } from "../../domain/entities/GlassAsyncDeletions";
import { GlassUploads } from "../../domain/entities/GlassUploads";

/*
 * The deletion server's run (cliAsyncDeletions.ts) with a queue entry whose upload no longer exists and that has used
 * all its attempts, next to an unrelated valid deletion. Real code: the server's handler, the queue reader
 * (GetRequestedAsyncDeletionsUseCase) and the uploads repository's setMultipleErrorAsyncDeleting/updateMultipleUploads.
 * Faked: DHIS2 itself (the uploads list read and the tracker write), the DataStore queue (in memory) and the per-upload
 * deletion (ProcessAsyncDeletionUseCase.execute, which has its own spec): the test only records which queued uploads
 * reach it. One process, no concurrency: nothing here says anything about two servers running at once.
 */

const REQUEST = { requestedBy: "fra.user", requestedAt: "2026-11-06T10:00:00.000Z", reason: "wrong year" };
const STALE = "staleUpld01"; // queued, upload no longer in DHIS2
const VALID = "validUpld01"; // queued, upload exists with a deletion request
const MAX_ATTEMPTS = 3;

const dhis2 = {
    uploads: [] as GlassUploads[],
    readError: undefined as string | undefined,
    writes: [] as GlassUploads[][],
};
const queue = { entries: [] as GlassAsyncDeletion[] };
const failRun = vi.fn();

vi.mock("dotenv/config", () => ({}));
vi.mock("cmd-ts", async importOriginal => ({
    ...(await importOriginal<typeof import("cmd-ts")>()),
    command: (config: unknown) => config,
    run: (cmd: { handler: (args: object) => Promise<void> }) => cmd.handler({}),
}));
vi.mock("../common", () => ({
    failRun: (message: string) => failRun(message),
    getEnvVars: () => ({ url: "http://dhis2.test", auth: undefined }),
    getInstance: () => ({ url: "http://dhis2.test" }),
    warmUpSession: () => Promise.resolve(),
}));
vi.mock("../../utils/d2-api", () => ({ getD2APiFromInstance: () => ({}) }));
vi.mock("../../data/data-store/DataStoreClient", () => ({ DataStoreClient: class {} }));
vi.mock("../../data/repositories/GeneralInfoDefaultRepository", () => ({
    GeneralInfoDefaultRepository: class {
        get = () => Future.success({ maxAttemptsForAsyncDeletions: MAX_ATTEMPTS });
    },
}));
vi.mock("../../data/repositories/GlassModuleDefaultRepository", () => ({
    GlassModuleDefaultRepository: class {
        getAll = () => Future.success([{ id: "amrModule1", name: "AMR" }]);
    },
}));
vi.mock("../../data/repositories/GlassDataSubmissionSelectedRepository", () => ({
    getGlassDataSubmissionRepository: () => ({}),
}));
vi.mock("../../data/repositories/GlassAsyncDeletionsDefaultRepository", () => ({
    GlassAsyncDeletionsDefaultRepository: class {
        getAsyncDeletions = () => Future.success(queue.entries.map(entry => ({ ...entry })));
        removeAsyncDeletions = (ids: string[]) => {
            queue.entries = queue.entries.filter(entry => !ids.includes(entry.uploadId));
            return Future.success(undefined);
        };
        setStatus = (ids: string[], status: GlassAsyncDeletionStatus) => {
            queue.entries = queue.entries.map(entry => (ids.includes(entry.uploadId) ? { ...entry, status } : entry));
            return Future.success(undefined);
        };
        incrementAsyncDeletionAttemptsAndResetStatus = (id: string) => {
            queue.entries = queue.entries.map(entry =>
                entry.uploadId === id ? { ...entry, attempts: entry.attempts + 1, status: "PENDING" } : entry
            );
            return Future.success(undefined);
        };
    },
}));

function upload(id: string): GlassUploads {
    return {
        id,
        orgUnit: "FRA",
        module: "amrModule1",
        period: "2024",
        fileName: `${id}.csv`,
        fileType: "RIS",
        status: "COMPLETED",
        deletionRequest: REQUEST,
    } as GlassUploads;
}

async function runServerOnce() {
    vi.resetModules();
    const { GlassUploadsProgramRepository } = await import("../../data/repositories/GlassUploadsProgramRepository");
    const { ProcessAsyncDeletionUseCase } = await import("../../domain/usecases/ProcessAsyncDeletionUseCase");
    const consoleLogger = (await import("../../utils/consoleLogger")).default;

    // DHIS2's event list (events?event=a;b) leaves out ids it does not find; a failed request is an error.
    vi.spyOn(GlassUploadsProgramRepository.prototype, "getByIds").mockImplementation(
        (ids: string[]): FutureData<GlassUploads[]> =>
            dhis2.readError
                ? Future.error(dhis2.readError)
                : Future.success(dhis2.uploads.filter(upload => ids.includes(upload.id)))
    );
    // The tracker write (api.tracker.post), by either private path updateMultipleUploads takes.
    for (const method of ["saveUploads", "saveUploadsWithFileResourceIds"]) {
        vi.spyOn(GlassUploadsProgramRepository.prototype as any, method).mockImplementation((uploads: unknown) => {
            dhis2.writes.push(uploads as GlassUploads[]);
            return Future.success(undefined);
        });
    }
    const processed: string[] = [];
    vi.spyOn(ProcessAsyncDeletionUseCase.prototype, "execute").mockImplementation(queued => {
        processed.push(queued.id);
        queue.entries = queue.entries.filter(entry => entry.uploadId !== queued.id);
        return Future.success({ kind: "deleted", uploadIds: [queued.id], statusWarnings: [] });
    });

    // The run is over at its final callback only: SUCCESS/END (debug), FINISHED WITH PROBLEMS, or "ERROR - <error>." from
    // the error callback. "ERROR - Deletion(s) of uploads ..." lines are written during the run, which then goes on.
    let finished = false;
    failRun.mockReset();
    failRun.mockImplementation((message: string) => {
        if (/^FINISHED WITH PROBLEMS/.test(message) || /^ERROR - (?!Deletions? of uploads )/.test(message)) {
            finished = true;
        }
    });
    vi.spyOn(consoleLogger, "debug").mockImplementation((message: unknown) => {
        if (/^(SUCCESS - Deleted all|END - )/.test(String(message))) finished = true;
    });
    vi.spyOn(consoleLogger, "error").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    // The handler's catch exits the process on a thrown error: here that must fail the test, not end the worker.
    vi.spyOn(process, "exit").mockImplementation(code => {
        throw new Error(`process.exit(${code}) called by the deletion server`);
    });

    await import("../cliAsyncDeletions");
    await vi.waitFor(() => expect(finished).toBe(true), { timeout: 10_000, interval: 20 });
    return { processed, failMessages: failRun.mock.calls.map(([message]) => String(message)) };
}

describe("deletion server run with an exhausted queue entry whose upload no longer exists", { timeout: 30_000 }, () => {
    beforeEach(() => {
        dhis2.uploads = [upload(VALID)];
        dhis2.readError = undefined;
        dhis2.writes = [];
        failRun.mockReset();
    });
    afterEach(() => vi.restoreAllMocks());

    it("baseline: with no stale entry, the valid deletion is processed", async () => {
        queue.entries = [{ uploadId: VALID, attempts: 0, status: "PENDING" }];

        const { processed, failMessages } = await runServerOnce();

        expect(processed).toEqual([VALID]);
        expect(failMessages).toEqual([]);
    });

    it("baseline: a missing upload with attempts left is dropped from the queue, and the valid deletion goes on", async () => {
        queue.entries = [
            { uploadId: STALE, attempts: 1, status: "PENDING" },
            { uploadId: VALID, attempts: 0, status: "PENDING" },
        ];

        const { processed, failMessages } = await runServerOnce();

        expect(processed).toEqual([VALID]);
        expect(failMessages).toEqual([]);
        expect(queue.entries).toEqual([]);
    });

    // CURRENT BEHAVIOUR (B-16 residual 6), pinned so a fix has to change this test on purpose.
    it("BLOCKER: the exhausted missing entry fails every run, and the valid deletion is never processed", async () => {
        queue.entries = [
            { uploadId: STALE, attempts: MAX_ATTEMPTS, status: "PENDING" },
            { uploadId: VALID, attempts: 0, status: "PENDING" },
        ];

        for (const run of [1, 2]) {
            const { processed, failMessages } = await runServerOnce();

            expect({ run, processed }).toEqual({ run, processed: [] });
            expect(failMessages).toEqual(["ERROR - No uploads found for the provided ids."]);
        }
        expect(dhis2.writes).toEqual([]);
        expect(queue.entries).toEqual([
            { uploadId: STALE, attempts: MAX_ATTEMPTS, status: "PENDING" },
            { uploadId: VALID, attempts: 0, status: "PENDING" },
        ]);
    });

    it("an exhausted entry whose upload still exists is closed with the error flag, and the valid deletion goes on", async () => {
        dhis2.uploads = [upload(VALID), upload(STALE)];
        queue.entries = [
            { uploadId: STALE, attempts: MAX_ATTEMPTS, status: "PENDING" },
            { uploadId: VALID, attempts: 0, status: "PENDING" },
        ];

        const { processed, failMessages } = await runServerOnce();

        expect(processed).toEqual([VALID]);
        expect(dhis2.writes.flat().map(u => [u.id, u.errorAsyncDeleting])).toEqual([[STALE, true]]);
        expect(failMessages).toEqual([
            `ERROR - Deletions of uploads ${STALE} used all their attempts and were marked as failed.`,
        ]);
    });

    it("unknown, not stale: when DHIS2 cannot be read, the run fails visibly and the queue is left as it was", async () => {
        dhis2.readError = "HTTP 502";
        queue.entries = [
            { uploadId: STALE, attempts: MAX_ATTEMPTS, status: "PENDING" },
            { uploadId: VALID, attempts: 0, status: "PENDING" },
        ];

        const { processed, failMessages } = await runServerOnce();

        expect(processed).toEqual([]);
        expect(failMessages).toEqual(["ERROR - HTTP 502."]);
        expect(dhis2.writes).toEqual([]);
        expect(queue.entries.map(entry => entry.uploadId)).toEqual([STALE, VALID]);
    });
});
