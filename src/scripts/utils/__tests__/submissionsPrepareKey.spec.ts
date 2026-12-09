import { vi } from "vitest";
import { Future } from "../../../domain/entities/Future";
import { GlassModule } from "../../../domain/entities/GlassModule";
import { GlassDataSubmissionProgramRepository } from "../../../data/repositories/GlassDataSubmissionProgramRepository";
import { GlassDataSubmissionsDefaultRepository } from "../../../data/repositories/GlassDataSubmissionDefaultRepository";
import { dataSubmissionKey, toTrackedEntity } from "../../../data/repositories/utils/dataSubmissionsProgram";
import { submissionEntityId } from "../../../data/repositories/utils/submissionId";
import { fakeStore } from "../../../data/repositories/__tests__/fakeSubmissionsDataStore";
import { FakeEntity, FakeOptions, fakeProgram } from "../../../data/repositories/__tests__/fakeSubmissionsProgram";
import { submission } from "../../../data/repositories/__tests__/glassDataSubmissionsContract";
import { DerivedRead, KeyRead } from "../../../data/repositories/GlassDataSubmissionProgramRepository";
import { OperatorGuardError } from "../operatorGuard";
import { classifyKey, checkPrepared, checkPrepareKeyRequest, KeyReader } from "../submissionsPrepareKey";
import { PrepareKeyRun, runPrepareKey } from "../submissionsPrepareKeyRun";

const PREPROD_URL = "https://portal-uat.who.int/dhis2-indiv";
const PREPROD_HOST = "portal-uat.who.int/dhis2-indiv";
const MODULE_ID = "amcModuleId1";
const OU = "ouArmenia01";
const PERIOD = "2024";
const AS_OF = { year: 2026, month: 12 };
const NOW = new Date("2026-12-07T12:00:00.000Z");

const KEY = dataSubmissionKey({ module: MODULE_ID, orgUnit: OU, period: PERIOD });
const DERIVED_ID = submissionEntityId(KEY);

const modules = [
    { id: MODULE_ID, name: "AMC", dataSubmissionPeriod: "YEARLY", startPeriod: 2022 },
    { id: "earModuleId1", name: "EAR", dataSubmissionPeriod: "YEARLY", startPeriod: 2022 },
    { id: "amrQuarterly", name: "AMR - Individual", dataSubmissionPeriod: "QUARTERLY" },
] as unknown as GlassModule[];

const stored = (id = "stored00001") => submission(id, { module: MODULE_ID, orgUnit: OU, period: PERIOD });

type Setup = {
    execute?: boolean;
    program?: FakeOptions;
    inProgram?: ReturnType<typeof submission>[];
    inDataStore?: ReturnType<typeof submission>[];
    input?: Partial<PrepareKeyRun["input"]>;
    legacy?: PrepareKeyRun["legacy"];
    expectedHost?: string;
    target?: string | undefined;
    legacyFrozen?: boolean;
};

function setup(options: Setup = {}) {
    const programOptions: FakeOptions = options.program ?? {};
    const program = fakeProgram(options.inProgram ?? [], programOptions);
    const dataStore = fakeStore(options.inDataStore ?? [], []);
    // retryBackoffMs is empty: this command posts once and never again.
    const repository = new GlassDataSubmissionProgramRepository(program.api, dataStore.client, [0, 0]);
    const legacy = options.legacy ?? new GlassDataSubmissionsDefaultRepository(dataStore.client);
    const log = vi.fn();
    const run = (execute = options.execute) =>
        runPrepareKey({
            request: {
                target: "target" in options ? options.target : "preprod",
                expectedHost: options.expectedHost ?? PREPROD_HOST,
                execute,
            },
            actualUrl: PREPROD_URL,
            input: { module: "AMC", orgUnit: OU, period: PERIOD, ...options.input },
            asOf: AS_OF,
            now: NOW,
            repository,
            legacy,
            readModules: async () => modules,
            legacyFrozen: options.legacyFrozen ?? true,
            confirm: async () => undefined,
            secrets: [],
            log,
        });
    const postedIds = () =>
        program.requests.posts.flatMap(post => post.request.trackedEntities ?? []).map(e => e.trackedEntity);
    return { run, program, dataStore, log, postedIds };
}

