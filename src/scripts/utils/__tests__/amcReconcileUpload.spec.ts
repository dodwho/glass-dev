import { vi } from "vitest";
import { GlassUploads } from "../../../domain/entities/GlassUploads";
import { AmcDeleteReader, ReadRecord, TARGET_PROGRAM_IDS, TargetProgram } from "../amcDeletePeriodOu";
import {
    AMC_RECONCILE_OPERATION,
    checkFlagsSet,
    hasUnfinishedImportJob,
    getReconcileRefusal,
    getUnresolvedFlags,
    planUploadReconcile,
    reconcilePolicy,
} from "../amcReconcileUpload";
import { exitCodeFor, OperatorGuardError, runGuardedOperation } from "../operatorGuard";

const REGISTER = TARGET_PROGRAM_IDS[0] as string;
const CALCULATED = TARGET_PROGRAM_IDS[1] as string;
const RAW = TARGET_PROGRAM_IDS[2] as string;
const ARM_ID = "ouArmenia1";

const programs: TargetProgram[] = [
    { id: REGISTER, name: "Product register", kind: "trackedEntities" },
    { id: CALCULATED, name: "Calculated consumption", kind: "events" },
    { id: RAW, name: "Raw consumption", kind: "events" },
];

const noJobs = async () => ({});

const upload = (overrides: Partial<GlassUploads> = {}): GlassUploads =>
    ({
        id: "upl0000001",
        status: "UPLOADED",
        module: "amcModule1",
        orgUnit: ARM_ID,
        period: "2024",
        uploadDate: "2026-12-01T10:00:00.000Z",
        eventListFileId: "list000001",
        ...overrides,
    } as GlassUploads);

function fakeReader(options: { records?: Record<string, ReadRecord[]>; programs?: TargetProgram[] } = {}) {
    const read = () =>
        vi.fn(
            async (orgUnitId: string, period: string, programId: string): Promise<ReadRecord[]> =>
                (options.records ?? {})[`${programId}|${orgUnitId}|${period}`] ?? []
        );
    const reader: AmcDeleteReader = {
        resolvePrograms: vi.fn(async (ids: string[]) =>
            (options.programs ?? programs).filter(program => ids.includes(program.id))
        ),
        orgUnitIdsByCode: vi.fn(async () => ({ ARM: ARM_ID })),
        trackedEntities: read(),
        events: read(),
    };
    return reader;
}

describe("getReconcileRefusal", () => {
    it("accepts an AMC upload at UPLOADED with an unresolved list", () => {
        expect(getReconcileRefusal(upload(), "AMC")).toBeUndefined();
    });

    it("refuses a module other than AMC, an unknown module, and any status but UPLOADED", () => {
        expect(getReconcileRefusal(upload(), "AMR - Individual")).toMatch(/not an AMC upload/);
        expect(getReconcileRefusal(upload(), undefined)).toMatch(/not an AMC upload/);
        for (const status of ["IMPORTED", "VALIDATED", "COMPLETED"] as const) {
            expect(getReconcileRefusal(upload({ status }), "AMC")).toMatch(/not UPLOADED/);
        }
    });

    it("refuses an upload with no unresolved list, a bad period or no org unit", () => {
        expect(getReconcileRefusal(upload({ eventListFileId: undefined }), "AMC")).toMatch(/nothing to mark/);
        expect(getReconcileRefusal(upload({ eventListDataDeleted: true }), "AMC")).toMatch(/nothing to mark/);
        expect(getReconcileRefusal(upload({ period: "2024-Q1" }), "AMC")).toMatch(/4-digit year/);
        expect(getReconcileRefusal(upload({ orgUnit: "" }), "AMC")).toMatch(/no org unit/);
    });

    it("lists the lists that are saved and not yet marked", () => {
        expect(getUnresolvedFlags(upload({ calculatedEventListFileId: "calc000001" }))).toEqual([
            "eventListDataDeleted",
            "calculatedEventListDataDeleted",
        ]);
        expect(
            getUnresolvedFlags(upload({ calculatedEventListFileId: "calc000001", eventListDataDeleted: true }))
        ).toEqual(["calculatedEventListDataDeleted"]);
    });
});

