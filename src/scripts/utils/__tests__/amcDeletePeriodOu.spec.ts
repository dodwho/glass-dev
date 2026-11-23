import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { vi } from "vitest";
import {
    AMC_DELETE_OPERATION,
    AmcRecord,
    amcDeletePolicy,
    applyAmcBatch,
    checkAmcOwnership,
    checkAmcRequest,
    checkDeleted,
    DELETE_CHUNK,
    MAX_ORG_UNITS,
    MAX_PERIODS,
    planAmcDeletion,
    ReadRecord,
    TARGET_PROGRAM_IDS,
    TargetProgram,
} from "../amcDeletePeriodOu";
import { exitCodeFor, OperatorGuardError, OperatorRunRequest, runGuardedOperation } from "../operatorGuard";

const PREPROD_URL = "https://portal-uat.who.int/dhis2-indiv";
const PROD_URL = "https://extranet.who.int/dhis2-indiv";
const PREPROD_HOST = "portal-uat.who.int/dhis2-indiv";
const PROD_HOST = "extranet.who.int/dhis2-indiv";

const REGISTER = TARGET_PROGRAM_IDS[0] as string;
const CALCULATED = TARGET_PROGRAM_IDS[1] as string;
const RAW = TARGET_PROGRAM_IDS[2] as string;

const ARM_ID = "ouArmenia1";
const ESP_ID = "ouSpain001";

const programs: TargetProgram[] = [
    { id: REGISTER, name: "Product register", kind: "trackedEntities" },
    { id: CALCULATED, name: "Calculated consumption", kind: "events" },
    { id: RAW, name: "Raw consumption", kind: "events" },
];

type Records = Record<string, ReadRecord[]>;

/** records are keyed "<program>|<org unit id>|<period>". Counts how often each read is called. */
function fakeReader(records: Records = {}) {
    const read = () =>
        vi.fn(
            async (orgUnitId: string, period: string, programId: string): Promise<ReadRecord[]> =>
                records[`${programId}|${orgUnitId}|${period}`] ?? []
        );
    const reader = {
        resolvePrograms: vi.fn(async () => programs),
        orgUnitIdsByCode: vi.fn(async () => ({ ARM: ARM_ID, ESP: ESP_ID })),
        trackedEntities: read(),
        events: read(),
    };
    return reader;
}

function fakeWriter() {
    return {
        deleteTrackedEntities: vi.fn(async (_entities: { id: string; orgUnit: string }[]) => undefined),
        deleteEvents: vi.fn(async (_ids: string[]) => undefined),
    };
}

const ids = (prefix: string, count: number, orgUnit?: string): ReadRecord[] =>
    Array.from({ length: count }, (_, i) => ({ id: `${prefix}${i + 1}`, orgUnit }));

const request = { orgUnitCodes: ["ARM"], periods: ["2014"] };

/** ARM 2014: 3 tracked entities in the register, 2 calculated events. */
const armRecords: Records = {
    [`${REGISTER}|${ARM_ID}|2014`]: ids("tei", 3, ARM_ID),
    [`${CALCULATED}|${ARM_ID}|2014`]: ids("evt", 2, ARM_ID),
};

type CommandOutcome = { result?: Awaited<ReturnType<typeof runGuardedOperation>>; error?: unknown };

async function runCommand(options: {
    guard: OperatorRunRequest;
    actualUrl: string;
    reader?: ReturnType<typeof fakeReader>;
    writer?: ReturnType<typeof fakeWriter>;
    amcRequest?: typeof request;
    expectedCount?: number;
    maxRecords?: number;
    confirm?: (prompt: string) => Promise<string | undefined>;
    auditDir?: string;
    secrets?: string[];
}) {
    const reader = options.reader ?? fakeReader(armRecords);
    const writer = options.writer ?? fakeWriter();
    const lines: string[] = [];
    const confirm = vi.fn(options.confirm ?? (async () => undefined));
    const outcome = await runGuardedOperation({
        request: options.guard,
        actualUrl: options.actualUrl,
        buildPlan: () => planAmcDeletion(reader, options.amcRequest ?? request),
        policy: amcDeletePolicy({ expectedCount: options.expectedCount, maxRecords: options.maxRecords ?? 100 }),
        apply: applyAmcBatch(writer),
        confirm,
        secrets: options.secrets ?? [],
        auditDir: options.auditDir,
        log: line => lines.push(line),
    }).then<CommandOutcome, CommandOutcome>(
        result => ({ result }),
        (error: unknown) => ({ error })
    );
    return { reader, writer, lines, confirm, ...outcome };
}