describe("submissions-prepare-key: dry run is the default and reads only", () => {
    it("H: a key stored nowhere is WOULD_CREATE, exit 0, and not one POST is made", async () => {
        const { run, program, dataStore } = setup();

        const result = await run();

        expect(result.outcome).toBe("WOULD_CREATE");
        expect(result.exitCode).toBe(0);
        expect(program.requests.posts).toHaveLength(0);
        expect(program.writes()).toBe(0);
        expect(dataStore.writes()).toBe(0);
        expect(program.requests.searches.length).toBeGreaterThan(0);
    });

    it("I: execute is a separate, explicit flag: execute false and execute undefined both write nothing", async () => {
        for (const execute of [false, undefined]) {
            const { run, program } = setup({ execute });
            expect((await run()).outcome).toBe("WOULD_CREATE");
            expect(program.requests.posts).toHaveLength(0);
        }
    });
});

describe("submissions-prepare-key: --execute on a new key", () => {
    it("I/N: creates under the id derived from the key, one POST, and reads that exact id back", async () => {
        const { run, program, postedIds } = setup({ execute: true });

        const result = await run();

        expect(result.outcome).toBe("CREATED");
        expect(result.exitCode).toBe(0);
        expect(program.requests.posts).toHaveLength(1);
        expect(postedIds()).toEqual([DERIVED_ID]);
        expect(program.stored().map(item => item.id)).toEqual([DERIVED_ID]);
        expect(program.stored()[0]).toMatchObject({
            module: MODULE_ID,
            orgUnit: OU,
            period: PERIOD,
            status: "NOT_COMPLETED",
        });
        // The exact id was searched after the post.
        const afterPost = program.requests.searches.filter(params => params.trackedEntity === DERIVED_ID);
        expect(afterPost.length).toBeGreaterThanOrEqual(2);
    });

    it("J: running it again is EXISTS and posts nothing (idempotent)", async () => {
        const first = setup({ execute: true });
        await first.run();
        const stored1 = first.program.stored();

        const second = setup({ execute: true, inProgram: stored1 });
        const result = await second.run();

        expect(result.outcome).toBe("EXISTS");
        expect(result.exitCode).toBe(0);
        expect(second.program.requests.posts).toHaveLength(0);
    });

    it("J: an existing trusted key is a no-op with or without --execute, even if its id is not the derived one", async () => {
        for (const execute of [false, true]) {
            const { run, program, log } = setup({ execute, inProgram: [stored("legacyId001")] });
            const result = await run();
            expect(result.outcome).toBe("EXISTS");
            expect(program.requests.posts).toHaveLength(0);
            expect(log.mock.calls.map(call => call[0]).join("\n")).toContain("legacyId001");
        }
    });
});

