import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { vi } from "vitest";
import { GlassModule } from "../../../domain/entities/GlassModule";
import { GlassDataSubmissionsDefaultRepository } from "../../../data/repositories/GlassDataSubmissionDefaultRepository";
import { GlassDataSubmissionProgramRepository } from "../../../data/repositories/GlassDataSubmissionProgramRepository";
import { dataSubmissionKey, toTrackedEntity } from "../../../data/repositories/utils/dataSubmissionsProgram";
import { submissionEntityId } from "../../../data/repositories/utils/submissionId";
import { fakeStore } from "../../../data/repositories/__tests__/fakeSubmissionsDataStore";
import { FakeEntity, FakeOptions, fakeProgram } from "../../../data/repositories/__tests__/fakeSubmissionsProgram";
import { submission } from "../../../data/repositories/__tests__/glassDataSubmissionsContract";
import { OperatorGuardError } from "../operatorGuard";
import { candidatesFromReadiness, PrepareBulkRun, runPrepareBulk } from "../submissionsPrepareBulk";
import {
    buildUniverse,
    contentOf,
    evaluateReadiness,
    legacyKeyAbsent,
    LegacyRecord,
    legacyMark,
    ReadinessReport,
    sha256,
} from "../submissionsReadiness";

const PREPROD_URL = "https://portal-uat.who.int/dhis2-indiv";
const PREPROD_HOST = "portal-uat.who.int/dhis2-indiv";
const PROD_URL = "https://extranet.who.int/dhis2-indiv";
const PROD_HOST = "extranet.who.int/dhis2-indiv";
const NOW = new Date("2026-12-07T12:00:00.000Z");
const AMC = "amcModuleId1";
const OU = "ouArmenia01";

const modules = [
    { id: AMC, name: "AMC", dataSubmissionPeriod: "YEARLY", startPeriod: 2024 },
] as unknown as GlassModule[];
const asOfs = [{ date: "2026-12-20", asOf: { year: 2026, month: 12 } }];
const keyOf = (period: string) => dataSubmissionKey({ module: AMC, orgUnit: OU, period });
const stored = (period: string) => submission(submissionEntityId(keyOf(period)), { module: AMC, orgUnit: OU, period });

const READS = (
    ["modules", "enrolments", "tracker (start)", "legacy (start)", "uploads", "tracker (end)", "legacy (end)"] as const
).map(name => ({ name, status: "complete" as const }));

/** A real readiness result of an empty program (both keys MISSING), or of one that already holds `existing`. */
async function readiness(
    options: { existing?: ReturnType<typeof stored>[]; host?: string; takenAt?: Date; legacy?: LegacyRecord[] } = {}
): Promise<ReadinessReport> {
    const program = fakeProgram(options.existing ?? []);
    const repository = new GlassDataSubmissionProgramRepository(program.api, {} as never, [0, 0]);
    const snapshot = await repository.readSnapshot().toPromise();
    const legacy = options.legacy ?? [];
    return evaluateReadiness({
        host: options.host ?? PREPROD_HOST,
        takenAt: options.takenAt ?? NOW,
        asOfs: ["2026-12-20"],
        reads: READS.map(read => ({ ...read })),
        marks: {
            trackerStart: snapshot.mark,
            trackerEnd: snapshot.mark,
            legacyStart: legacyMark(legacy),
            legacyEnd: legacyMark(legacy),
        },
        universe: buildUniverse(modules, [{ orgUnit: OU, module: AMC }], asOfs),
        snapshot,
        legacy,
        uploads: [],
        acceptedMissing: [],
    });
}

/** An empty program with three countries: three current keys and three older ones are MISSING. */
async function readinessOfThreeCountries(): Promise<ReadinessReport> {
    const program = fakeProgram([]);
    const repository = new GlassDataSubmissionProgramRepository(program.api, {} as never, [0, 0]);
    const snapshot = await repository.readSnapshot().toPromise();
    return evaluateReadiness({
        host: PREPROD_HOST,
        takenAt: NOW,
        asOfs: ["2026-12-20"],
        reads: READS.map(read => ({ ...read })),
        marks: {
            trackerStart: snapshot.mark,
            trackerEnd: snapshot.mark,
            legacyStart: legacyMark([]),
            legacyEnd: legacyMark([]),
        },
        universe: buildUniverse(
            modules,
            [OU, "ouBelgium01", "ouChile0001"].map(orgUnit => ({ orgUnit, module: AMC })),
            asOfs
        ),
        snapshot,
        legacy: [],
        uploads: [],
        acceptedMissing: [],
    });
}