const preprod: OperatorRunRequest = { target: "preprod", expectedHost: PREPROD_HOST };
const prod: OperatorRunRequest = { target: "prod", expectedHost: PROD_HOST };

describe("checkAmcRequest", () => {
    it("removes repeated codes and years", () => {
        expect(checkAmcRequest({ orgUnitCodes: ["ARM", "ARM", "ESP"], periods: ["2014", "2014"] })).toEqual({
            orgUnitCodes: ["ARM", "ESP"],
            periods: ["2014"],
        });
    });

    it.each([["2014-2015"], ["14"], ["abcd"], ["20145"], [" 2014"]])("refuses the period %j", period => {
        expect(() => checkAmcRequest({ orgUnitCodes: ["ARM"], periods: [period as string] })).toThrow(
            OperatorGuardError
        );
    });

    it("refuses no org unit and no period", () => {
        expect(() => checkAmcRequest({ orgUnitCodes: [], periods: ["2014"] })).toThrow(/org unit/);
        expect(() => checkAmcRequest({ orgUnitCodes: ["ARM"], periods: [] })).toThrow(/period/);
    });

    it("refuses more org units or years than one run may clear", () => {
        const codes = Array.from({ length: MAX_ORG_UNITS + 1 }, (_, i) => `C${i}`);
        const years = Array.from({ length: MAX_PERIODS + 1 }, (_, i) => `${2010 + i}`);
        expect(() => checkAmcRequest({ orgUnitCodes: codes, periods: ["2014"] })).toThrow(/org units is over/);
        expect(() => checkAmcRequest({ orgUnitCodes: ["ARM"], periods: years })).toThrow(/periods is over/);
        expect(() =>
            checkAmcRequest({ orgUnitCodes: codes.slice(0, MAX_ORG_UNITS), periods: years.slice(0, MAX_PERIODS) })
        ).not.toThrow();
    });
});

