import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Future, FutureData } from "../../domain/entities/Future";
import { GlassAsyncDeletion, GlassAsyncDeletionStatus } from "../../domain/entities/GlassAsyncDeletions";
import { GlassUploads } from "../../domain/entities/GlassUploads";

/*
 * The deletion server's run (cliAsyncDeletions.ts) with queue entries that have used all their attempts and whose
 * upload the run's read does not find, next to an unrelated valid deletion. Real code: the server's handler, the queue
 * reader (GetRequestedAsyncDeletionsUseCase) and the uploads repository's setMultipleErrorAsyncDeleting/
 * updateMultipleUploads. Faked: DHIS2 itself (the uploads list read, the single read including deleted events and the
 * tracker write), the DataStore queue (in memory) and the per-upload deletion (ProcessAsyncDeletionUseCase.execute,
 * which has its own spec): the test only records which queued uploads reach it. One process, no concurrency: nothing
 * here says anything about two servers running at once, and nothing about what a real DHIS2 returns for an upload the
 * server's user cannot see (assumed here: absent from both reads, like one that never existed).
 */

const REQUEST = { requestedBy: "fra.user", requestedAt: "2026-11-06T10:00:00.000Z", reason: "wrong year" };
const STALE = "staleUpld01"; // queued, upload deleted (DHIS2 still returns it when asked for deleted events)
const STALE2 = "staleUpld02"; // as STALE
const HIDDEN = "hiddnUpld01"; // queued, not returned by either read: never existed, removed for good, or not visible
const EXISTS = "existUpld01"; // queued, upload exists with a deletion request, out of attempts
const VALID = "validUpld01"; // queued, upload exists with a deletion request
const MAX_ATTEMPTS = 3;

