import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Future } from "../../domain/entities/Future";
import { GlassAsyncUpload, GlassAsyncUploadStatus } from "../../domain/entities/GlassAsyncUploads";
import { GlassUploads, GlassUploadsStatus } from "../../domain/entities/GlassUploads";
import { StoredAsyncUploadProgress } from "../../domain/entities/AsyncUploadProgress";
import { DataSubmissionStatusTypes } from "../../domain/entities/GlassDataSubmission";

/*
 * The upload server's run (cliAsyncUploads.ts) with queue entries naming uploads in different states. The queue
 * (glass/async-uploads) can be written by any logged-in account, so an entry says nothing about its upload: the server
 * must read the upload record and act only if the record is waiting to be imported (status UPLOADED, not marked as
 * failed). Real code: the server's handler and every use case it runs. Faked: the repositories (DHIS2 and the DataStore
 * in memory), recording which record writes, document downloads and queue changes happen. One process, no concurrency.
 */

const MAX_ATTEMPTS = 3;
const MODULE = "amrIndiv01";
const WAITING = "waitUpld001"; // UPLOADED, nothing imported: a normal queued upload
const FINISHED = "doneUpld001"; // COMPLETED, its patients are in DHIS2, with its id list
const IMPORTED = "importUpld01"; // IMPORTED
const FAILED = "failedUpld01"; // UPLOADED but already marked as failed by the server
const DELETED = "deletUpld001"; // DELETED
const SAMPLE = "sampleUpld01"; // a SAMPLE file (secondary) waiting to be imported: UPLOADED, nothing imported yet

