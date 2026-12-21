import { afterEach, beforeEach, describe, expect, it, MockInstance, vi } from "vitest";
import { GlassUploads } from "../../domain/entities/GlassUploads";

/*
 * Wiring of the unresolved-list guard (utils/operatorUploadDeleteGuard.ts) in the three operator scripts that delete
 * an upload record: each script is run end to end (its handler, with its real guard call) and the test records what
 * reaches the deletion use case. Reverting a script's guard call makes the "refuses" tests fail.
 *
 * Real code: the scripts and the guard. Faked: DHIS2 (the uploads, submission and org unit reads, in memory), the
 * deletion use case itself (DeleteDocumentInfoByUploadIdUseCase, which has its own spec: here it only records the
 * upload ids it is asked to delete), and the command-line parser (the handler gets the arguments the test sets).
 * Nothing here says anything about what a real DHIS2 returns for a read.
 */

const world = vi.hoisted(() => ({
    args: {} as Record<string, unknown>,
    uploads: {} as Record<string, unknown>,
    submissionUploads: [] as unknown[],
    readFails: false,
    /** Every step that matters, in the order it happened: "read", "record" (deletion request written) or "delete". */
    steps: [] as string[],
    deleted: [] as string[],
}));

vi.mock("dotenv", () => ({ default: { config: () => ({}) } }));
vi.mock("cmd-ts", async importOriginal => ({
    ...(await importOriginal<typeof import("cmd-ts")>()),
    command: (config: unknown) => config,
    run: (cmd: { handler: (args: object) => Promise<void> }) => {
        done = cmd.handler(world.args);
    },
}));
vi.mock("../common", () => ({
    deletionReasonOption: {},
    describeAuth: () => "test",
    getEnvVars: () => ({ url: "http://dhis2.test", auth: undefined }),
    getInstance: () => ({ url: "http://dhis2.test" }),
    getTokenOwner: async () => ({ id: "tokenOwner1", name: "Operator" }),
    recordDeletionRequest: async () => {
        world.steps.push("record");
    },
    warmUpSession: async () => undefined,
}));
vi.mock("../../utils/d2-api", () => ({ getD2APiFromInstance: () => ({}) }));
vi.mock("../../utils/getUploadsFormDataBuilder", () => ({ getUploadsFormDataBuilder: () => ({}) }));
vi.mock("../../data/data-store/DataStoreClient", () => ({ DataStoreClient: class {} }));
vi.mock("../../data/repositories/GlassDocumentsDefaultRepository", () => ({
    GlassDocumentsDefaultRepository: class {},
}));
vi.mock("../../data/repositories/GlassModuleDefaultRepository", () => ({ GlassModuleDefaultRepository: class {} }));
vi.mock("../../data/repositories/InstanceDefaultRepository", () => ({ InstanceDefaultRepository: class {} }));
vi.mock("../../data/repositories/MetadataDefaultRepository", () => ({
    MetadataDefaultRepository: class {
        getOrgUnitsByCode = () => ({ toPromise: async () => [{ id: "ou000000001", code: "ARM" }] });
    },
}));
vi.mock("../../data/repositories/GlassDataSubmissionSelectedRepository", () => ({
    getGlassDataSubmissionRepository: () => ({
        getSpecificDataSubmission: () => ({ toPromise: async () => [{ id: "submission01" }] }),
    }),
}));
vi.mock("../../data/repositories/GlassUploadsProgramRepository", () => ({
    GlassUploadsProgramRepository: class {
        getById = (id: string) => ({
            toPromise: async () => {
                world.steps.push("read");
                if (world.readFails) throw new Error("read failed");
                return world.uploads[id];
            },
        });
        // Also returns a deleted upload (deleted: true); undefined for an id DHIS2 does not hold.
        getByIdIncludingDeleted = (id: string) => this.getById(id);
        getUploadsByDataSubmission = () => ({
            toPromise: async () => {
                world.steps.push("read");
                return world.submissionUploads;
            },
        });
    },
}));
vi.mock("../../domain/usecases/DeleteDocumentInfoByUploadIdUseCase", () => ({
    DeleteDocumentInfoByUploadIdUseCase: class {
        execute = (id: string) => ({
            toPromise: async () => {
                world.steps.push("delete");
                world.deleted.push(id);
                return { statusWarning: undefined };
            },
        });
    },
}));

let done: Promise<void> | undefined;

const upload = (id: string, overrides: Partial<GlassUploads> = {}): GlassUploads =>
    ({
        id,
        status: "UPLOADED",
        module: "amcModule1",
        batchId: "batch1",
        fileName: "file.xlsx",
        ...overrides,
    } as GlassUploads);

const UNRESOLVED = { eventListFileId: "list000001" };
const RESOLVED = { eventListFileId: "list000001", eventListDataDeleted: true };

async function runScript(script: string, args: Record<string, unknown>) {
    world.args = args;
    vi.resetModules();
    await import(script);
    await done;
}