const dhis2 = {
    uploads: [] as GlassUploads[],
    deletedUploads: [] as GlassUploads[],
    readError: undefined as string | undefined,
    includeDeletedReadError: undefined as string | undefined,
    includeDeletedReads: [] as string[],
    writes: [] as GlassUploads[][],
    /** Document deletes of already-deleted uploads still to fail (the shared record-and-documents delete). */
    documentFailuresLeft: 0,
    /** Uploads whose documents the shared delete was asked to finish, in order. */
    documentsFinished: [] as string[],
};
const queue = { entries: [] as GlassAsyncDeletion[], removeError: undefined as string | undefined };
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
        getById = (id: string) => Future.success(queue.entries.find(entry => entry.uploadId === id));
        removeAsyncDeletions = (ids: string[]) => {
            if (queue.removeError) return Future.error(queue.removeError);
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

function upload(id: string, deleted = false): GlassUploads {
    return {
        id,
        orgUnit: "FRA",
        module: "amrModule1",
        period: "2024",
        fileName: `${id}.csv`,
        fileType: "RIS",
        status: "COMPLETED",
        deletionRequest: REQUEST,
        deleted,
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
    // events?event=<id>&includeDeleted=true: also a deleted event, with deleted: true; nothing for an id it does not find.
    vi.spyOn(GlassUploadsProgramRepository.prototype, "getByIdIncludingDeleted").mockImplementation(
        (id: string): FutureData<GlassUploads | undefined> => {
            dhis2.includeDeletedReads.push(id);
            return dhis2.includeDeletedReadError
                ? Future.error(dhis2.includeDeletedReadError)
                : Future.success([...dhis2.uploads, ...dhis2.deletedUploads].find(upload => upload.id === id));
        }
    );
    // The tracker write (api.tracker.post), by either private path updateMultipleUploads takes.
    for (const method of ["saveUploads", "saveUploadsWithFileResourceIds"]) {
        vi.spyOn(GlassUploadsProgramRepository.prototype as any, method).mockImplementation((uploads: unknown) => {
            dhis2.writes.push(uploads as GlassUploads[]);
            return Future.success(undefined);
        });
    }
    // The shared record-and-documents delete (own spec): for a deleted upload it only deletes the documents.
    const { DeleteDocumentInfoByUploadIdUseCase, UPLOAD_DELETED_FILES_LEFT } = await import(
        "../../domain/usecases/DeleteDocumentInfoByUploadIdUseCase"
    );
    vi.spyOn(DeleteDocumentInfoByUploadIdUseCase.prototype, "execute").mockImplementation(uploadId => {
        dhis2.documentsFinished.push(uploadId);
        if (dhis2.documentFailuresLeft > 0) {
            dhis2.documentFailuresLeft--;
            return Future.error(`${UPLOAD_DELETED_FILES_LEFT} upload ${uploadId}: HTTP 503`);
        }
        return Future.success({ statusWarning: undefined });
    });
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

const exhausted = (uploadId: string): GlassAsyncDeletion => ({ uploadId, attempts: MAX_ATTEMPTS, status: "PENDING" });
const valid = (): GlassAsyncDeletion => ({ uploadId: VALID, attempts: 0, status: "PENDING" });
const flagWrites = () => dhis2.writes.flat().map(written => [written.id, written.errorAsyncDeleting]);

const alreadyDeletedLine = (ids: string) =>
    `ERROR - Deletions of uploads ${ids} used all their attempts, and DHIS2 shows these uploads as already deleted: queue entries removed, nothing else changed. Their documents may still be stored: finish each with delete_file_by_uploadId.ts.`;
const keptLine = (ids: string) =>
    `ERROR - Deletions of uploads ${ids} used all their attempts, but these uploads cannot be found (they may not exist, or this server's user may not see them): queue entries kept, nothing deleted or marked; check them by hand.`;
const flaggedLine = (ids: string) =>
    `ERROR - Deletions of uploads ${ids} used all their attempts and were marked as failed.`;

describe("deletion server run with exhausted queue entries whose upload is not found", { timeout: 30_000 }, () => {
    beforeEach(() => {
        dhis2.uploads = [upload(VALID)];
        dhis2.deletedUploads = [];
        dhis2.readError = undefined;
        dhis2.includeDeletedReadError = undefined;
        dhis2.includeDeletedReads = [];
        dhis2.writes = [];
        dhis2.documentFailuresLeft = 0;
        dhis2.documentsFinished = [];
        queue.removeError = undefined;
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

    // Was the BLOCKER (B-16 residual 6): every run ended "ERROR - No uploads found for the provided ids." before any
    // other deletion, and the entry stayed in the queue until removed by hand.
    it("an exhausted entry whose upload is already deleted no longer blocks the valid deletion, run after run", async () => {
        dhis2.deletedUploads = [upload(STALE, true)];
        queue.entries = [exhausted(STALE), valid()];

        const first = await runServerOnce();

        expect(first.processed).toEqual([VALID]);
        expect(first.failMessages).toEqual([alreadyDeletedLine(STALE)]);
        expect(queue.entries).toEqual([]);
        expect(dhis2.writes).toEqual([]);

        queue.entries = [valid()];
        const second = await runServerOnce();

        expect(second.processed).toEqual([VALID]);
        expect(second.failMessages).toEqual([]);
    });

    it("when every entry is exhausted and already deleted, all leave the queue and nothing is written to DHIS2", async () => {
        dhis2.uploads = [];
        dhis2.deletedUploads = [upload(STALE, true), upload(STALE2, true)];
        queue.entries = [exhausted(STALE), exhausted(STALE2)];

        const { processed, failMessages } = await runServerOnce();

        expect(processed).toEqual([]);
        expect(failMessages).toEqual([alreadyDeletedLine(`${STALE}, ${STALE2}`)]);
        expect(queue.entries).toEqual([]);
        expect(dhis2.writes).toEqual([]);
    });

    it("when every entry is exhausted and not found by either read, all stay in the queue and nothing is written", async () => {
        dhis2.uploads = [];
        queue.entries = [exhausted(HIDDEN), exhausted(STALE)];

        const { processed, failMessages } = await runServerOnce();

        expect(processed).toEqual([]);
        expect(failMessages).toEqual([keptLine(`${HIDDEN}, ${STALE}`)]);
        expect(queue.entries).toEqual([exhausted(HIDDEN), exhausted(STALE)]);
        expect(dhis2.writes).toEqual([]);
    });

    it("mixed: deleted entry removed, unfound entry kept, existing entry flagged, valid deletion processed", async () => {
        dhis2.uploads = [upload(VALID), upload(EXISTS)];
        dhis2.deletedUploads = [upload(STALE, true)];
        queue.entries = [exhausted(STALE), exhausted(HIDDEN), exhausted(EXISTS), valid()];

        const { processed, failMessages } = await runServerOnce();

        expect(processed).toEqual([VALID]);
        expect(flagWrites()).toEqual([[EXISTS, true]]);
        expect(failMessages).toEqual([keptLine(HIDDEN), flaggedLine(EXISTS), alreadyDeletedLine(STALE)]);
        expect(queue.entries).toEqual([exhausted(HIDDEN)]);
        // Only the uploads the run's read did not find are read again.
        expect(dhis2.includeDeletedReads).toEqual([STALE, HIDDEN]);
    });

    it("an upload not found by either read (e.g. hidden from the server's user) keeps its request over repeated runs, and the valid deletion goes on", async () => {
        queue.entries = [exhausted(HIDDEN), valid()];

        for (const run of [1, 2]) {
            if (run === 2) queue.entries.push(valid());
            const { processed, failMessages } = await runServerOnce();

            expect({ run, processed }).toEqual({ run, processed: [VALID] });
            expect({ run, failMessages }).toEqual({ run, failMessages: [keptLine(HIDDEN)] });
            expect({ run, queue: queue.entries }).toEqual({ run, queue: [exhausted(HIDDEN)] });
        }
        expect(dhis2.writes).toEqual([]);
    });

    it("an upload the second read returns as not deleted is not counted as gone: the entry is kept", async () => {
        dhis2.deletedUploads = [upload(STALE, false)];
        queue.entries = [exhausted(STALE), valid()];

        const { processed, failMessages } = await runServerOnce();

        expect(processed).toEqual([VALID]);
        expect(failMessages).toEqual([keptLine(STALE)]);
        expect(queue.entries).toEqual([exhausted(STALE)]);
        expect(dhis2.writes).toEqual([]);
    });

    it("unknown, not gone: when the read including deleted events fails, the run fails visibly before any write", async () => {
        dhis2.uploads = [upload(VALID), upload(EXISTS)];
        dhis2.deletedUploads = [upload(STALE, true)];
        dhis2.includeDeletedReadError = "HTTP 503";
        queue.entries = [exhausted(STALE), exhausted(EXISTS), valid()];

        const { processed, failMessages } = await runServerOnce();

        expect(processed).toEqual([]);
        expect(failMessages).toEqual(["ERROR - HTTP 503."]);
        expect(dhis2.writes).toEqual([]);
        expect(queue.entries).toEqual([exhausted(STALE), exhausted(EXISTS), valid()]);
    });

    it("a failed queue write is not reported as a clean-up: the run fails visibly and the entry stays", async () => {
        dhis2.deletedUploads = [upload(STALE, true)];
        queue.removeError = "DataStore write failed";
        queue.entries = [exhausted(STALE), valid()];

        const { processed, failMessages } = await runServerOnce();

        expect(processed).toEqual([]);
        expect(failMessages).toEqual(["ERROR - DataStore write failed."]);
        expect(queue.entries).toEqual([exhausted(STALE), valid()]);
    });

    it("an exhausted entry whose upload still exists is closed with the error flag, and the valid deletion goes on", async () => {
        dhis2.uploads = [upload(VALID), upload(EXISTS)];
        queue.entries = [exhausted(EXISTS), valid()];

        const { processed, failMessages } = await runServerOnce();

        expect(processed).toEqual([VALID]);
        expect(flagWrites()).toEqual([[EXISTS, true]]);
        expect(failMessages).toEqual([flaggedLine(EXISTS)]);
        expect(queue.entries).toEqual([]);
        expect(dhis2.includeDeletedReads).toEqual([]);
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

/*
 * R-A / F6 of the 14 Dec retry review: a run deleted the upload record, then failed on a document. The next run's queue
 * read (live uploads only) no longer returns the upload, and the entry used to be dropped as "no longer exists", leaving
 * the country's file and id lists stored for good. Now the documents are finished first, and the entry stays until they
 * are gone or its attempts run out.
 */
describe(
    "deletion server run with an upload deleted by a run that failed on its documents",
    { timeout: 30_000 },
    () => {
        const pending = (uploadId: string, attempts = 0): GlassAsyncDeletion => ({
            uploadId,
            attempts,
            status: "PENDING",
        });

        beforeEach(() => {
            dhis2.uploads = [upload(VALID)];
            dhis2.deletedUploads = [upload(STALE, true)];
            dhis2.readError = undefined;
            dhis2.includeDeletedReadError = undefined;
            dhis2.includeDeletedReads = [];
            dhis2.writes = [];
            dhis2.documentFailuresLeft = 0;
            dhis2.documentsFinished = [];
            queue.removeError = undefined;
        });
        afterEach(() => vi.restoreAllMocks());

        it("finishes its documents, removes the entry, and the valid deletion goes on", async () => {
            queue.entries = [pending(STALE), valid()];

            const { processed, failMessages } = await runServerOnce();

            expect(dhis2.documentsFinished).toEqual([STALE]);
            expect(processed).toEqual([VALID]);
            expect(failMessages).toEqual([]);
            expect(queue.entries).toEqual([]);
            expect(dhis2.writes).toEqual([]); // nothing is written to the deleted record
        });

        it("documents failing again: the entry stays with one attempt counted, and the next run finishes them", async () => {
            queue.entries = [pending(STALE), valid()];
            dhis2.documentFailuresLeft = 1;

            const first = await runServerOnce();

            expect(first.processed).toEqual([VALID]);
            expect(first.failMessages).toEqual([expect.stringMatching(/^FINISHED WITH PROBLEMS - 1 of 2 deletions/)]);
            expect(queue.entries).toEqual([pending(STALE, 1)]);

            const second = await runServerOnce();

            expect(second.failMessages).toEqual([]);
            expect(queue.entries).toEqual([]);
            expect(dhis2.documentsFinished).toEqual([STALE, STALE]);
        });

        it("documents failing on every attempt: the entry ends in the exhausted sweep with an ERROR line naming the documents", async () => {
            queue.entries = [pending(STALE)];
            dhis2.documentFailuresLeft = 99;

            for (const attempts of [1, 2, 3]) {
                await runServerOnce();
                expect({ attempts, queue: queue.entries }).toEqual({ attempts, queue: [pending(STALE, attempts)] });
            }
            const last = await runServerOnce();

            expect(last.failMessages).toEqual([alreadyDeletedLine(STALE)]);
            expect(alreadyDeletedLine(STALE)).toContain("Their documents may still be stored");
            expect(queue.entries).toEqual([]);
            expect(dhis2.documentsFinished).toEqual([STALE, STALE, STALE]);
        });

        it("an interrupted run (entry left DELETING) is reset by the stale rule and then finished", async () => {
            queue.entries = [
                { uploadId: STALE, attempts: 0, status: "DELETING", lastSeenAt: "2000-01-01T00:00:00.000Z" },
            ];

            await runServerOnce();

            expect(dhis2.documentsFinished).toEqual([STALE]);
            expect(queue.entries).toEqual([]);
        });

        it("a deleted upload with no recorded request is dropped and nothing is deleted", async () => {
            dhis2.deletedUploads = [{ ...upload(STALE, true), deletionRequest: undefined }];
            queue.entries = [pending(STALE), valid()];

            const { processed } = await runServerOnce();

            expect(dhis2.documentsFinished).toEqual([]);
            expect(processed).toEqual([VALID]);
            expect(queue.entries).toEqual([]);
        });

        it("an id DHIS2 does not hold at all is dropped and nothing is deleted", async () => {
            queue.entries = [pending(HIDDEN), valid()];

            const { processed } = await runServerOnce();

            expect(dhis2.documentsFinished).toEqual([]);
            expect(processed).toEqual([VALID]);
            expect(queue.entries).toEqual([]);
        });

        it("a failed read including deleted events keeps the entry untouched, and the valid deletion goes on", async () => {
            dhis2.includeDeletedReadError = "HTTP 503";
            queue.entries = [pending(STALE), valid()];

            const { processed, failMessages } = await runServerOnce();

            expect(processed).toEqual([VALID]);
            expect(dhis2.documentsFinished).toEqual([]);
            expect(queue.entries).toEqual([pending(STALE)]);
            expect(failMessages).toEqual([expect.stringMatching(/^FINISHED WITH PROBLEMS/)]);
        });

        it("the same upload queued twice (a repeated request) is finished once", async () => {
            queue.entries = [pending(STALE), pending(STALE)];

            await runServerOnce();

            expect(dhis2.documentsFinished).toEqual([STALE]);
            expect(queue.entries).toEqual([]);
        });
    }
);