const dhis2 = {
    records: new Map<string, GlassUploads>(),
    /** Record writes: ["status", id, status] and ["flag", id]. */
    writes: [] as string[][],
    downloads: [] as string[],
    /** Documents are not available unless a test lets the downloads work (the SAMPLE imports). */
    downloadsWork: false,
    /** The dry-run flag of each SAMPLE import the server started, and whether its real import fails (DHIS2 500). */
    sampleImports: [] as boolean[],
    failRealSampleImport: false,
};
const queue = { entries: [] as GlassAsyncUpload[] };
const store = { progresses: [] as StoredAsyncUploadProgress[] };
/** The status of the uploads' data submission (module, FRA, 2024), or a read that fails. */
const submissions = { status: "COMPLETE" as DataSubmissionStatusTypes, readFails: false, reads: 0 };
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
    getUploadDocumentsInstance: () => ({ url: "http://dhis2.test" }),
    warmUpSession: () => Promise.resolve(),
}));
vi.mock("../../utils/d2-api", () => ({ getD2APiFromInstance: () => ({}) }));
vi.mock("../../utils/getUploadsFormDataBuilder", () => ({ getUploadsFormDataBuilder: () => ({}) }));
vi.mock("../../data/data-store/DataStoreClient", () => ({ DataStoreClient: class {} }));
vi.mock("../../data/repositories/GeneralInfoDefaultRepository", () => ({
    GeneralInfoDefaultRepository: class {
        get = () => Future.success({ maxAttemptsForAsyncUploads: MAX_ATTEMPTS });
    },
}));
vi.mock("../../data/repositories/GlassModuleDefaultRepository", () => ({
    GlassModuleDefaultRepository: class {
        getAll = () => Future.success([{ id: MODULE, name: "AMR - Individual", customDataColumns: [] }]);
    },
}));
vi.mock("../../data/repositories/CountryDefaultRepository", () => ({
    CountryDefaultRepository: class {
        getAll = () => Future.success([]);
    },
}));
vi.mock("../../data/repositories/GlassDocumentsDefaultRepository", () => ({
    GlassDocumentsDefaultRepository: class {
        download = (id: string) => {
            dhis2.downloads.push(id);
            return dhis2.downloadsWork ? Future.success(new Blob(["data"])) : Future.error("document not available");
        };
    },
}));
vi.mock("../../domain/usecases/data-entry/AsyncImportSecondaryFileUseCase", () => ({
    AsyncImportSecondaryFileUseCase: class {
        execute = ({ dryRun }: { dryRun: boolean }) => {
            dhis2.sampleImports.push(dryRun);
            return !dryRun && dhis2.failRealSampleImport
                ? Future.error("DHIS2 500")
                : Future.success([
                      {
                          status: "SUCCESS",
                          importCount: { ignored: 0, imported: 0, deleted: 0, updated: 0, total: 0 },
                          nonBlockingErrors: [],
                          blockingErrors: [],
                      },
                  ]);
        };
    },
}));
vi.mock("../../data/repositories/data-entry/RISIndividualFungalDataCSVDefaultRepository", () => ({
    RISIndividualFungalDataCSVDefaultRepository: class {},
}));
vi.mock("../../data/repositories/data-entry/SampleDataCSVDeafultRepository", () => ({
    SampleDataCSVDeafultRepository: class {},
}));
vi.mock("../../data/repositories/TrackerDefaultRepository", () => ({ TrackerDefaultRepository: class {} }));
vi.mock("../../data/repositories/MetadataDefaultRepository", () => ({ MetadataDefaultRepository: class {} }));
vi.mock("../../data/repositories/data-entry/DataValuesDefaultRepository", () => ({
    DataValuesDefaultRepository: class {},
}));
vi.mock("../../data/repositories/AsyncUploadProgressDataStoreRepository", () => ({
    AsyncUploadProgressDataStoreRepository: class {
        getAll = () => Future.success(store.progresses.map(progress => ({ ...progress })));
        get = (uploadId: string) =>
            Future.success(store.progresses.find(progress => progress.uploadId === uploadId) as never);
    },
}));
vi.mock("../../data/repositories/GlassUploadsProgramRepository", () => ({
    GlassUploadsProgramRepository: class {
        getById = (id: string) => {
            const record = dhis2.records.get(id);
            return record ? Future.success({ ...record }) : Future.error(`Upload ${id} not found`);
        };
        setStatus = (id: string, status: GlassUploadsStatus) => {
            dhis2.writes.push(["status", id, status]);
            const stored = dhis2.records.get(id);
            if (stored) dhis2.records.set(id, { ...stored, status });
            return Future.success(undefined);
        };
        setMultipleErrorAsyncUploading = (ids: string[]) => {
            ids.forEach(id => dhis2.writes.push(["flag", id]));
            return Future.success(undefined);
        };
    },
}));
vi.mock("../../data/repositories/GlassAsyncUploadsDefaultRepository", () => ({
    GlassAsyncUploadsDefaultRepository: class {
        getAsyncUploads = () => Future.success(queue.entries.map(entry => ({ ...entry })));
        getById = (id: string) => Future.success(queue.entries.find(entry => entry.uploadId === id));
        setStatus = (id: string, status: GlassAsyncUploadStatus) => {
            queue.entries = queue.entries.map(entry => (entry.uploadId === id ? { ...entry, status } : entry));
            return Future.success(undefined);
        };
        removeAsyncUploadById = (id: string) => {
            queue.entries = queue.entries.filter(entry => entry.uploadId !== id);
            return Future.success(undefined);
        };
        removeAsyncUploads = (ids: string[]) => {
            queue.entries = queue.entries.filter(entry => !ids.includes(entry.uploadId));
            return Future.success(undefined);
        };
        incrementAsyncUploadAttemptsAndResetStatus = (id: string) => {
            queue.entries = queue.entries.map(entry =>
                entry.uploadId === id ? { ...entry, attempts: entry.attempts + 1, status: "PENDING" } : entry
            );
            return Future.success(undefined);
        };
    },
}));

vi.mock("../../data/repositories/GlassDataSubmissionSelectedRepository", () => ({
    getGlassDataSubmissionRepository: () => ({
        getSpecificDataSubmission: (module: string, orgUnit: string, period: string) => {
            submissions.reads++;
            if (submissions.readFails) return Future.error("Blocked: needs GLASS support");
            return Future.success([
                { id: "submission1", module, orgUnit, period, status: submissions.status, statusHistory: [] },
            ]);
        },
    }),
}));