const textOf = (report: ReadinessReport) => JSON.stringify(report);

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "bulk-"));

type Setup = {
    report?: ReadinessReport;
    program?: FakeOptions;
    inProgram?: ReturnType<typeof stored>[];
    /** Entities deleted on the server (their uid can never be used again). */
    deleted?: string[];
    inDataStore?: ReturnType<typeof submission>[];
    legacyRecords?: LegacyRecord[];
    run?: Partial<PrepareBulkRun>;
    target?: "preprod" | "prod";
};

async function setup(options: Setup = {}) {
    const report = options.report ?? (await readiness());
    const program = fakeProgram(options.inProgram ?? [], options.program ?? {});
    (options.deleted ?? []).forEach(id => program.deleteEntity(id));
    const dataStore = fakeStore(options.inDataStore ?? [], []);
    const repository = new GlassDataSubmissionProgramRepository(program.api, dataStore.client, [0, 0]);
    const auditDir = tempDir();
    const log = vi.fn();
    const prod = options.target === "prod";
    const run = (overrides: Partial<PrepareBulkRun> = {}) =>
        runPrepareBulk({
            request: {
                target: prod ? "prod" : "preprod",
                expectedHost: prod ? PROD_HOST : PREPROD_HOST,
                execute: false,
            },
            actualUrl: prod ? PROD_URL : PREPROD_URL,
            readinessText: textOf(report),
            scope: "current",
            max: 500,
            legacyFrozen: false,
            now: NOW,
            repository,
            legacy: new GlassDataSubmissionsDefaultRepository(dataStore.client),
            readModules: async () => modules,
            readLegacyRecords: async () => options.legacyRecords ?? [],
            confirm: async () => undefined,
            secrets: [],
            auditDir,
            log,
            ...options.run,
            ...overrides,
        });
    const postedIds = () =>
        program.requests.posts.flatMap(post => post.request.trackedEntities ?? []).map(e => e.trackedEntity);
    return { run, program, dataStore, auditDir, log, postedIds, report };
}

const execute = { request: { target: "preprod", expectedHost: PREPROD_HOST, execute: true }, legacyFrozen: true };

describe("bulk prepare: only the keys the readiness reader named", () => {
    it("takes the MISSING keys it flagged, by scope, and nothing else", async () => {
        const report = await readiness({ existing: [stored("2024")] });

        const current = candidatesFromReadiness(textOf(report), { host: PREPROD_HOST, now: NOW, scope: "current" });
        const history = candidatesFromReadiness(textOf(report), { host: PREPROD_HOST, now: NOW, scope: "history" });

        expect(current.candidates.map(item => item.key)).toEqual([keyOf("2025")]);
        expect(history.candidates).toEqual([]);
    });

    it("refuses a file that is not trusted: wrong schema, wrong instance, edited, old, from the future", async () => {
        const report = await readiness();
        const ask =
            (text: string, now = NOW, host = PREPROD_HOST) =>
            () =>
                candidatesFromReadiness(text, { host, now, scope: "current" });

        expect(ask("not json")).toThrow(/not JSON/);
        expect(ask(JSON.stringify({ ...report, schema: "other/1" }))).toThrow(/not a readiness result/);
        expect(ask(textOf(report), NOW, PROD_HOST)).toThrow(/not of extranet/);
        expect(
            ask(
                JSON.stringify({
                    ...report,
                    prepareCandidates: [...report.prepareCandidates, { key: keyOf("2023"), scope: "history" }],
                })
            )
        ).toThrow(/changed after it was written/);
        expect(ask(textOf(report), new Date("2026-12-08T12:00:01.000Z"))).toThrow(/at most 24 hours/);
        expect(ask(textOf(report), new Date("2026-12-07T11:00:00.000Z"))).toThrow(/not in the future/);
    });

    it("a candidate that is not a MISSING row it flagged itself is refused, even with a matching hash", async () => {
        const report = await readiness({ existing: [stored("2025")] });
        // A hand-made list that names a READY key, sealed again so only the logic can refuse it.
        const forged = { ...report, prepareCandidates: [{ key: keyOf("2025"), scope: "current" as const }] };
        const { contentSha256: _drop, ...rest } = forged;
        void _drop;
        const sealed = {
            ...forged,
            contentSha256: (await import("../submissionsReadiness")).sha256(
                (await import("../submissionsReadiness")).contentOf(rest)
            ),
        };

        expect(() =>
            candidatesFromReadiness(JSON.stringify(sealed), { host: PREPROD_HOST, now: NOW, scope: "current" })
        ).toThrow(/not a MISSING row the reader flagged/);
    });

    it("an incomplete or unstable readiness result has no candidates: absence is never a reason to create", async () => {
        const incomplete = evaluateReadiness({
            host: PREPROD_HOST,
            takenAt: NOW,
            asOfs: ["2026-12-20"],
            reads: [{ name: "tracker (start)", status: "failed", detail: "timeout" }],
            marks: {},
            acceptedMissing: [],
        });

        expect(incomplete.prepareCandidates).toEqual([]);
        expect(() =>
            candidatesFromReadiness(textOf(incomplete), { host: PREPROD_HOST, now: NOW, scope: "current" })
        ).toThrow(/not complete and stable/);
    });
});