describe("operator scripts that delete an upload refuse an unresolved id list", () => {
    let consoleError: MockInstance<typeof console.error>;
    let consoleLog: MockInstance<typeof console.log>;

    beforeEach(() => {
        world.uploads = {};
        world.submissionUploads = [];
        world.readFails = false;
        world.steps = [];
        world.deleted = [];
        done = undefined;
        consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
        consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
    });

    afterEach(() => {
        process.exitCode = undefined;
        consoleError.mockRestore();
        consoleLog.mockRestore();
    });

    const errors = () => consoleError.mock.calls.map(call => String(call[0])).join("\n");

    describe("delete_file_by_uploadId.ts", () => {
        const script = "../delete_file_by_uploadId";
        const args = { uploadId: "upl0000001", reason: "test" };

        it("refuses an unresolved list: nothing is recorded or deleted, exit code 2", async () => {
            world.uploads = { upl0000001: upload("upl0000001", UNRESOLVED) };
            await runScript(script, args);
            expect(world.deleted).toEqual([]);
            expect(world.steps).toEqual(["read"]);
            expect(process.exitCode).toBe(2);
            expect(errors()).toContain("was NOT deleted");
        });

        it("refuses when the upload cannot be read first", async () => {
            world.readFails = true;
            await runScript(script, args);
            expect(world.deleted).toEqual([]);
            expect(process.exitCode).toBe(2);
        });

        it("deletes a resolved upload, after reading it and recording the request", async () => {
            world.uploads = { upl0000001: upload("upl0000001", RESOLVED) };
            await runScript(script, args);
            expect(world.steps).toEqual(["read", "record", "delete"]);
            expect(world.deleted).toEqual(["upl0000001"]);
            expect(process.exitCode).toBeUndefined();
        });

        // A delete that failed on a document left the record deleted: the script finishes the documents and does not
        // write the deleted record again (DHIS2 refuses it, which used to stop the script before the documents).
        it("finishes an upload whose record is already deleted, without recording the request again", async () => {
            world.uploads = { upl0000001: upload("upl0000001", { ...RESOLVED, deleted: true }) };
            await runScript(script, args);
            expect(world.steps).toEqual(["read", "delete"]);
            expect(world.deleted).toEqual(["upl0000001"]);
            expect(process.exitCode).toBeUndefined();
        });

        it("refuses an id DHIS2 does not hold at all, deleted or not", async () => {
            await runScript(script, args);
            expect(world.deleted).toEqual([]);
            expect(process.exitCode).toBe(2);
            expect(errors()).toContain("no upload with id upl0000001 exists");
        });

        it("a deleted upload whose list is not marked deleted is still refused", async () => {
            world.uploads = { upl0000001: upload("upl0000001", { ...UNRESOLVED, deleted: true }) };
            await runScript(script, args);
            expect(world.deleted).toEqual([]);
            expect(process.exitCode).toBe(2);
        });
    });

    describe("delete_documents_for_submission.ts", () => {
        const script = "../delete_documents_for_submission";
        const args = { dataSubmissionId: "submission01", reason: "test" };

        it("one unresolved upload among several stops the whole run: none is recorded or deleted", async () => {
            world.submissionUploads = [upload("upl0000001"), upload("upl0000002"), upload("upl0000003")];
            world.uploads = {
                upl0000001: upload("upl0000001", RESOLVED),
                upl0000002: upload("upl0000002", { calculatedEventListFileId: "calc000001" }),
                upl0000003: upload("upl0000003"),
            };
            await runScript(script, args);
            expect(world.deleted).toEqual([]);
            expect(world.steps.filter(step => step !== "read")).toEqual([]);
            expect(process.exitCode).toBe(2);
            expect(errors()).toContain("upl0000002");
        });

        it("deletes every upload when all are resolved, only after all were read", async () => {
            world.submissionUploads = [upload("upl0000001"), upload("upl0000003")];
            world.uploads = {
                upl0000001: upload("upl0000001", RESOLVED),
                upl0000003: upload("upl0000003"), // no list at all: today's rule keeps it deletable
            };
            await runScript(script, args);
            expect(world.deleted).toEqual(["upl0000001", "upl0000003"]);
            expect(world.steps).toEqual(["read", "read", "read", "record", "delete", "record", "delete"]);
            expect(process.exitCode).toBeUndefined();
        });
    });

    describe("delete_amr_agg_documents_uploads_period_org_batchid.ts", () => {
        const script = "../delete_amr_agg_documents_uploads_period_org_batchid";
        const args = { reason: "test", period: "2024", orgUnitCode: "ARM", moduleId: "amcModule1", dryRun: false };

        it("refuses an unresolved list of any module: nothing is recorded or deleted, exit code 2", async () => {
            world.submissionUploads = [
                upload("upl0000001", RESOLVED),
                upload("upl0000002", { calculatedEventListFileId: "calc000001" }),
            ];
            await runScript(script, args);
            expect(world.deleted).toEqual([]);
            expect(world.steps).not.toContain("record");
            expect(process.exitCode).toBe(2);
            expect(errors()).toContain("upl0000002");
        });

        it("refuses in a dry run too, before it lists anything as deletable", async () => {
            world.submissionUploads = [upload("upl0000001", UNRESOLVED)];
            await runScript(script, { ...args, dryRun: true });
            expect(process.exitCode).toBe(2);
            expect(consoleLog.mock.calls.map(call => String(call[0])).join("\n")).not.toContain("would delete");
        });

        it("a dry run of resolved uploads deletes nothing", async () => {
            world.submissionUploads = [upload("upl0000001", RESOLVED)];
            await runScript(script, { ...args, dryRun: true });
            expect(world.deleted).toEqual([]);
            expect(process.exitCode).toBeUndefined();
        });

        it("deletes resolved uploads, after reading them", async () => {
            world.submissionUploads = [upload("upl0000001", RESOLVED), upload("upl0000002")];
            await runScript(script, args);
            expect(world.steps).toEqual(["read", "record", "delete", "record", "delete"]);
            expect(world.deleted).toEqual(["upl0000001", "upl0000002"]);
            expect(process.exitCode).toBeUndefined();
        });
    });
});