function record(id: string, status: GlassUploadsStatus, fields: Partial<GlassUploads> = {}): GlassUploads {
    return {
        id,
        orgUnit: "FRA",
        module: MODULE,
        period: "2024",
        fileId: `file-${id}`,
        fileName: `${id}.csv`,
        fileType: "RIS Individual",
        status,
        ...fields,
    } as GlassUploads;
}

const entry = (uploadId: string, attempts = 0, type: GlassAsyncUpload["type"] = "primary"): GlassAsyncUpload => ({
    uploadId,
    attempts,
    status: "PENDING",
    type,
});

async function runServerOnce() {
    vi.resetModules();
    const consoleLogger = (await import("../../utils/consoleLogger")).default;

    // The run is over at its final callback: the import loop's success line, "nothing marked", or a run-level error.
    let finished = false;
    failRun.mockReset();
    failRun.mockImplementation((message: string) => {
        if (/^ERROR - (An error occured while importing|Error while)/.test(message)) finished = true;
    });
    vi.spyOn(consoleLogger, "debug").mockImplementation((message: unknown) => {
        if (/^(SUCCESS - Imported all datasets|There is nothing marked for async upload)/.test(String(message))) {
            finished = true;
        }
    });
    vi.spyOn(consoleLogger, "error").mockImplementation(() => {});
    const info = vi.spyOn(consoleLogger, "info").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "debug").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation(code => {
        throw new Error(`process.exit(${code}) called by the upload server`);
    });

    await import("../cliAsyncUploads");
    await vi.waitFor(() => expect(finished).toBe(true), { timeout: 15_000, interval: 20 });
    return {
        failMessages: failRun.mock.calls.map(([message]) => String(message)),
        timings: info.mock.calls
            .map(([message]) => String(message))
            .filter(message => message.startsWith("[JOB-TIMING] "))
            .map(message => JSON.parse(message.slice("[JOB-TIMING] ".length)) as { uploadId: string; result: string }),
    };
}

const queued = () => queue.entries.map(({ uploadId }) => uploadId);