/** The file as an old or foreign tool could have written it: changed, then sealed again so only the logic can refuse it. */
const resealed = (report: ReadinessReport, changes: Record<string, unknown>) => {
    const { contentSha256: _drop, ...rest } = { ...report, ...changes };
    void _drop;
    return JSON.stringify({ ...rest, contentSha256: sha256(contentOf(rest)) });
};

describe("bulk prepare: stale or incompatible readiness evidence never authorizes a preparation (R3)", () => {
    it.each([
        ["the first schema", "glass-submissions-readiness/1"],
        ["the previous schema (no legacy evidence)", "glass-submissions-readiness/2"],
        ["a schema of a later tool", "glass-submissions-readiness/99"],
        ["a foreign schema", "other/1"],
        ["a garbled schema", 7],
        ["no schema", undefined],
    ])("%s: refused as stale, even with a matching hash", async (_name, schema) => {
        const report = await readiness();
        const text = resealed(report, { schema });

        expect(() => candidatesFromReadiness(text, { host: PREPROD_HOST, now: NOW, scope: "current" })).toThrow(
            /incompatible or stale readiness evidence.*Nothing was done/
        );
    });

    it("--execute with a stale file: refused before one search or one POST", async () => {
        const report = await readiness();
        const { run, program } = await setup({ report });

        await expect(
            run({
                ...execute,
                expectedCount: 1,
                readinessText: resealed(report, { schema: "glass-submissions-readiness/1" }),
            })
        ).rejects.toThrow(/stale/);

        expect(program.requests.searches).toHaveLength(0);
        expect(program.requests.posts).toHaveLength(0);
    });

    it("the current schema with the same content is accepted (the refusal is the schema, not the resealing)", async () => {
        const report = await readiness();

        expect(
            candidatesFromReadiness(resealed(report, {}), { host: PREPROD_HOST, now: NOW, scope: "current" }).candidates
        ).toHaveLength(1);
    });

    it("a legacy list that answered 404 (absent or hidden) gives no candidate, and a file that says so is refused", async () => {
        const report = await readiness({ legacy: legacyKeyAbsent() });

        expect(report).toMatchObject({ legacyEvidence: "LEGACY_KEY_ABSENT_404", ready: false, prepareCandidates: [] });
        expect(() =>
            candidatesFromReadiness(textOf(report), { host: PREPROD_HOST, now: NOW, scope: "current" })
        ).toThrow(/no HTTP 200 answer for the legacy list/);
    });

    it("a file that names candidates but whose legacy evidence is 404 or missing is refused", async () => {
        const report = await readiness();

        for (const legacyEvidence of ["LEGACY_KEY_ABSENT_404", undefined, "SOMETHING_ELSE"]) {
            expect(() =>
                candidatesFromReadiness(resealed(report, { legacyEvidence }), {
                    host: PREPROD_HOST,
                    now: NOW,
                    scope: "current",
                })
            ).toThrow(/no HTTP 200 answer/);
        }
    });
});