describe("planAmcDeletion", () => {
    it("lists the records of every resolved program, reading by the program's kind, and writes nothing", async () => {
        const reader = fakeReader(armRecords);
        const plan = await planAmcDeletion(reader, request);
        expect(plan.items.map(planned => planned.item.id)).toEqual(["tei1", "tei2", "tei3", "evt1", "evt2"]);
        expect(plan.scope).toMatchObject({
            orgUnits: "ARM",
            periods: "2014",
            programs: `3 of ${TARGET_PROGRAM_IDS.length}`,
            records: 5,
            trackedEntities: 3,
            events: 2,
        });
        expect(plan.operation).toBe(AMC_DELETE_OPERATION);
        expect(plan.concurrency).toBe(1);
        expect(reader.trackedEntities).toHaveBeenCalledTimes(1);
        expect(reader.events).toHaveBeenCalledTimes(2);
    });

    it("covers the cross product of org units and years, in order", async () => {
        const reader = fakeReader({
            [`${REGISTER}|${ARM_ID}|2014`]: ids("a14", 1, ARM_ID),
            [`${REGISTER}|${ARM_ID}|2015`]: ids("a15", 1, ARM_ID),
            [`${REGISTER}|${ESP_ID}|2014`]: ids("e14", 1, ESP_ID),
            [`${REGISTER}|${ESP_ID}|2015`]: ids("e15", 1, ESP_ID),
        });
        const plan = await planAmcDeletion(reader, { orgUnitCodes: ["ARM", "ESP"], periods: ["2014", "2015"] });
        expect(plan.items.map(planned => planned.item.id)).toEqual(["a141", "a151", "e141", "e151"]);
        expect(plan.items.every(planned => planned.ownership.owned)).toBe(true);
    });

    it("plans a tracked entity once when two programs return it", async () => {
        const reader = fakeReader({
            [`${REGISTER}|${ARM_ID}|2014`]: ids("tei", 2, ARM_ID),
            // the same tracked entity listed through a second tracker program
            [`${TARGET_PROGRAM_IDS[3]}|${ARM_ID}|2014`]: ids("tei", 2, ARM_ID),
        });
        reader.resolvePrograms.mockResolvedValue([
            ...programs,
            { id: TARGET_PROGRAM_IDS[3] as string, name: "APVD register", kind: "trackedEntities" },
        ]);
        const plan = await planAmcDeletion(reader, request);
        expect(plan.items.map(planned => planned.item.id)).toEqual(["tei1", "tei2"]);
    });

    it("plans a tracked entity once when it is enrolled in two of the named years", async () => {
        const reader = fakeReader({
            [`${REGISTER}|${ARM_ID}|2023`]: ids("tei", 2, ARM_ID),
            [`${REGISTER}|${ARM_ID}|2024`]: [...ids("tei", 2, ARM_ID), { id: "only2024", orgUnit: ARM_ID }],
        });
        const plan = await planAmcDeletion(reader, { orgUnitCodes: ["ARM"], periods: ["2023", "2024"] });
        expect(plan.items.map(planned => `${planned.item.id} ${planned.item.period}`)).toEqual([
            "tei1 2023",
            "tei2 2023",
            "only2024 2024",
        ]);
        expect(plan.scope.records).toBe(3);
    });

    it("reports target programs the instance does not have, and plans the rest", async () => {
        const warnings: string[] = [];
        await planAmcDeletion(fakeReader(armRecords), request, line => warnings.push(line));
        expect(warnings).toHaveLength(TARGET_PROGRAM_IDS.length - programs.length);
        expect(warnings[0]).toMatch(/does not exist on this instance/);
    });

    it("refuses an unknown org unit code, naming it, before reading any record", async () => {
        const reader = fakeReader(armRecords);
        await expect(planAmcDeletion(reader, { orgUnitCodes: ["ARM", "XXX"], periods: ["2014"] })).rejects.toThrow(
            /Unknown org unit code\(s\): XXX/
        );
        expect(reader.trackedEntities).not.toHaveBeenCalled();
        expect(reader.events).not.toHaveBeenCalled();
    });

    it("refuses a malformed request before any read", async () => {
        const reader = fakeReader();
        await expect(planAmcDeletion(reader, { orgUnitCodes: ["ARM"], periods: ["14"] })).rejects.toThrow(
            OperatorGuardError
        );
        expect(reader.resolvePrograms).not.toHaveBeenCalled();
    });

    it("gives patient-free labels: ids, codes, years and program names only", async () => {
        const plan = await planAmcDeletion(fakeReader(armRecords), request);
        expect(plan.items[0]?.label).toBe("ARM 2014 Product register: tracked entity tei1");
    });

    it("tells the operator that a tracked entity is deleted whole, not only its enrollment in the named year", async () => {
        const plan = await planAmcDeletion(fakeReader(armRecords), request);
        expect(plan.ownershipBasis).toContain("deleted WHOLE, with all its enrollments and events");
        expect(plan.ownershipBasis).toContain("including those in other years");
    });

    it("plans zero records for a country-year with nothing to delete", async () => {
        const plan = await planAmcDeletion(fakeReader(), request);
        expect(plan.items).toHaveLength(0);
        expect(plan.scope.records).toBe(0);
    });
});

describe("amcDeletePolicy", () => {
    it("allows one DELETE batch at a time and needs the dry run's count", () => {
        expect(amcDeletePolicy({ maxRecords: 100 })).toMatchObject({
            maxObjects: 100,
            maxConcurrency: 1,
            requireExpectedCount: true,
        });
    });
});