describe("upload server run with queue entries that name uploads in different states", { timeout: 30_000 }, () => {
    beforeEach(() => {
        dhis2.records = new Map(
            [
                record(WAITING, "UPLOADED"),
                record(FINISHED, "COMPLETED", { eventListFileId: "list-done" }),
                record(IMPORTED, "IMPORTED", { eventListFileId: "list-imp" }),
                record(FAILED, "UPLOADED", { errorAsyncUploading: true }),
                record(DELETED, "DELETED"),
                record(SAMPLE, "UPLOADED", { fileType: "SAMPLE File" }),
            ].map(upload => [upload.id, upload])
        );
        dhis2.writes = [];
        dhis2.downloads = [];
        dhis2.downloadsWork = false;
        dhis2.sampleImports = [];
        dhis2.failRealSampleImport = false;
        queue.entries = [];
        store.progresses = [];
        submissions.status = "COMPLETE";
        submissions.readFails = false;
        submissions.reads = 0;
        failRun.mockReset();
    });
    afterEach(() => vi.restoreAllMocks());

    it("baseline: an upload waiting to be imported is picked up (its file is downloaded)", async () => {
        queue.entries = [entry(WAITING)];

        await runServerOnce();

        expect(dhis2.downloads).toEqual([`file-${WAITING}`]);
    });

    it.each([
        ["a finished upload (COMPLETED)", FINISHED],
        ["an IMPORTED upload", IMPORTED],
        ["a deleted upload", DELETED],
        ["an upload already marked as failed", FAILED],
    ])("never imports %s again, removes the entry and writes nothing to the record", async (_name, uploadId) => {
        queue.entries = [entry(uploadId)];

        const { failMessages } = await runServerOnce();

        expect(dhis2.downloads).toEqual([]);
        expect(dhis2.writes).toEqual([]);
        expect(queued()).toEqual([]);
        expect(failMessages.join("\n")).toContain(uploadId);
    });

    it("writes no timing line for a refused entry: nothing was imported", async () => {
        queue.entries = [entry(FINISHED), entry(IMPORTED, 0, "primary"), entry(WAITING)];

        const { timings } = await runServerOnce();

        expect(timings.filter(({ uploadId }) => uploadId === FINISHED || uploadId === IMPORTED)).toEqual([]);
        expect(timings.map(({ uploadId }) => uploadId)).toEqual([WAITING]);
    });

    it("leaves a waiting upload queued behind a refused entry and imports it", async () => {
        queue.entries = [entry(FINISHED), entry(WAITING)];

        await runServerOnce();

        expect(dhis2.downloads).toEqual([`file-${WAITING}`]);
        expect(dhis2.writes).toEqual([]);
        expect(queued()).not.toContain(FINISHED);
    });

    it("never resets a finished upload to UPLOADED, or marks it as failed, when its entry has used all its attempts", async () => {
        queue.entries = [entry(FINISHED, 99), entry(IMPORTED, 99)];

        await runServerOnce();

        expect(dhis2.writes).toEqual([]);
        expect(queued()).toEqual([]);
        expect(dhis2.downloads).toEqual([]);
    });

    it("still marks a waiting upload as failed when its entry has used all its attempts (control)", async () => {
        queue.entries = [entry(WAITING, MAX_ATTEMPTS)];

        await runServerOnce();

        expect(dhis2.writes).toEqual([
            ["status", WAITING, "UPLOADED"],
            ["flag", WAITING],
        ]);
        expect(queued()).toEqual([]);
    });

    it("marks only the waiting upload when exhausted entries name a finished and a waiting upload", async () => {
        queue.entries = [entry(FINISHED, 99), entry(WAITING, 99)];

        await runServerOnce();

        expect(dhis2.writes).toEqual([
            ["status", WAITING, "UPLOADED"],
            ["flag", WAITING],
        ]);
        expect(queued()).toEqual([]);
    });

    it("never touches the record of a finished upload that a drop would reset (progress COMPLETED, attempts over the limit)", async () => {
        store.progresses = [{ uploadId: FINISHED, state: "COMPLETED" } as unknown as StoredAsyncUploadProgress];
        queue.entries = [entry(FINISHED, MAX_ATTEMPTS * 3)];

        await runServerOnce();

        expect(dhis2.writes).toEqual([]);
        expect(queued()).toEqual([]);
    });

    describe("a file queued before its data submission was locked", () => {
        it.each<DataSubmissionStatusTypes>(["PENDING_APPROVAL", "APPROVED", "PENDING_UPDATE_APPROVAL"])(
            "is never imported once the submission is %s: marked as failed, entry removed, run reported",
            async status => {
                submissions.status = status;
                queue.entries = [entry(WAITING)];

                const { failMessages, timings } = await runServerOnce();

                expect(dhis2.downloads).toEqual([]);
                expect(dhis2.writes).toEqual([
                    ["status", WAITING, "UPLOADED"],
                    ["flag", WAITING],
                ]);
                expect(queued()).toEqual([]);
                expect(timings).toEqual([]);
                expect(failMessages.join("\n")).toContain(`Upload ${WAITING} was NOT imported`);
            }
        );

        it("is never imported when the submission cannot be read: the entry stays and an attempt is counted", async () => {
            submissions.readFails = true;
            queue.entries = [entry(WAITING)];

            await runServerOnce();

            expect(dhis2.downloads).toEqual([]);
            expect(dhis2.writes).toEqual([]);
            expect(queue.entries).toEqual([{ ...entry(WAITING), attempts: 1 }]);
        });

        it("a key that stays blocked cannot retry forever: attempt by attempt, then marked as failed and removed", async () => {
            submissions.readFails = true;
            queue.entries = [entry(WAITING)];

            for (let run = 1; run < MAX_ATTEMPTS; run++) {
                await runServerOnce();
                expect(queue.entries).toEqual([{ ...entry(WAITING), attempts: run }]);
                expect(dhis2.writes).toEqual([]);
            }
            await runServerOnce();

            expect(queued()).toEqual([]);
            expect(dhis2.writes).toEqual([
                ["status", WAITING, "UPLOADED"],
                ["flag", WAITING],
            ]);
            expect(dhis2.downloads).toEqual([]);
        });

        it("a read that fails once, then works, imports on the next run (an outage is not a block)", async () => {
            submissions.readFails = true;
            queue.entries = [entry(WAITING)];
            await runServerOnce();
            expect(queue.entries).toEqual([{ ...entry(WAITING), attempts: 1 }]);

            submissions.readFails = false;
            await runServerOnce();

            expect(dhis2.downloads).toEqual([`file-${WAITING}`]);
        });

        it("refuses a SAMPLE file that had not started importing", async () => {
            submissions.status = "APPROVED";
            queue.entries = [entry(SAMPLE, 0, "secondary")];

            await runServerOnce();

            expect(dhis2.sampleImports).toEqual([]);
            expect(dhis2.writes).toEqual([
                ["status", SAMPLE, "UPLOADED"],
                ["flag", SAMPLE],
            ]);
            expect(queued()).toEqual([]);
        });

        it("finishes a SAMPLE import that had already started, and reports it", async () => {
            submissions.status = "APPROVED";
            dhis2.downloadsWork = true;
            dhis2.records.set(SAMPLE, record(SAMPLE, "IMPORTED", { fileType: "SAMPLE File" }));
            queue.entries = [entry(SAMPLE, 1, "secondary")];

            const { failMessages } = await runServerOnce();

            expect(dhis2.sampleImports).toEqual([true, false]);
            expect(failMessages.join("\n")).toContain(`the import of upload ${SAMPLE} had already started`);
        });

        it("still imports while the submission is editable (control), after one read of it", async () => {
            queue.entries = [entry(WAITING)];

            await runServerOnce();

            expect(dhis2.downloads).toEqual([`file-${WAITING}`]);
            expect(submissions.reads).toBe(1);
        });
    });
});