describe("submissions-prepare-key: reads that fail are never 'missing'", () => {
    it("E: a program read with no answer is READ_FAILED, exit 2, nothing else is read or posted", async () => {
        const legacy = { getSpecificDataSubmission: vi.fn(() => Future.success([])) };
        const { run, program } = setup({
            execute: true,
            program: { searchFails: () => true },
            legacy: legacy as unknown as PrepareKeyRun["legacy"],
        });

        const result = await run();

        expect(result.outcome).toBe("READ_FAILED");
        expect(result.exitCode).toBe(2);
        expect(program.requests.posts).toHaveLength(0);
        expect(legacy.getSpecificDataSubmission).not.toHaveBeenCalled();
    });

    it("F: an unauthorized program read (403) is READ_FAILED, never NEW, even with --execute", async () => {
        const { run, program } = setup({ execute: true, program: { searchableOrgUnits: ["someOtherOu"] } });

        const result = await run();

        expect(result.outcome).toBe("READ_FAILED");
        expect(result.exitCode).toBe(2);
        expect(program.requests.posts).toHaveLength(0);
    });

    it("E: a failed legacy DataStore read is READ_FAILED and posts nothing", async () => {
        const legacy = { getSpecificDataSubmission: vi.fn(() => Future.error("DataStore 500")) };
        const { run, program } = setup({ execute: true, legacy: legacy as unknown as PrepareKeyRun["legacy"] });

        const result = await run();

        expect(result.outcome).toBe("READ_FAILED");
        expect(result.exitCode).toBe(2);
        expect(program.requests.posts).toHaveLength(0);
    });

    it("E: a failed read of the derived id is READ_FAILED and posts nothing", async () => {
        const { run, program } = setup({
            execute: true,
            program: { searchFails: params => params.trackedEntity === DERIVED_ID },
        });

        const result = await run();

        expect(result.outcome).toBe("READ_FAILED");
        expect(program.requests.posts).toHaveLength(0);
    });
});

describe("submissions-prepare-key: stops that must not create", () => {
    it("G: a key only in the legacy DataStore is LEGACY_MIGRATE_REQUIRED, zero POSTs even with --execute, id named", async () => {
        const { run, program, dataStore, log } = setup({ execute: true, inDataStore: [stored("legacyDs001")] });

        const result = await run();

        expect(result.outcome).toBe("LEGACY_MIGRATE_REQUIRED");
        expect(program.requests.posts).toHaveLength(0);
        expect(dataStore.writes()).toBe(0);
        const text = log.mock.calls.map(call => call[0]).join("\n");
        expect(text).toContain("legacyDs001");
        expect(text).toMatch(/by hand/);
        expect(text).not.toMatch(/migrate-submissions-to-program/);
    });

    it("G: a key in the program wins over a legacy copy: EXISTS", async () => {
        const { run, program } = setup({
            execute: true,
            inProgram: [stored("legacyDs001")],
            inDataStore: [stored("legacyDs001")],
        });

        expect((await run()).outcome).toBe("EXISTS");
        expect(program.requests.posts).toHaveLength(0);
    });

    it("L: the derived id was deleted earlier: BURNED_ID, zero POSTs, no replacement id in any request", async () => {
        const { run, program } = setup({ execute: true });
        const ghost = toTrackedEntity(stored(DERIVED_ID)) as unknown as FakeEntity;
        program.add({ ...ghost, deleted: true });

        const result = await run();

        expect(result.outcome).toBe("BURNED_ID");
        expect(program.requests.posts).toHaveLength(0);
    });

    it("L: E1114 on the post itself is COULD_NOT_VERIFY, one POST, only the derived id is ever posted", async () => {
        const { run, program, postedIds } = setup({ execute: true, program: { deletedUids: [DERIVED_ID] } });

        const result = await run();

        expect(result.outcome).toBe("COULD_NOT_VERIFY");
        expect(result.exitCode).toBe(1);
        expect(program.requests.posts).toHaveLength(1);
        expect(postedIds()).toEqual([DERIVED_ID]);
        expect(program.stored()).toEqual([]);
    });

    it("a country account (E1001) gets NO_CREATE_RIGHT after one POST and nothing is stored", async () => {
        const { run, program } = setup({ execute: true, program: { refuseCreate: { codes: ["E5000", "E1001"] } } });

        const result = await run();

        expect(result.outcome).toBe("NO_CREATE_RIGHT");
        expect(program.requests.posts).toHaveLength(1);
        expect(program.stored()).toEqual([]);
    });
});