describe("import jobs", () => {
    it("reads only completed jobs (newest notification first) as finished; any other shape as unfinished", () => {
        expect(hasUnfinishedImportJob({})).toBe(false);
        expect(hasUnfinishedImportJob({ job1: [{ completed: true }, { completed: false }] })).toBe(false);
        expect(hasUnfinishedImportJob({ job1: [{ completed: false }] })).toBe(true);
        expect(hasUnfinishedImportJob({ job1: [] })).toBe(true);
        expect(hasUnfinishedImportJob(undefined)).toBe(true);
        expect(hasUnfinishedImportJob([])).toBe(true);
    });

    it("refuses an upload less than 3 hours old or with an unreadable date, before reading DHIS2", async () => {
        const reader = fakeReader();
        const now = new Date("2026-12-01T12:00:00.000Z");
        for (const uploadDate of ["2026-12-01T10:00:01.000Z", "", "not a date"]) {
            await expect(
                planUploadReconcile({
                    upload: upload({ uploadDate }),
                    moduleName: "AMC",
                    reader,
                    readImportJobs: noJobs,
                    now,
                })
            ).rejects.toThrow(/less than 3 hours ago/);
        }
        expect(reader.resolvePrograms).not.toHaveBeenCalled();
    });

    it("refuses while a tracker import job is unfinished or cannot be read, before reading any record", async () => {
        const reader = fakeReader();
        for (const jobs of [{ job1: [{ completed: false }] }, undefined]) {
            await expect(
                planUploadReconcile({
                    upload: upload(),
                    moduleName: "AMC",
                    reader,
                    readImportJobs: async () => jobs,
                })
            ).rejects.toThrow(/tracker import job is not finished/);
        }
        expect(reader.trackedEntities).not.toHaveBeenCalled();
        expect(reader.events).not.toHaveBeenCalled();
    });
});

describe("planUploadReconcile", () => {
    it("plans one flag per unresolved list when no AMC record of the country and year is left", async () => {
        const reader = fakeReader();
        const plan = await planUploadReconcile({
            upload: upload({ calculatedEventListFileId: "calc000001" }),
            moduleName: "AMC",
            reader,
            readImportJobs: noJobs,
        });
        expect(plan.operation).toBe(AMC_RECONCILE_OPERATION);
        expect(plan.items.map(planned => planned.item)).toEqual([
            { uploadId: "upl0000001", flag: "eventListDataDeleted", orgUnitCode: "ARM", period: "2024" },
            { uploadId: "upl0000001", flag: "calculatedEventListDataDeleted", orgUnitCode: "ARM", period: "2024" },
        ]);
        expect(plan.items.every(planned => planned.ownership.owned)).toBe(true);
        expect(plan.scope).toMatchObject({ amcRecordsFound: 0, flags: 2 });
    });

    it("refuses, naming the next step, when a record of that country and year is still in DHIS2", async () => {
        const reader = fakeReader({
            records: { [`${REGISTER}|${ARM_ID}|2024`]: [{ id: "te000000001", orgUnit: ARM_ID }] },
        });
        const error = await planUploadReconcile({
            upload: upload(),
            moduleName: "AMC",
            reader,
            readImportJobs: noJobs,
        }).catch(e => e);
        expect(error).toBeInstanceOf(OperatorGuardError);
        expect(error.message).toMatch(/1 AMC record\(s\) of ARM 2024 are still in DHIS2/);
        expect(error.message).toMatch(/NOT marked/);
        expect(error.message).toMatch(/amc_delete_data_for_period_ou\.ts/);
    });

    it("reads nothing from DHIS2 when the upload is not eligible", async () => {
        const reader = fakeReader();
        await expect(
            planUploadReconcile({
                upload: upload({ status: "IMPORTED" }),
                moduleName: "AMC",
                reader,
                readImportJobs: noJobs,
            })
        ).rejects.toBeInstanceOf(OperatorGuardError);
        expect(reader.resolvePrograms).not.toHaveBeenCalled();
        expect(reader.trackedEntities).not.toHaveBeenCalled();
        expect(reader.events).not.toHaveBeenCalled();
    });

    it("refuses when a core AMC program is missing: 'none left' could not be shown", async () => {
        const reader = fakeReader({ programs: programs.slice(0, 2) });
        await expect(
            planUploadReconcile({ upload: upload(), moduleName: "AMC", reader, readImportJobs: noJobs })
        ).rejects.toThrow(/do not exist on this instance/);
        expect(reader.trackedEntities).not.toHaveBeenCalled();
    });

    it("refuses an org unit that is not a country on the instance", async () => {
        const reader = fakeReader();
        await expect(
            planUploadReconcile({
                upload: upload({ orgUnit: "ouUnknown01" }),
                moduleName: "AMC",
                reader,
                readImportJobs: noJobs,
            })
        ).rejects.toThrow(/not a country on this instance/);
    });
});