describe("a SAMPLE import that stopped after its record was set to IMPORTED (the real order: IMPORTED first)", () => {
    beforeEach(() => {
        dhis2.records = new Map(
            [record(SAMPLE, "UPLOADED", { fileType: "SAMPLE File" }), record(IMPORTED, "IMPORTED")].map(upload => [
                upload.id,
                upload,
            ])
        );
        dhis2.writes = [];
        dhis2.downloads = [];
        dhis2.downloadsWork = true;
        dhis2.sampleImports = [];
        dhis2.failRealSampleImport = false;
        queue.entries = [];
        store.progresses = [];
        submissions.status = "COMPLETE";
        submissions.readFails = false;
        submissions.reads = 0;
        failRun.mockReset();
    });
    afterEach(() => vi.restoreAllMocks());

    it("tries the import again on the next run and finishes it", async () => {
        queue.entries = [entry(SAMPLE, 0, "secondary")];
        dhis2.failRealSampleImport = true;

        await runServerOnce();

        // First run: the dry run passed, the record went to IMPORTED, the real import failed: the entry stays queued.
        expect(dhis2.sampleImports).toEqual([true, false]);
        expect(dhis2.writes).toEqual([["status", SAMPLE, "IMPORTED"]]);
        expect(queue.entries).toMatchObject([{ uploadId: SAMPLE, attempts: 1 }]);

        dhis2.failRealSampleImport = false;
        const { failMessages } = await runServerOnce();

        expect(dhis2.sampleImports).toEqual([true, false, true, false]);
        expect(dhis2.writes).toEqual([
            ["status", SAMPLE, "IMPORTED"],
            ["status", SAMPLE, "IMPORTED"],
            ["status", SAMPLE, "VALIDATED"],
        ]);
        expect(queued()).toEqual([]);
        expect(failMessages.join("\n")).not.toContain("refused");
    });

    it("at its last attempt marks the upload as failed and keeps IMPORTED: it may hold values", async () => {
        queue.entries = [entry(SAMPLE, MAX_ATTEMPTS - 1, "secondary")];
        dhis2.failRealSampleImport = true;

        await runServerOnce();

        expect(dhis2.writes).toEqual([
            ["status", SAMPLE, "IMPORTED"],
            ["flag", SAMPLE],
        ]);
        expect(dhis2.records.get(SAMPLE)?.status).toBe("IMPORTED");
        expect(queued()).toEqual([]);
    });

    it("marks an IMPORTED SAMPLE record as failed, and keeps IMPORTED, when its entry has used all its attempts", async () => {
        dhis2.records.set(SAMPLE, record(SAMPLE, "IMPORTED", { fileType: "SAMPLE File" }));
        queue.entries = [entry(SAMPLE, MAX_ATTEMPTS, "secondary")];

        await runServerOnce();

        expect(dhis2.writes).toEqual([["flag", SAMPLE]]);
        expect(queued()).toEqual([]);
    });

    it("still refuses an entry of a primary upload whose record is IMPORTED", async () => {
        queue.entries = [entry(IMPORTED, 0, "primary")];

        await runServerOnce();

        expect(dhis2.downloads).toEqual([]);
        expect(dhis2.sampleImports).toEqual([]);
        expect(dhis2.writes).toEqual([]);
        expect(queued()).toEqual([]);
    });

    it("still refuses a secondary entry whose record is already marked as failed", async () => {
        dhis2.records.set(SAMPLE, record(SAMPLE, "IMPORTED", { fileType: "SAMPLE File", errorAsyncUploading: true }));
        queue.entries = [entry(SAMPLE, 0, "secondary")];

        await runServerOnce();

        expect(dhis2.downloads).toEqual([]);
        expect(dhis2.writes).toEqual([]);
        expect(queued()).toEqual([]);
    });

    // The entry's type is written by any logged-in account: only the stored record says what its file is.
    it.each([
        ["an IMPORTED primary-file record", IMPORTED],
        ["an UPLOADED primary-file record", WAITING],
    ])("refuses a secondary entry that names %s: no download, no write, no timing line", async (_name, uploadId) => {
        dhis2.records.set(WAITING, record(WAITING, "UPLOADED"));
        queue.entries = [entry(uploadId, 0, "secondary")];

        const { failMessages, timings } = await runServerOnce();

        expect(dhis2.downloads).toEqual([]);
        expect(dhis2.sampleImports).toEqual([]);
        expect(dhis2.writes).toEqual([]);
        expect(queued()).toEqual([]);
        expect(timings).toEqual([]);
        expect(failMessages.join("\n")).toContain("file type");
    });

    it("refuses a secondary entry at its last attempt without touching a primary-file record", async () => {
        queue.entries = [entry(IMPORTED, MAX_ATTEMPTS, "secondary")];

        await runServerOnce();

        expect(dhis2.downloads).toEqual([]);
        expect(dhis2.writes).toEqual([]);
        expect(queued()).toEqual([]);
    });

    it("refuses a secondary entry whose record holds another module's secondary file type", async () => {
        dhis2.records.set(SAMPLE, record(SAMPLE, "IMPORTED", { fileType: "Substance Level Data" }));
        queue.entries = [entry(SAMPLE, 0, "secondary")];

        const { timings } = await runServerOnce();

        expect(dhis2.downloads).toEqual([]);
        expect(dhis2.sampleImports).toEqual([]);
        expect(dhis2.writes).toEqual([]);
        expect(timings).toEqual([]);
    });

    it("still runs a legitimate secondary retry (record holds the module's SAMPLE file type) and writes its timing line", async () => {
        dhis2.records.set(SAMPLE, record(SAMPLE, "IMPORTED", { fileType: "SAMPLE File" }));
        queue.entries = [entry(SAMPLE, 1, "secondary")];

        const { failMessages, timings } = await runServerOnce();

        expect(dhis2.sampleImports).toEqual([true, false]);
        expect(dhis2.writes).toEqual([
            ["status", SAMPLE, "IMPORTED"],
            ["status", SAMPLE, "VALIDATED"],
        ]);
        expect(timings.map(({ uploadId, result }) => [uploadId, result])).toEqual([[SAMPLE, "SUCCESS"]]);
        expect(failMessages.join("\n")).not.toContain("refused");
    });
});