describe("submissions-prepare-key: an ambiguous create is never posted again", () => {
    it("M/N: answer lost but the write was stored: read back by the exact id, CREATED, exactly one POST", async () => {
        for (const mode of ["http-500", "lose-response"] as const) {
            const { run, program, postedIds } = setup({
                execute: true,
                program: { ambiguousPost: { mode, persisted: true } },
            });

            const result = await run();

            expect(result.outcome).toBe("CREATED");
            expect(program.requests.posts).toHaveLength(1);
            expect(postedIds()).toEqual([DERIVED_ID]);
            expect(program.stored().map(item => item.id)).toEqual([DERIVED_ID]);
        }
    });

    it("M/O: answer lost and the read-back is empty: COULD_NOT_VERIFY, never NOT_SAVED, and no second POST", async () => {
        for (const mode of ["http-500", "lose-response"] as const) {
            const { run, program } = setup({
                execute: true,
                program: { ambiguousPost: { mode, persisted: false, times: 5 } },
            });

            const result = await run();

            expect(result.outcome).toBe("COULD_NOT_VERIFY");
            expect(result.exitCode).toBe(1);
            expect(program.requests.posts).toHaveLength(1);
        }
    });

    it("O: answer lost and the exact-id read-back fails every time: COULD_NOT_VERIFY after one POST and 3 reads", async () => {
        let posted = () => 0;
        const { run, program } = setup({
            execute: true,
            program: {
                ambiguousPost: { mode: "lose-response", persisted: true },
                searchFails: params => posted() > 0 && params.trackedEntity === DERIVED_ID,
            },
        });
        posted = () => program.requests.posts.length;

        const result = await run();

        expect(result.outcome).toBe("COULD_NOT_VERIFY");
        expect(program.requests.posts).toHaveLength(1);
        const readsAfterPost = program.requests.searches.filter(params => params.trackedEntity === DERIVED_ID).length;
        // One read of the id before the post (classification), then the bounded read-back: 3 reads at most.
        expect(readsAfterPost).toBe(4);
    });
});

describe("submissions-prepare-key: the request is validated before anything is read", () => {
    const refused = async (options: Setup, message: RegExp) => {
        const { run, program, dataStore } = setup(options);
        await expect(run()).rejects.toThrow(message);
        await expect(run()).rejects.toBeInstanceOf(OperatorGuardError);
        expect(program.requests.searches).toHaveLength(0);
        expect(program.requests.posts).toHaveLength(0);
        expect(dataStore.writes()).toBe(0);
    };

    it("K: an org unit that is not an 11-character id", () =>
        refused({ input: { orgUnit: "ARM" } }, /not an org unit id/));
    it("K: a period that is not a year for a yearly module", () =>
        refused({ input: { period: "2024Q1" } }, /not a yearly period/));
    it("K: a quarterly module needs a quarter", () =>
        refused({ input: { module: "amrQuarterly", period: "2024" } }, /not a quarterly period/));
    it("K: a period outside the History range of the as-of date", () =>
        refused({ input: { period: "2019" } }, /OUT_OF_RANGE/));
    it("K: an unknown module", () => refused({ input: { module: "nope" } }, /No module/));
    it("K: EAR has no History page", () => refused({ input: { module: "EAR" } }, /no History page/));
    it("a wrong --expected-host is refused before any request", () =>
        refused({ expectedHost: "extranet.who.int/dhis2-indiv" }, /--expected-host/));
    it("a missing --target is refused before any request", () =>
        refused({ target: undefined as unknown as string }, /--target/));
});