describe("bulk prepare: dry run is the default and reads only", () => {
    it("classifies every candidate, posts nothing, writes a results file and exits 0", async () => {
        const { run, program, dataStore, auditDir } = await setup();

        const result = await run({ scope: "history" });

        expect(result.exitCode).toBe(0);
        expect(result.planned).toBe(1);
        expect(program.requests.posts).toHaveLength(0);
        expect(dataStore.writes()).toBe(0);
        expect(program.requests.searches.length).toBeGreaterThan(0);
        expect(fs.readdirSync(auditDir).some(file => file.startsWith("prepare-bulk-results"))).toBe(true);
    });

    it("--execute is refused unless the operator says nothing legacy can still create a key", async () => {
        const { run, program } = await setup();

        await expect(run({ ...execute, legacyFrozen: false, expectedCount: 1 })).rejects.toThrow(/--legacy-frozen/);
        expect(program.requests.posts).toHaveLength(0);
    });

    it("--execute needs the count the dry run showed, and a different count writes nothing", async () => {
        const { run, program } = await setup();

        expect((await run({ ...execute })).exitCode).toBe(2);
        expect((await run({ ...execute, expectedCount: 7 })).exitCode).toBe(2);
        expect(program.requests.posts).toHaveLength(0);
    });

    it("more candidates than --max is refused, never cut short; --max must be a positive whole number", async () => {
        const { run, program } = await setup({ report: await readinessOfThreeCountries() });

        await expect(run({ max: 2 })).rejects.toThrow(/3 candidates are over --max 2/);
        await expect(run({ max: 0 })).rejects.toThrow(/positive whole number/);
        expect((await run({ max: 3 })).planned).toBe(3);
        expect(program.requests.posts).toHaveLength(0);
    });
});

describe("bulk prepare: --execute", () => {
    it("creates each candidate once under the id derived from its key, and reads each back", async () => {
        const { run, program, postedIds } = await setup();

        const result = await run({ ...execute, expectedCount: 1 });
        const history = await run({ ...execute, expectedCount: 1, scope: "history" });

        expect(result.exitCode).toBe(0);
        expect(history.exitCode).toBe(0);
        expect(program.requests.posts).toHaveLength(2);
        expect(postedIds().sort()).toEqual(
            [submissionEntityId(keyOf("2024")), submissionEntityId(keyOf("2025"))].sort()
        );
        expect(program.stored().map(item => item.status)).toEqual(["NOT_COMPLETED", "NOT_COMPLETED"]);
    });

    it("an ambiguous create (a 5xx, nothing stored) ends COULD_NOT_VERIFY after one POST: it is not posted again", async () => {
        const { run, program } = await setup({
            program: { ambiguousPost: { mode: "http-500", persisted: false, times: 9 } },
        });

        const result = await run({ ...execute, expectedCount: 1 });

        expect(result.exitCode).toBe(1);
        expect(result.audit?.failures[0]?.error).toMatch(/COULD_NOT_VERIFY/);
        expect(program.requests.posts).toHaveLength(1);
    });

    it("a batch of three keys stops at the first failure and skips the other two", async () => {
        const report = await readinessOfThreeCountries();
        const { run, program } = await setup({
            report,
            program: { ambiguousPost: { mode: "lose-response", persisted: false, times: 9 } },
        });

        const result = await run({ ...execute, expectedCount: 3 });

        expect(result.exitCode).toBe(1);
        expect(program.requests.posts).toHaveLength(1);
        expect(result.audit).toMatchObject({ plannedCount: 3, attemptedCount: 1, failedCount: 1, skippedCount: 2 });
    });

    it("three keys: all are created, in order, each once", async () => {
        const { run, program } = await setup({ report: await readinessOfThreeCountries() });

        const result = await run({ ...execute, expectedCount: 3 });

        expect(result.exitCode).toBe(0);
        expect(program.requests.posts).toHaveLength(3);
        expect(new Set(program.requests.posts.map(post => post.request.trackedEntities[0].trackedEntity)).size).toBe(3);
    });

    it("a definite refusal also stops the batch", async () => {
        const { run, program } = await setup({ program: { refuseCreate: { codes: ["E1001"] } } });

        const result = await run({ ...execute, expectedCount: 1 });

        expect(result.exitCode).toBe(1);
        expect(program.requests.posts).toHaveLength(1);
    });

    it("on PROD one typed phrase is needed for the batch: a wrong phrase writes nothing, the right one writes", async () => {
        const report = await readiness({ host: PROD_HOST });
        const prodExecute = {
            request: { target: "prod", expectedHost: PROD_HOST, execute: true },
            legacyFrozen: true,
            expectedCount: 1,
        };
        const wrong = await setup({ report, target: "prod" });
        expect((await wrong.run({ ...prodExecute, confirm: async () => "yes" })).exitCode).toBe(2);
        expect((await wrong.run({ ...prodExecute, confirm: async () => undefined })).exitCode).toBe(2);
        expect(wrong.program.requests.posts).toHaveLength(0);

        const right = await setup({ report, target: "prod" });
        const asked = vi.fn(async () => "PROD prepare-submission-keys 1");
        expect((await right.run({ ...prodExecute, confirm: asked })).exitCode).toBe(0);
        expect(asked).toHaveBeenCalledTimes(1);
        expect(right.program.requests.posts).toHaveLength(1);
    });
});