describe("checkAmcOwnership", () => {
    const owned: AmcRecord = {
        kind: "trackedEntities",
        id: "tei1",
        programId: REGISTER,
        programName: "Product register",
        orgUnitCode: "ARM",
        orgUnitId: ARM_ID,
        recordOrgUnit: ARM_ID,
        period: "2014",
    };

    it("accepts a record of a target program in the named org unit", () => {
        expect(checkAmcOwnership(owned)).toEqual({ owned: true });
    });

    it.each([
        ["a program outside the target list", { programId: "someOtherProg" }, /not an AMC target program/],
        ["an org unit the read did not report", { recordOrgUnit: undefined }, /did not say which org unit/],
        ["a record in another org unit", { recordOrgUnit: ESP_ID }, /not ouArmenia1/],
        ["a period that is not a year", { period: "2014-06" }, /4-digit year/],
    ])("refuses %s", (_name, change, reason) => {
        const result = checkAmcOwnership({ ...owned, ...change });
        expect(result.owned).toBe(false);
        expect(result.owned === false && result.reason).toMatch(reason);
    });
});

describe("the guarded command", () => {
    it("is a dry run without --execute: reads, writes nothing, writes an audit record, exits 0", async () => {
        const auditDir = fs.mkdtempSync(path.join(os.tmpdir(), "amc-audit-"));
        const { writer, result, lines, confirm } = await runCommand({
            guard: prod,
            actualUrl: PROD_URL,
            auditDir,
        });
        expect(writer.deleteTrackedEntities).not.toHaveBeenCalled();
        expect(writer.deleteEvents).not.toHaveBeenCalled();
        expect(confirm).not.toHaveBeenCalled();
        expect(result?.audit).toMatchObject({
            outcome: "DRY_RUN",
            plannedCount: 5,
            attemptedCount: 0,
            mode: "dry-run",
        });
        expect(exitCodeFor(result?.audit)).toBe(0);
        expect(lines.join("\n")).toContain("PROD delete-amc-data-for-period-ou 5");
        const saved = JSON.parse(fs.readFileSync(result?.auditPath as string, "utf8"));
        expect(saved).toMatchObject({ outcome: "DRY_RUN", target: "prod", host: PROD_HOST });
        fs.rmSync(auditDir, { recursive: true });
    });

    it("exits 0 for a dry run that --execute would accept", async () => {
        const { result } = await runCommand({ guard: preprod, actualUrl: PREPROD_URL, expectedCount: 5 });
        expect(result?.audit.reason).toBeUndefined();
        expect(exitCodeFor(result?.audit)).toBe(0);
    });

    it("refuses before any DHIS2 read when the target is missing, wrong or not the configured URL", async () => {
        for (const [guard, actualUrl] of [
            [{ expectedHost: PREPROD_HOST, execute: true }, PREPROD_URL],
            [{ target: "preprod", execute: true }, PREPROD_URL],
            [{ target: "preprod", expectedHost: PROD_HOST, execute: true }, PREPROD_URL],
            [{ target: "preprod", expectedHost: PREPROD_HOST, execute: true }, PROD_URL],
            [{ target: "prod", expectedHost: PROD_HOST, execute: true }, PREPROD_URL],
            [{ target: "dev", expectedHost: PROD_HOST, execute: true }, PROD_URL],
        ] as [OperatorRunRequest, string][]) {
            const { reader, writer, error } = await runCommand({ guard, actualUrl, expectedCount: 5 });
            expect(error).toBeInstanceOf(OperatorGuardError);
            expect(exitCodeFor(error)).toBe(2);
            expect(reader.resolvePrograms).not.toHaveBeenCalled();
            expect(writer.deleteTrackedEntities).not.toHaveBeenCalled();
            expect(writer.deleteEvents).not.toHaveBeenCalled();
        }
    });

    it("on PREPROD with --execute deletes exactly the planned records, no typed phrase needed", async () => {
        const { writer, result, confirm } = await runCommand({
            guard: { ...preprod, execute: true },
            actualUrl: PREPROD_URL,
            expectedCount: 5,
        });
        expect(confirm).not.toHaveBeenCalled();
        expect(writer.deleteTrackedEntities).toHaveBeenCalledWith([
            { id: "tei1", orgUnit: ARM_ID },
            { id: "tei2", orgUnit: ARM_ID },
            { id: "tei3", orgUnit: ARM_ID },
        ]);
        expect(writer.deleteEvents).toHaveBeenCalledWith(["evt1", "evt2"]);
        expect(result?.audit).toMatchObject({ outcome: "SUCCEEDED", succeededCount: 5, failedCount: 0 });
        expect(exitCodeFor(result?.audit)).toBe(0);
    });

    it("refuses --execute without the expected count, or with a count that is not the plan's", async () => {
        for (const expectedCount of [undefined, 4, 6, 0]) {
            const { writer, result } = await runCommand({
                guard: { ...preprod, execute: true },
                actualUrl: PREPROD_URL,
                expectedCount,
            });
            expect(result?.audit.outcome).toBe("REFUSED");
            expect(exitCodeFor(result?.audit)).toBe(2);
            expect(writer.deleteTrackedEntities).not.toHaveBeenCalled();
            expect(writer.deleteEvents).not.toHaveBeenCalled();
        }
    });

    it("refuses a plan over --max-records", async () => {
        const { writer, result } = await runCommand({
            guard: { ...preprod, execute: true },
            actualUrl: PREPROD_URL,
            expectedCount: 5,
            maxRecords: 4,
        });
        expect(result?.audit).toMatchObject({ outcome: "REFUSED" });
        expect(result?.audit.reason).toMatch(/over this command's limit of 4/);
        expect(writer.deleteEvents).not.toHaveBeenCalled();
    });

    it("refuses when DHIS2 reports a record in another org unit than the one named, and deletes nothing", async () => {
        const reader = fakeReader({
            [`${REGISTER}|${ARM_ID}|2014`]: [...ids("tei", 2, ARM_ID), { id: "stray", orgUnit: ESP_ID }],
        });
        const { writer, result } = await runCommand({
            guard: { ...preprod, execute: true },
            actualUrl: PREPROD_URL,
            reader,
            expectedCount: 3,
        });
        expect(result?.audit.outcome).toBe("REFUSED");
        expect(result?.audit.reason).toMatch(/failed the GLASS ownership check.*stray.*ouSpain001/);
        expect(writer.deleteTrackedEntities).not.toHaveBeenCalled();
    });

    it("refuses when the read does not say where a record is", async () => {
        const reader = fakeReader({ [`${REGISTER}|${ARM_ID}|2014`]: [{ id: "tei1" }] });
        const { writer, result } = await runCommand({
            guard: { ...preprod, execute: true },
            actualUrl: PREPROD_URL,
            reader,
            expectedCount: 1,
        });
        expect(result?.audit.outcome).toBe("REFUSED");
        expect(writer.deleteTrackedEntities).not.toHaveBeenCalled();
    });

    it("does nothing, and writes nothing, for a plan with no records", async () => {
        const { writer, result } = await runCommand({
            guard: { ...preprod, execute: true },
            actualUrl: PREPROD_URL,
            reader: fakeReader(),
            expectedCount: 0,
        });
        // zero records is a clean plan: nothing attempted, nothing written
        expect(result?.audit).toMatchObject({ plannedCount: 0, attemptedCount: 0 });
        expect(writer.deleteTrackedEntities).not.toHaveBeenCalled();
        expect(writer.deleteEvents).not.toHaveBeenCalled();
    });

    describe("on PROD", () => {
        const execute = { ...prod, execute: true };

        it("refuses without a terminal, deleting nothing", async () => {
            const { writer, result } = await runCommand({
                guard: execute,
                actualUrl: PROD_URL,
                expectedCount: 5,
                confirm: async () => undefined,
            });
            expect(result?.audit.outcome).toBe("REFUSED");
            expect(result?.audit.reason).toMatch(/typed confirmation at a terminal/);
            expect(writer.deleteTrackedEntities).not.toHaveBeenCalled();
            expect(writer.deleteEvents).not.toHaveBeenCalled();
        });

        it.each([
            "yes",
            "y",
            "PROD",
            "prod delete-amc-data-for-period-ou 5",
            "PROD delete-amc-data-for-period-ou 4",
            "",
        ])("refuses the answer %j", async answer => {
            const { writer, result } = await runCommand({
                guard: execute,
                actualUrl: PROD_URL,
                expectedCount: 5,
                confirm: async () => answer,
            });
            expect(result?.audit.outcome).toBe("REFUSED");
            expect(writer.deleteTrackedEntities).not.toHaveBeenCalled();
            expect(writer.deleteEvents).not.toHaveBeenCalled();
        });

        it("deletes after the exact phrase naming the target, the operation and the record count", async () => {
            const { writer, result, confirm } = await runCommand({
                guard: execute,
                actualUrl: PROD_URL,
                expectedCount: 5,
                confirm: async () => "PROD delete-amc-data-for-period-ou 5",
            });
            expect(confirm).toHaveBeenCalledTimes(1);
            expect(result?.audit).toMatchObject({ outcome: "SUCCEEDED", target: "prod", succeededCount: 5 });
            expect(writer.deleteEvents).toHaveBeenCalledTimes(1);
        });

        it("asks nothing and deletes nothing when the count or the limit already refuses the plan", async () => {
            const { confirm, writer } = await runCommand({
                guard: execute,
                actualUrl: PROD_URL,
                expectedCount: 4,
                confirm: async () => "PROD delete-amc-data-for-period-ou 5",
            });
            expect(confirm).not.toHaveBeenCalled();
            expect(writer.deleteEvents).not.toHaveBeenCalled();
        });
    });

    describe("batches and failure", () => {
        const bigRecords: Records = {
            [`${REGISTER}|${ARM_ID}|2014`]: ids("tei", 150, ARM_ID),
            [`${CALCULATED}|${ARM_ID}|2014`]: ids("evt", 120, ARM_ID),
        };

        it("deletes in batches of 100; a batch that spans both kinds makes one call per kind", async () => {
            const { writer, result } = await runCommand({
                guard: { ...preprod, execute: true },
                actualUrl: PREPROD_URL,
                reader: fakeReader(bigRecords),
                writer: fakeWriter(),
                expectedCount: 270,
                maxRecords: 1000,
            });
            const teiCalls = writer.deleteTrackedEntities.mock.calls.map(call => call[0].length);
            const eventCalls = writer.deleteEvents.mock.calls.map(call => call[0].length);
            // 270 records, batch 1 = tei1-100, batch 2 = tei101-150 + evt1-50, batch 3 = evt51-120
            expect(DELETE_CHUNK).toBe(100);
            expect(teiCalls).toEqual([100, 50]);
            expect(eventCalls).toEqual([50, 70]);
            expect(result?.audit).toMatchObject({ outcome: "SUCCEEDED", succeededCount: 270 });
        });

        it("stops at the first failed batch, counts the batch as failed, the rest as skipped, and exits 1", async () => {
            const writer = fakeWriter();
            writer.deleteTrackedEntities.mockRejectedValueOnce(
                new Error("trackedEntities: the delete job ended with ERROR")
            );
            const { result } = await runCommand({
                guard: { ...preprod, execute: true },
                actualUrl: PREPROD_URL,
                reader: fakeReader(bigRecords),
                writer,
                expectedCount: 270,
                maxRecords: 1000,
            });
            expect(result?.audit).toMatchObject({
                outcome: "FAILED",
                attemptedCount: 100,
                failedCount: 100,
                succeededCount: 0,
                skippedCount: 170,
            });
            expect(result?.audit.failures[0]?.error).toMatch(/ended with ERROR/);
            expect(exitCodeFor(result?.audit)).toBe(1);
            expect(writer.deleteTrackedEntities).toHaveBeenCalledTimes(1);
            expect(writer.deleteEvents).not.toHaveBeenCalled();
        });
    });

    it("keeps secrets out of the printed output and the audit record, also when a failure message carries one", async () => {
        const auditDir = fs.mkdtempSync(path.join(os.tmpdir(), "amc-audit-"));
        const writer = fakeWriter();
        writer.deleteEvents.mockRejectedValueOnce(
            new Error("POST failed: Authorization ApiToken d2pat_SECRET123 hunter2")
        );
        const { result, lines } = await runCommand({
            guard: { ...preprod, execute: true },
            actualUrl: PREPROD_URL,
            reader: fakeReader({ [`${CALCULATED}|${ARM_ID}|2014`]: ids("evt", 1, ARM_ID) }),
            writer,
            expectedCount: 1,
            auditDir,
            secrets: ["hunter2"],
        });
        const everything = lines.join("\n") + fs.readFileSync(result?.auditPath as string, "utf8");
        expect(everything).not.toMatch(/d2pat_SECRET123|hunter2/);
        expect(everything).toContain("[redacted]");
        fs.rmSync(auditDir, { recursive: true });
    });
});

describe("checkDeleted (read-back)", () => {
    it("confirms the delete when none of the deleted records can be read", async () => {
        const deleted = await planAmcDeletion(fakeReader(armRecords), request);
        expect(await checkDeleted(fakeReader(), request, deleted)).toBeUndefined();
    });

    it("names how many deleted records can still be read", async () => {
        const deleted = await planAmcDeletion(fakeReader(armRecords), request);
        const problem = await checkDeleted(
            fakeReader({ [`${CALCULATED}|${ARM_ID}|2014`]: ids("evt", 2, ARM_ID) }),
            request,
            deleted
        );
        expect(problem).toMatch(/^2 of the 5 deleted records can still be read, e\.g\. ARM 2014 Calculated/);
    });

    it("does not count records that appeared after the plan was read (a new upload)", async () => {
        const deleted = await planAmcDeletion(fakeReader(armRecords), request);
        const newUpload = fakeReader({ [`${REGISTER}|${ARM_ID}|2014`]: ids("new", 4, ARM_ID) });
        expect(await checkDeleted(newUpload, request, deleted)).toBeUndefined();
    });

    it("tells a tracked entity and an event with the same id apart", async () => {
        const deleted = await planAmcDeletion(
            fakeReader({ [`${REGISTER}|${ARM_ID}|2014`]: [{ id: "same", orgUnit: ARM_ID }] }),
            request
        );
        const eventLeft = fakeReader({ [`${CALCULATED}|${ARM_ID}|2014`]: [{ id: "same", orgUnit: ARM_ID }] });
        expect(await checkDeleted(eventLeft, request, deleted)).toBeUndefined();
    });
});

describe("the guarded command's read-back", () => {
    async function runWithReadBack(after: ReturnType<typeof fakeReader> | (() => Promise<never>)) {
        const auditDir = fs.mkdtempSync(path.join(os.tmpdir(), "amc-audit-"));
        const before = fakeReader(armRecords);
        const verify = vi.fn(async (plan: Parameters<typeof checkDeleted>[2]) =>
            typeof after === "function" ? after() : checkDeleted(after, request, plan)
        );
        const result = await runGuardedOperation({
            request: { ...preprod, execute: true },
            actualUrl: PREPROD_URL,
            buildPlan: () => planAmcDeletion(before, request),
            policy: amcDeletePolicy({ expectedCount: 5, maxRecords: 100 }),
            apply: applyAmcBatch(fakeWriter()),
            verify,
            confirm: async () => undefined,
            secrets: ["hunter2"],
            auditDir,
            log: () => undefined,
        });
        const saved = JSON.parse(fs.readFileSync(result.auditPath as string, "utf8"));
        fs.rmSync(auditDir, { recursive: true });
        return { audit: result.audit, saved, verify };
    }

    it("keeps SUCCEEDED and exit 0 when nothing deleted can be read", async () => {
        const { audit, saved } = await runWithReadBack(fakeReader());
        expect(audit.outcome).toBe("SUCCEEDED");
        expect(saved.outcome).toBe("SUCCEEDED");
        expect(exitCodeFor(audit)).toBe(0);
    });

    it("records FAILED with the reason in the audit file, and exits 1, when deleted records survive", async () => {
        const { audit, saved } = await runWithReadBack(fakeReader(armRecords));
        expect(audit).toMatchObject({ outcome: "FAILED", succeededCount: 5, failedCount: 0 });
        expect(saved.reason).toMatch(/^read-back: 5 of the 5 deleted records can still be read/);
        expect(exitCodeFor(audit)).toBe(1);
    });

    it("records FAILED when the read-back itself fails, without the secret in its message", async () => {
        const { audit, saved } = await runWithReadBack(async () => {
            throw new Error("GET failed for hunter2");
        });
        expect(audit.outcome).toBe("FAILED");
        expect(saved.reason).toBe("read-back: could not be done: GET failed for [redacted]");
        expect(exitCodeFor(audit)).toBe(1);
    });
});