describe("submissions-prepare-key: classification of what the three reads mean (pure)", () => {
    const request = { module: MODULE_ID, orgUnit: OU, period: PERIOD };
    const reader = (overrides: Partial<{ program: KeyRead; legacy: unknown[]; derived: DerivedRead }>): KeyReader => ({
        readProgram: async () => overrides.program ?? { kind: "ABSENT" },
        readLegacy: async () => (overrides.legacy ?? []) as never,
        readDerived: async () => overrides.derived ?? { kind: "ABSENT" },
    });

    it("the derived id held live by another key is ID_HELD_BY_OTHER_KEY and never NEW", async () => {
        const result = await classifyKey(
            reader({
                derived: { kind: "LIVE", outcome: { result: "COULD_NOT_VERIFY", reason: "another key holds it" } },
            }),
            request
        );
        expect(result).toMatchObject({ kind: "ID_HELD_BY_OTHER_KEY", id: DERIVED_ID });
    });

    it("duplicates and untrusted entities are stops, not NEW", async () => {
        expect(await classifyKey(reader({ program: { kind: "DUPLICATE", ids: ["a", "b"] } }), request)).toMatchObject({
            kind: "DUPLICATE",
        });
        expect(
            await classifyKey(reader({ program: { kind: "QUARANTINED", reason: "edited" } }), request)
        ).toMatchObject({
            kind: "QUARANTINED",
        });
    });

    it("checkPrepared rejects a stored entity that is not the one meant", () => {
        const good: KeyRead = { kind: "EXISTS", submission: submission(DERIVED_ID, request) };
        const live: DerivedRead = {
            kind: "LIVE",
            outcome: { result: "SAVED", submission: submission(DERIVED_ID, request) } as never,
        };
        expect(checkPrepared(live, good, request)).toBeUndefined();
        expect(checkPrepared({ kind: "ABSENT" }, good, request)).toContain("nothing live");
        expect(checkPrepared(live, { kind: "DUPLICATE", ids: ["a", "b"] }, request)).toContain("DUPLICATE");
        expect(
            checkPrepared(live, { kind: "EXISTS", submission: submission("otherId0001", request) }, request)
        ).toContain("not " + DERIVED_ID);
        const history = { ...submission(DERIVED_ID, request), status: "COMPLETE" as const };
        history.statusHistory = [
            { to: "NOT_COMPLETED", changedAt: "2026-01-01T00:00:00.000Z" },
            { to: "COMPLETE", changedAt: "2026-01-02T00:00:00.000Z" },
        ];
        expect(checkPrepared(live, { kind: "EXISTS", submission: history }, request)).toContain("NOT_COMPLETED");
    });

    it("checkPrepareKeyRequest returns the module id, not the name the operator typed", () => {
        expect(checkPrepareKeyRequest({ module: "AMC", orgUnit: OU, period: PERIOD }, modules, AS_OF)).toEqual({
            module: MODULE_ID,
            orgUnit: OU,
            period: PERIOD,
        });
    });
});

describe("submissions_prepare_key: the legacy freeze gate (cutover runbook) before every --execute", () => {
    it("--execute without --legacy-frozen is refused before any read, after the gate was printed", async () => {
        const { run, program, log } = setup({ legacyFrozen: false });

        await expect(run(true)).rejects.toThrow(/--legacy-frozen/);
        expect(program.requests.searches).toHaveLength(0);
        expect(program.requests.posts).toHaveLength(0);
        const printed = log.mock.calls.map(call => String(call[0])).join("\n");
        expect(printed).toMatch(/LEGACY FREEZE GATE/);
        expect(printed).toMatch(/cannot prove/);
        expect(printed).toMatch(/superusers and operators/);
        expect(printed).toMatch(/legacy-only = 0/);
    });

    it("a dry run needs no statement and prints no gate", async () => {
        const { run, log } = setup({ legacyFrozen: false });

        expect((await run(false)).exitCode).toBe(0);
        expect(log.mock.calls.map(call => String(call[0])).join("\n")).not.toMatch(/LEGACY FREEZE GATE/);
    });

    it("with --legacy-frozen it creates, then says to run readiness again (gate step 5)", async () => {
        const { run, program, log } = setup();

        const result = await run(true);

        expect(result.outcome).toBe("CREATED");
        expect(program.requests.posts).toHaveLength(1);
        expect(log.mock.calls.map(call => String(call[0])).join("\n")).toMatch(
            /Gate step 5: run yarn submissions-readiness again/
        );
    });
});