describe("bulk prepare: conflicts refuse the whole batch before any write", () => {
    it("a legacy-only key: the plan is refused, nothing is posted", async () => {
        const { run, program } = await setup({
            inDataStore: [submission("legacy00001", { module: AMC, orgUnit: OU, period: "2025" })],
        });

        const result = await run({ ...execute, expectedCount: 1 });

        expect(result.exitCode).toBe(2);
        expect(result.audit?.reason).toMatch(/LEGACY_MIGRATE_REQUIRED/);
        expect(program.requests.posts).toHaveLength(0);
    });

    it("a burned id (deleted derived uid): refused, nothing is posted, no other uid is ever tried", async () => {
        const { run, program } = await setup({
            inProgram: [stored("2025")],
            deleted: [submissionEntityId(keyOf("2025"))],
        });

        const result = await run({ ...execute, expectedCount: 1 });

        expect(result.exitCode).toBe(2);
        expect(result.audit?.reason).toMatch(/BURNED_ID|deleted/);
        expect(program.requests.posts).toHaveLength(0);
    });

    it("a key that was prepared since the readiness run is not NEW: refused", async () => {
        const { run, program } = await setup({ inProgram: [stored("2025")] });

        const result = await run({ ...execute, expectedCount: 1 });

        expect(result.exitCode).toBe(2);
        expect(program.requests.posts).toHaveLength(0);
    });

    it("the DataStore list changed since the readiness result: refused before any key is read", async () => {
        const { run, program } = await setup({
            legacyRecords: [{ id: "legacy00001", module: AMC, orgUnit: OU, period: "2019" }],
        });

        await expect(run({ ...execute, expectedCount: 1 })).rejects.toThrow(/DataStore list changed/);
        expect(program.requests.searches).toHaveLength(0);
        expect(program.requests.posts).toHaveLength(0);
    });

    it("an invalid identity (a module glass/modules does not have) refuses the run", async () => {
        const { run, program } = await setup({ run: { readModules: async () => [] } });

        await expect(run({ ...execute, expectedCount: 1 })).rejects.toThrow(OperatorGuardError);
        expect(program.requests.posts).toHaveLength(0);
    });

    it("a read that fails on one key refuses the batch: absence is never inferred from a failed read", async () => {
        const { run, program } = await setup({ program: { searchFails: () => true } });

        const result = await run({ ...execute, expectedCount: 1 });

        expect(result.exitCode).toBe(2);
        expect(result.audit?.reason).toMatch(/READ_FAILED|could not read/);
        expect(program.requests.posts).toHaveLength(0);
    });

    it("a key the readiness result did not name is never prepared", async () => {
        const { run, program, postedIds } = await setup({ report: await readiness({ existing: [stored("2025")] }) });

        const history = await run({ ...execute, expectedCount: 1, scope: "history" });
        const current = await run({ ...execute, expectedCount: 1, scope: "current" });

        expect(history.exitCode).toBe(0);
        expect(current.planned).toBe(0);
        expect(postedIds()).toEqual([submissionEntityId(keyOf("2024"))]);
        expect(program.requests.posts).toHaveLength(1);
    });
});