describe("guarded run", () => {
    const PREPROD_URL = "https://portal-uat.who.int/dhis2-indiv";
    const request = { target: "preprod", expectedHost: "portal-uat.who.int/dhis2-indiv" };

    const run = (params: {
        execute: boolean;
        expectedCount?: number;
        records?: Record<string, ReadRecord[]>;
        apply: (change: { flag: string }) => Promise<void>;
        read?: () => Promise<GlassUploads>;
    }) =>
        runGuardedOperation({
            request: { ...request, execute: params.execute },
            actualUrl: PREPROD_URL,
            buildPlan: () =>
                planUploadReconcile({
                    upload: upload(),
                    moduleName: "AMC",
                    reader: fakeReader({ records: params.records }),
                    readImportJobs: noJobs,
                }),
            policy: reconcilePolicy({ expectedCount: params.expectedCount }),
            apply: params.apply,
            verify: plan => checkFlagsSet(params.read ?? (async () => upload({ eventListDataDeleted: true })), plan),
            confirm: async () => undefined,
            secrets: [],
            auditDir: undefined,
            log: () => undefined,
        });

    it("a dry run writes nothing", async () => {
        const apply = vi.fn(async () => undefined);
        const { audit } = await run({ execute: false, apply });
        expect(audit.outcome).toBe("DRY_RUN");
        expect(apply).not.toHaveBeenCalled();
    });

    it("--execute needs the count from the dry run", async () => {
        const apply = vi.fn(async () => undefined);
        const { audit } = await run({ execute: true, apply });
        expect(audit.outcome).toBe("REFUSED");
        expect(apply).not.toHaveBeenCalled();
    });

    it("--execute with the count sets the flag once and confirms it by reading the upload again", async () => {
        const apply = vi.fn(async () => undefined);
        const { audit } = await run({ execute: true, expectedCount: 1, apply });
        expect(audit.outcome).toBe("SUCCEEDED");
        expect(apply).toHaveBeenCalledTimes(1);
        expect(apply).toHaveBeenCalledWith(expect.objectContaining({ flag: "eventListDataDeleted" }));
        expect(exitCodeFor(audit)).toBe(0);
    });

    it("fails the run when the read-back does not show the flag", async () => {
        const { audit } = await run({
            execute: true,
            expectedCount: 1,
            apply: async () => undefined,
            read: async () => upload(),
        });
        expect(audit.outcome).toBe("FAILED");
        expect(audit.reason).toMatch(/still has eventListDataDeleted unset/);
    });

    it("never writes when a record is still in DHIS2: the plan itself is refused, in a dry run and with --execute", async () => {
        const apply = vi.fn(async () => undefined);
        const records = { [`${RAW}|${ARM_ID}|2024`]: [{ id: "ev000000001", orgUnit: ARM_ID }] };
        await expect(run({ execute: false, records, apply })).rejects.toBeInstanceOf(OperatorGuardError);
        await expect(run({ execute: true, expectedCount: 1, records, apply })).rejects.toBeInstanceOf(
            OperatorGuardError
        );
        expect(apply).not.toHaveBeenCalled();
    });
});