describe("bulk prepare: the key is read again just before its create (decision 5)", () => {
    const prodExecute = {
        request: { target: "prod", expectedHost: PROD_HOST, execute: true },
        legacyFrozen: true,
        expectedCount: 1,
    };
    /** The PROD typed phrase is the pause between the plan (key NEW) and the write: another actor acts in it. */
    const meanwhile = (act: () => void) => async () => {
        act();
        return "PROD prepare-submission-keys 1";
    };
    const holdersOf = (program: ReturnType<typeof fakeProgram>, period: string) =>
        program.stored().filter(item => dataSubmissionKey(item) === keyOf(period));

    it("another actor creates the key in the program after the plan: ZERO create POSTs, its identity is kept", async () => {
        const report = await readiness({ host: PROD_HOST });
        const { run, program, postedIds } = await setup({ report, target: "prod" });
        // An older build creates the key under an id of its own, not the derived one.
        const theirs = submission("otherActor1", { module: AMC, orgUnit: OU, period: "2025" });
        expect(report.prepareCandidates).toContainEqual({ key: keyOf("2025"), scope: "current" });

        const result = await run({
            ...prodExecute,
            confirm: meanwhile(() => program.add(toTrackedEntity(theirs) as unknown as FakeEntity)),
        });

        expect(result.exitCode).toBe(1);
        expect(result.audit).toMatchObject({ attemptedCount: 1, failedCount: 1 });
        expect(program.requests.posts).toHaveLength(0);
        expect(postedIds()).toEqual([]);
        expect(holdersOf(program, "2025").map(item => item.id)).toEqual(["otherActor1"]);
        expect(program.entity(submissionEntityId(keyOf("2025")))).toBeUndefined();
    });

    it("another actor creates the key in the DataStore after the plan: ZERO create POSTs, no Tracker identity", async () => {
        const report = await readiness({ host: PROD_HOST });
        const { run, program, dataStore } = await setup({ report, target: "prod" });

        const result = await run({
            ...prodExecute,
            confirm: meanwhile(() =>
                dataStore.stored().push(submission("legacy00002", { module: AMC, orgUnit: OU, period: "2025" }))
            ),
        });

        expect(result.exitCode).toBe(1);
        expect(result.audit?.failures[0]?.error).toMatch(/LEGACY_MIGRATE_REQUIRED|DataStore/);
        expect(program.requests.posts).toHaveLength(0);
        expect(holdersOf(program, "2025")).toEqual([]);
        expect(dataStore.stored().map(item => item.id)).toEqual(["legacy00002"]);
    });

    it("the re-read fails or cannot be settled: ZERO create POSTs, the batch stops (fail closed)", async () => {
        const report = await readiness({ host: PROD_HOST });
        let failing = false;
        const { run, program } = await setup({
            report,
            target: "prod",
            program: { searchFails: () => failing },
        });

        const result = await run({ ...prodExecute, confirm: meanwhile(() => (failing = true)) });

        expect(result.exitCode).toBe(1);
        expect(result.audit).toMatchObject({ attemptedCount: 1, failedCount: 1 });
        expect(program.requests.posts).toHaveLength(0);
        expect(program.stored()).toEqual([]);
    });
});

describe("bulk prepare: the legacy freeze gate (cutover runbook)", () => {
    it("prints the gate before an --execute and says it cannot prove that no old browser can write", async () => {
        const { run, log } = await setup();

        await run({ ...execute, expectedCount: 1 });

        const printed = log.mock.calls.map(call => String(call[0])).join("\n");
        expect(printed).toMatch(/LEGACY FREEZE GATE/);
        expect(printed).toMatch(/cannot prove/);
        expect(printed).toMatch(/Gate step 5: run yarn submissions-readiness again/);
    });

    it("a readiness result that does not show legacy-only = 0 is refused for --execute (gate step 4), nothing is read or posted", async () => {
        const legacy = [{ id: "legacy00001", module: AMC, orgUnit: OU, period: "2019" }];
        const report = await readiness({ legacy });
        const { run, program } = await setup({ report, legacyRecords: legacy });

        expect(report.criteria?.c3LegacyOnly).toEqual([keyOf("2019")]);
        await expect(run({ ...execute, expectedCount: 1 })).rejects.toThrow(/legacy-only = 0/);
        expect(program.requests.searches).toHaveLength(0);
        expect(program.requests.posts).toHaveLength(0);
    });
});
