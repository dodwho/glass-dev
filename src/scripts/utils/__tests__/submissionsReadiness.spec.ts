import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { vi } from "vitest";
import { Future } from "../../../domain/entities/Future";
import { GlassModule } from "../../../domain/entities/GlassModule";
import { GlassDataSubmissionProgramRepository } from "../../../data/repositories/GlassDataSubmissionProgramRepository";
import { dataSubmissionKey } from "../../../data/repositories/utils/dataSubmissionsProgram";
import { submissionEntityId } from "../../../data/repositories/utils/submissionId";
import { fakeProgram } from "../../../data/repositories/__tests__/fakeSubmissionsProgram";
import { submission } from "../../../data/repositories/__tests__/glassDataSubmissionsContract";
import { OperatorGuardError } from "../operatorGuard";
import {
    buildUniverse,
    checkUploadLinks,
    classifyKeys,
    compareUploadLinks,
    evaluateReadiness,
    gateUploadLinks,
    indexOfLegacy,
    indexOfReady,
    keysCsv,
    LegacyRecord,
    legacyMark,
    linkSnapshot,
    LinkSnapshot,
    parseAcceptedBrokenLinks,
    parseAcceptedMissing,
    ReadinessInputError,
    ReadState,
    summaryText,
    UploadRecord,
} from "../submissionsReadiness";
import { buildReadinessReaders, legacyRecordsOf, readLegacyRecords } from "../submissionsReadinessReaders";
import { ReadinessReaders, runReadiness } from "../submissionsReadinessRun";

const PREPROD_URL = "https://portal-uat.who.int/dhis2-indiv";
const PREPROD_HOST = "portal-uat.who.int/dhis2-indiv";
const NOW = new Date("2026-12-07T12:00:00.000Z");
const AMC = "amcModuleId1";
const OU = "ouArmenia01";
const OU2 = "ouBelgium01";

const modules = [
    { id: AMC, name: "AMC", dataSubmissionPeriod: "YEARLY", startPeriod: 2024 },
    { id: "earModuleId1", name: "EAR", dataSubmissionPeriod: "YEARLY", startPeriod: 2022 },
    { id: "quarterMod1", name: "AMR", dataSubmissionPeriod: "QUARTERLY" },
] as unknown as GlassModule[];

const asOfs = [{ date: "2026-12-20", asOf: { year: 2026, month: 12 } }];
const keyOf = (period: string, orgUnit = OU, module = AMC) => dataSubmissionKey({ module, orgUnit, period });
const stored = (period: string, orgUnit = OU, id = submissionEntityId(keyOf(period, orgUnit))) =>
    submission(id, { module: AMC, orgUnit, period });

/** The universe of one yearly module and one country: 2025 (open, current) and 2024 (older). */
const universeOf = (...orgUnits: string[]) =>
    buildUniverse(
        modules.filter(item => item.name === "AMC"),
        orgUnits.map(orgUnit => ({ orgUnit, module: AMC })),
        asOfs
    );

async function snapshotOf(submissions: ReturnType<typeof stored>[], options: Parameters<typeof fakeProgram>[1] = {}) {
    const program = fakeProgram(submissions, options);
    const repository = new GlassDataSubmissionProgramRepository(program.api, {} as never, [0, 0]);
    return { program, snapshot: await repository.readSnapshot().toPromise(), repository };
}

const complete = (names: ReadState["name"][]): ReadState[] => names.map(name => ({ name, status: "complete" }));
const ALL_READS = complete([
    "modules",
    "enrolments",
    "tracker (start)",
    "legacy (start)",
    "uploads",
    "tracker (end)",
    "legacy (end)",
]);

async function evaluate(
    options: {
        submissions?: ReturnType<typeof stored>[];
        legacy?: LegacyRecord[];
        uploads?: UploadRecord[];
        accepted?: string[];
        reads?: ReadState[];
        orgUnits?: string[];
        marks?: Partial<Record<"trackerStart" | "trackerEnd" | "legacyStart" | "legacyEnd", string>>;
        program?: Parameters<typeof fakeProgram>[1];
    } = {}
) {
    const { snapshot } = await snapshotOf(options.submissions ?? [], options.program);
    const legacy = options.legacy ?? [];
    return evaluateReadiness({
        host: PREPROD_HOST,
        takenAt: NOW,
        asOfs: ["2026-12-20"],
        reads: options.reads ?? ALL_READS,
        marks: {
            trackerStart: snapshot.mark,
            trackerEnd: snapshot.mark,
            legacyStart: legacyMark(legacy),
            legacyEnd: legacyMark(legacy),
            ...options.marks,
        },
        universe: universeOf(...(options.orgUnits ?? [OU])),
        snapshot,
        legacy,
        uploads: options.uploads ?? [],
        acceptedMissing: options.accepted ?? [],
    });
}

const bothReady = [stored("2025"), stored("2024")];

describe("readiness: the universe is built from the app's own History rules", () => {
    it("yearly module: the open period is current, older periods are not; EAR has none", () => {
        const universe = buildUniverse(
            modules,
            [
                { orgUnit: OU, module: AMC },
                { orgUnit: OU, module: "earModuleId1" },
            ],
            asOfs
        );

        expect(universe.map(item => [item.period, item.current])).toEqual([
            ["2025", true],
            ["2024", false],
        ]);
        expect(universe.map(item => item.key)).toEqual([keyOf("2025"), keyOf("2024")]);
    });

    it("quarterly module: the previous quarter is the open period", () => {
        const universe = buildUniverse(modules, [{ orgUnit: OU, module: "quarterMod1" }], asOfs);

        expect(universe.filter(item => item.current).map(item => item.period)).toEqual(["2026Q3"]);
        expect(universe.length).toBeGreaterThan(20);
    });

    it("two as-of dates: a key that is current on the later date is current, and lists both dates", () => {
        const universe = buildUniverse(
            modules,
            [{ orgUnit: OU, module: AMC }],
            [asOfs[0] as typeof asOfs[0], { date: "2027-01-01", asOf: { year: 2027, month: 1 } }]
        );

        expect(universe.map(item => item.period)).toEqual(["2026", "2025", "2024"]);
        expect(universe.find(item => item.period === "2026")).toMatchObject({ current: true, asOfs: ["2027-01-01"] });
        expect(universe.find(item => item.period === "2025")).toMatchObject({ asOfs: ["2026-12-20", "2027-01-01"] });
    });
});

describe("readiness: only the open period is current (owner decision 2); a later period never blocks", () => {
    const populating = [
        { id: AMC, name: "AMC", dataSubmissionPeriod: "YEARLY", startPeriod: 2024, populateCurrentYearInHistory: true },
    ] as unknown as GlassModule[];
    const at = (date: string) => {
        const [year, month] = date.split("-").map(Number) as [number, number];
        return { date, asOf: { year, month } };
    };
    const periods = (universe: ReturnType<typeof buildUniverse>) =>
        universe.map(item => [item.period, item.current ? "current" : item.future ? "future" : "history"]);

    it("on 20 Dec 2026 a module that shows the running year: 2025 is current, 2026 is future, 2024 history", () => {
        const universe = buildUniverse(populating, [{ orgUnit: OU, module: AMC }], [at("2026-12-20")]);

        expect(periods(universe)).toEqual([
            ["2026", "future"],
            ["2025", "current"],
            ["2024", "history"],
        ]);
    });

    it("rollover boundary: 31 Dec 2026 and 1 Jan 2027 together make 2025 and 2026 current, 2027 future", () => {
        const universe = buildUniverse(
            populating,
            [{ orgUnit: OU, module: AMC }],
            [at("2026-12-31"), at("2027-01-01")]
        );

        expect(periods(universe)).toEqual([
            ["2027", "future"],
            ["2026", "current"],
            ["2025", "current"],
            ["2024", "history"],
        ]);
    });

    it("the order of the as-of dates does not matter", () => {
        const one = buildUniverse(populating, [{ orgUnit: OU, module: AMC }], [at("2026-12-31"), at("2027-01-01")]);
        const two = buildUniverse(populating, [{ orgUnit: OU, module: AMC }], [at("2027-01-01"), at("2026-12-31")]);

        expect(periods(two)).toEqual(periods(one));
    });

    it("quarterly rollover: 31 Dec 2026 opens 2026Q3, 1 Jan 2027 opens 2026Q4; nothing is future", () => {
        const quarterly = (date: string) =>
            buildUniverse(modules, [{ orgUnit: OU, module: "quarterMod1" }], [at(date)]).filter(item => item.current);

        expect(quarterly("2026-12-31").map(item => item.period)).toEqual(["2026Q3"]);
        expect(quarterly("2027-01-01").map(item => item.period)).toEqual(["2026Q4"]);
        expect(
            buildUniverse(modules, [{ orgUnit: OU, module: "quarterMod1" }], [at("2027-01-01")]).some(
                item => item.future
            )
        ).toBe(false);
    });

    async function judge(asOfDates: string[], accepted: string[] = []) {
        const { snapshot } = await snapshotOf([]);
        return evaluateReadiness({
            host: PREPROD_HOST,
            takenAt: NOW,
            asOfs: asOfDates,
            reads: ALL_READS,
            marks: {
                trackerStart: snapshot.mark,
                trackerEnd: snapshot.mark,
                legacyStart: legacyMark([]),
                legacyEnd: legacyMark([]),
            },
            universe: buildUniverse(populating, [{ orgUnit: OU, module: AMC }], asOfDates.map(at)),
            snapshot,
            legacy: [],
            uploads: [],
            acceptedMissing: accepted,
        });
    }

    it("a missing future key (2027 on a December 2026 switch) is not a current-period blocker", async () => {
        // Every key is missing; the past one is on the owner's list, so only current keys can block.
        const report = await judge(["2026-12-31", "2027-01-01"], [keyOf("2024")]);

        expect(report.criteria?.c2CurrentMissing).toEqual([keyOf("2026"), keyOf("2025")]);
        expect(report.criteria?.c2FutureMissingNotGating).toEqual([keyOf("2027")]);
        expect(report.criteria?.c6HistoricMissing).toEqual([keyOf("2024")]);
        expect(report.criteria?.c6NotAccepted).toEqual([]);
    });

    it("with the open keys stored, only the future key is missing: READY, and it is still a current-scope candidate", async () => {
        const { snapshot } = await snapshotOf([stored("2025"), stored("2024")]);
        const report = evaluateReadiness({
            host: PREPROD_HOST,
            takenAt: NOW,
            asOfs: ["2026-12-20"],
            reads: ALL_READS,
            marks: {
                trackerStart: snapshot.mark,
                trackerEnd: snapshot.mark,
                legacyStart: legacyMark([]),
                legacyEnd: legacyMark([]),
            },
            universe: buildUniverse(populating, [{ orgUnit: OU, module: AMC }], [at("2026-12-20")]),
            snapshot,
            legacy: [],
            uploads: [],
            acceptedMissing: [],
        });

        expect(report).toMatchObject({ ready: true, exitCode: 0, currentKeys: 1 });
        expect(report.criteria?.c2FutureMissingNotGating).toEqual([keyOf("2026")]);
        expect(report.prepareCandidates).toEqual([{ key: keyOf("2026"), scope: "current" }]);
    });

    it("a past required key missing follows the exception rules: blocks unless on the owner's list", async () => {
        const unlisted = await judge(["2026-12-20"]);
        expect(unlisted.criteria?.c6NotAccepted).toEqual([keyOf("2024")]);

        const listed = await judge(["2026-12-20"], [keyOf("2024")]);
        expect(listed.criteria?.c6NotAccepted).toEqual([]);
    });

    it("the open key itself still blocks and can never be on the owner's list", async () => {
        const report = await judge(["2026-12-20"], [keyOf("2024")]);
        expect(report.criteria?.c2CurrentMissing).toEqual([keyOf("2025")]);
        expect(report).toMatchObject({ ready: false, exitCode: 10 });
        await expect(judge(["2026-12-20"], [keyOf("2025")])).rejects.toThrow(/current period/);
    });
});

describe("readiness: refusals of the universe", () => {
    it("an empty module list, no enrolments, or an unknown module refuse instead of giving an empty universe", () => {
        expect(() => buildUniverse([], [{ orgUnit: OU, module: AMC }], asOfs)).toThrow(ReadinessInputError);
        expect(() => buildUniverse(modules, [], asOfs)).toThrow(/never ready/);
        expect(() => buildUniverse(modules, [{ orgUnit: OU, module: "nope" }], asOfs)).toThrow(/not in glass\/modules/);
    });
});

describe("readiness: every key gets one class", () => {
    const classes = async (
        submissions: ReturnType<typeof stored>[],
        legacy: LegacyRecord[] = [],
        options: Parameters<typeof fakeProgram>[1] = {}
    ) => {
        const { snapshot } = await snapshotOf(submissions, options);
        return classifyKeys(universeOf(OU), snapshot, legacy);
    };

    it("READY, MISSING and the prepare candidates", async () => {
        const { rows } = await classes([stored("2025")]);

        expect(rows.map(row => [row.period, row.class, row.prepareCandidate])).toEqual([
            ["2025", "READY", false],
            ["2024", "MISSING", true],
        ]);
    });

    it("a key only in the DataStore is LEGACY_ONLY and never a candidate", async () => {
        const { rows } = await classes([], [{ id: "legacy00001", module: AMC, orgUnit: OU, period: "2025" }]);

        expect(rows[0]).toMatchObject({ class: "LEGACY_ONLY", prepareCandidate: false, expectedId: "legacy00001" });
    });

    it("a migrated key keeps its DataStore id: READY when equal, KEY_MISMATCH when the program has another", async () => {
        const legacy = [{ id: "legacy00001", module: AMC, orgUnit: OU, period: "2025" }];
        expect((await classes([stored("2025", OU, "legacy00001")], legacy)).rows[0]?.class).toBe("READY");
        expect((await classes([stored("2025")], legacy)).rows[0]?.class).toBe("KEY_MISMATCH");
    });

    it("a deleted derived id is BURNED_ID and never a candidate", async () => {
        const { rows } = await classes([], [], { deletedUids: [submissionEntityId(keyOf("2025"))] });
        const program = fakeProgram([stored("2025")]);
        program.deleteEntity(submissionEntityId(keyOf("2025")));
        const repository = new GlassDataSubmissionProgramRepository(program.api, {} as never, [0, 0]);
        const snapshot = await repository.readSnapshot().toPromise();

        expect(rows[0]?.class).toBe("MISSING");
        const burned = classifyKeys(universeOf(OU), snapshot, []).rows[0];
        expect(burned).toMatchObject({ class: "BURNED_ID", prepareCandidate: false });
    });

    it("two entities with one key are DUPLICATE; the same key in another org unit is WRONG_OU", async () => {
        const program = fakeProgram([stored("2025")], { duplicateKeysAccepted: true });
        program.add({
            ...(program.entity(submissionEntityId(keyOf("2025"))) as never as { trackedEntity: string }),
            trackedEntity: "dupEntity001",
        } as never);
        const repository = new GlassDataSubmissionProgramRepository(program.api, {} as never, [0, 0]);
        const duplicate = classifyKeys(universeOf(OU), await repository.readSnapshot().toPromise(), []).rows[0];
        expect(duplicate?.class).toBe("DUPLICATE");

        const moved = fakeProgram([stored("2025")]);
        (moved.entity(submissionEntityId(keyOf("2025"))) as { orgUnit: string }).orgUnit = OU2;
        const movedRepository = new GlassDataSubmissionProgramRepository(moved.api, {} as never, [0, 0]);
        const wrong = classifyKeys(universeOf(OU), await movedRepository.readSnapshot().toPromise(), []).rows[0];
        expect(wrong?.class).toBe("WRONG_OU");
    });

    it("an entity the app's parser cannot read is UNREADABLE; one with a broken status chain is UNREADABLE and says it needs WHO", async () => {
        const program = fakeProgram([stored("2025")]);
        const id = submissionEntityId(keyOf("2025"));
        const entity = program.entity(id) as { enrollments: { events: Record<string, unknown>[] }[] };
        entity.enrollments[0]?.events.push({
            event: "weird000001",
            occurredAt: "not a date",
            status: "COMPLETED",
            orgUnit: OU,
        });
        const repository = new GlassDataSubmissionProgramRepository(program.api, {} as never, [0, 0]);
        expect(classifyKeys(universeOf(OU), await repository.readSnapshot().toPromise(), []).rows[0]?.class).toBe(
            "UNREADABLE"
        );

        const blocked = fakeProgram([stored("2025")]);
        const [first] =
            (blocked.entity(id) as { enrollments: { events: { event: string }[] }[] }).enrollments[0]?.events ?? [];
        blocked.deleteEvent(first?.event ?? "");
        const blockedRepository = new GlassDataSubmissionProgramRepository(blocked.api, {} as never, [0, 0]);
        const row = classifyKeys(universeOf(OU), await blockedRepository.readSnapshot().toPromise(), []).rows[0];
        expect(row).toMatchObject({ class: "UNREADABLE" });
        expect(row?.reason).toMatch(/blocked, needs a WHO repair/);
    });

    it("an event of an unknown stage is UNEXPECTED_STAGE", async () => {
        const program = fakeProgram([stored("2025")]);
        const entity = program.entity(submissionEntityId(keyOf("2025"))) as {
            enrollments: { events: Record<string, unknown>[] }[];
        };
        entity.enrollments[0]?.events.push({
            event: "stage0000001",
            programStage: "futureStage1",
            occurredAt: "2025-01-01T00:00:00.000",
            status: "COMPLETED",
            orgUnit: OU,
            deleted: false,
        });
        const repository = new GlassDataSubmissionProgramRepository(program.api, {} as never, [0, 0]);

        expect(classifyKeys(universeOf(OU), await repository.readSnapshot().toPromise(), []).rows[0]?.class).toBe(
            "UNEXPECTED_STAGE"
        );
    });

    it("stored keys outside the universe are listed apart; an unreadable one and a legacy-only one still count", async () => {
        const outside = stored("2019");
        const { extras } = await classes(
            [stored("2025"), stored("2024"), outside],
            [{ id: "legacyOld001", module: AMC, orgUnit: OU, period: "2018" }]
        );

        expect(extras.map(item => [item.key, item.class])).toEqual([
            [keyOf("2018"), "LEGACY_ONLY"],
            [keyOf("2019"), "OUT_OF_UNIVERSE"],
        ]);
    });
});

describe("readiness: the owner's gate (D3)", () => {
    it("everything READY: exit 0, YES", async () => {
        const report = await evaluate({ submissions: bothReady });

        expect(report).toMatchObject({ exitCode: 0, ready: true, expectedKeys: 2, currentKeys: 1 });
        expect(summaryText(report)).toMatch(/READY FOR SWITCH: YES/);
    });

    it("C2: a current-period key missing is NO (exit 10) and is the only candidate of the current scope", async () => {
        const report = await evaluate({ submissions: [stored("2024")] });

        expect(report.exitCode).toBe(10);
        expect(report.ready).toBe(false);
        expect(report.criteria?.c2CurrentMissing).toEqual([keyOf("2025")]);
        expect(report.prepareCandidates).toEqual([{ key: keyOf("2025"), scope: "current" }]);
    });

    it("C6: an older key missing is NO without the owner's list, and exit 0 with it (and the list is recorded by hash)", async () => {
        const without = await evaluate({ submissions: [stored("2025")] });
        expect(without).toMatchObject({ exitCode: 10, ready: false });
        expect(without.criteria?.c6NotAccepted).toEqual([keyOf("2024")]);

        const withList = await evaluate({ submissions: [stored("2025")], accepted: [keyOf("2024")] });
        expect(withList).toMatchObject({ exitCode: 0, ready: true });
        expect(withList.criteria?.c6UnusedExceptions).toEqual([]);
    });

    it("a second older key that is not on the list is NO; a listed key that is not missing is reported unused", async () => {
        const report = await evaluate({
            submissions: [stored("2025")],
            accepted: [keyOf("2024"), keyOf("2025", OU2)],
            orgUnits: [OU],
        });

        expect(report.ready).toBe(true);
        expect(report.criteria?.c6UnusedExceptions).toEqual([keyOf("2025", OU2)]);

        const two = await evaluate({
            submissions: [stored("2025"), stored("2025", OU2)],
            orgUnits: [OU, OU2],
            accepted: [keyOf("2024")],
        });
        expect(two.ready).toBe(false);
        expect(two.criteria?.c6NotAccepted).toEqual([keyOf("2024", OU2)]);
    });

    it("the owner's list can never accept a current-period key", async () => {
        await expect(evaluate({ submissions: [stored("2024")], accepted: [keyOf("2025")] })).rejects.toThrow(
            /current period/
        );
    });

    it("C3: a legacy-only key is NO even when it is old", async () => {
        const report = await evaluate({
            submissions: [stored("2025")],
            legacy: [{ id: "legacy00001", module: AMC, orgUnit: OU, period: "2024" }],
            accepted: [keyOf("2024")],
        });

        expect(report.exitCode).toBe(10);
        expect(report.criteria?.c3LegacyOnly).toEqual([keyOf("2024")]);
    });

    it("C4: an upload that points to a submission that is not READY is NO", async () => {
        const report = await evaluate({
            submissions: bothReady,
            uploads: [
                {
                    id: "upload00001",
                    submissionId: submissionEntityId(keyOf("2025")),
                    module: AMC,
                    orgUnit: OU,
                    period: "2025",
                },
                { id: "upload00002", submissionId: "gone0000001", module: AMC, orgUnit: OU, period: "2025" },
            ],
        });

        expect(report.exitCode).toBe(10);
        expect(report.criteria?.c4BrokenLinks).toEqual(["upload00002"]);
        expect(report.links).toMatchObject({ total: 2, linked: 1, broken: 1 });
    });

    it("C5: an unresolved class is exit 20, and it outranks a missing key", async () => {
        const program = fakeProgram([stored("2025", OU, "wrongId0001")]);
        const repository = new GlassDataSubmissionProgramRepository(program.api, {} as never, [0, 0]);
        const snapshot = await repository.readSnapshot().toPromise();
        const report = evaluateReadiness({
            host: PREPROD_HOST,
            takenAt: NOW,
            asOfs: ["2026-12-20"],
            reads: ALL_READS,
            marks: { trackerStart: "m", trackerEnd: "m", legacyStart: "l", legacyEnd: "l" },
            universe: universeOf(OU),
            snapshot,
            legacy: [],
            uploads: [],
            acceptedMissing: [],
        });

        expect(report.exitCode).toBe(20);
        expect(report.criteria?.c5Unresolved.KEY_MISMATCH).toEqual([keyOf("2025")]);
    });

    it("C1: data that moved during the run is exit 30 and nothing is classified or offered for preparation", async () => {
        for (const marks of [{ trackerEnd: "moved" }, { legacyEnd: "moved" }]) {
            const report = await evaluate({ submissions: [], marks });

            expect(report).toMatchObject({
                exitCode: 30,
                ready: false,
                stable: false,
                rows: [],
                prepareCandidates: [],
            });
        }
    });

    it("C1: any read that failed is exit 3, a refused one exit 4, and neither classifies anything", async () => {
        const failed: ReadState[] = ALL_READS.map(read =>
            read.name === "uploads" ? { ...read, status: "failed", detail: "timeout" } : read
        );
        const refused: ReadState[] = ALL_READS.map(read =>
            read.name === "tracker (start)" ? { ...read, status: "unauthorized" } : read
        );

        expect(await evaluate({ reads: failed })).toMatchObject({
            exitCode: 3,
            ready: false,
            rows: [],
            prepareCandidates: [],
        });
        expect(await evaluate({ reads: refused })).toMatchObject({
            exitCode: 4,
            ready: false,
            rows: [],
            prepareCandidates: [],
        });
    });

    it("a missing read is not an empty one: no universe, no snapshot, no uploads is exit 3", () => {
        const report = evaluateReadiness({
            host: PREPROD_HOST,
            takenAt: NOW,
            asOfs: ["2026-12-20"],
            reads: [],
            marks: {},
            acceptedMissing: [],
        });

        expect(report).toMatchObject({ exitCode: 3, ready: false });
    });

    it("the key list names every expected key with its class and expected id", async () => {
        const report = await evaluate({ submissions: [stored("2025")] });
        const csv = keysCsv(report).split("\n");

        expect(csv[0]).toMatch(/^key,module,org_unit,period,current,future,class/);
        expect(csv[1]).toContain(`${keyOf("2025")},AMC,${OU},2025,true,false,READY`);
        expect(csv[2]).toContain(`${keyOf("2024")},AMC,${OU},2024,false,false,MISSING`);
        expect(csv[2]).toContain(submissionEntityId(keyOf("2024")));
    });
});

describe("readiness: the owner's list is read from a file, never built in", () => {
    it("one key per line; comments and blank lines are skipped", () => {
        expect(parseAcceptedMissing(`# approved 8 Dec\n${keyOf("2024")}\n\n${keyOf("2023")} # old\n`)).toEqual([
            keyOf("2024"),
            keyOf("2023"),
        ]);
    });

    it("a line that is not a key, or a repeated key, refuses the run", () => {
        expect(() => parseAcceptedMissing("not-a-key")).toThrow(ReadinessInputError);
        expect(() => parseAcceptedMissing(`${keyOf("2024")}\n${keyOf("2024")}`)).toThrow(/repeats/);
    });
});

describe("upload links: captured before and after, then compared", () => {
    const upload = (id: string, submissionId: string, period = "2025"): UploadRecord => ({
        id,
        submissionId,
        module: AMC,
        orgUnit: OU,
        period,
    });

    it("LINKED, BROKEN (missing, or another module/org unit/period) and UNLINKED", () => {
        const index = indexOfLegacy([{ id: "legacy00001", module: AMC, orgUnit: OU, period: "2025" }]);

        const links = checkUploadLinks(
            [
                upload("u1", "legacy00001"),
                upload("u2", "legacy00001", "2024"),
                upload("u3", "nothere0001"),
                upload("u4", ""),
            ],
            index
        );

        expect(links.map(item => [item.id, item.state])).toEqual([
            ["u1", "LINKED"],
            ["u2", "BROKEN"],
            ["u3", "BROKEN"],
            ["u4", "UNLINKED"],
        ]);
        expect(links[1]?.reason).toMatch(/differs in period/);
    });

    it("the same uploads before (DataStore) and after (program): a link that did not survive is newly broken, an old one is pre-existing", async () => {
        const uploads = [upload("u1", "legacy00001"), upload("u2", "legacy00002", "2024"), upload("u3", "orphan00001")];
        const legacy = [
            { id: "legacy00001", module: AMC, orgUnit: OU, period: "2025" },
            { id: "legacy00002", module: AMC, orgUnit: OU, period: "2024" },
        ];
        const before = linkSnapshot(NOW, PREPROD_HOST, "legacy", checkUploadLinks(uploads, indexOfLegacy(legacy)));
        // After the migration the program holds legacy00001 under its own id, but legacy00002 got a new id.
        const { snapshot } = await snapshotOf([stored("2025", OU, "legacy00001")]);
        const { rows, extras } = classifyKeys(universeOf(OU), snapshot, legacy);
        const after = linkSnapshot(NOW, PREPROD_HOST, "tracker", checkUploadLinks(uploads, indexOfReady(rows, extras)));

        expect(before).toMatchObject({ linked: 2, broken: 1 });
        expect(compareUploadLinks(before, after)).toEqual({
            newlyBroken: ["u2"],
            preExisting: ["u3"],
            fixed: [],
            onlyBefore: [],
            onlyAfter: [],
        });
    });

    it("an upload made or deleted in between is listed apart; snapshots of two instances are refused", () => {
        const base = linkSnapshot(NOW, PREPROD_HOST, "legacy", checkUploadLinks([upload("u1", "")], new Map()));
        const later = linkSnapshot(NOW, PREPROD_HOST, "tracker", checkUploadLinks([upload("u9", "")], new Map()));

        expect(compareUploadLinks(base, later)).toMatchObject({ onlyBefore: ["u1"], onlyAfter: ["u9"] });
        expect(() => compareUploadLinks(base, { ...later, host: "extranet.who.int/dhis2-indiv" })).toThrow(
            /different instances/
        );
    });
});

describe("upload links: only links broken by the migration block; old ones need the owner's list (decision 3)", () => {
    const READY_2025 = submissionEntityId(keyOf("2025"));
    const up = (id: string, submissionId: string, period = "2025"): UploadRecord => ({
        id,
        submissionId,
        module: AMC,
        orgUnit: OU,
        period,
    });
    const BEFORE = new Date(NOW.getTime() - 3600 * 1000);
    /** Where the uploads pointed in the DataStore before the migration. */
    const baselineOf = (uploads: UploadRecord[], legacyIds: string[] = [READY_2025]) =>
        linkSnapshot(
            BEFORE,
            PREPROD_HOST,
            "legacy",
            checkUploadLinks(
                uploads,
                indexOfLegacy(legacyIds.map(id => ({ id, module: AMC, orgUnit: OU, period: "2025" })))
            )
        );

    async function judge(options: {
        uploads: UploadRecord[];
        before?: unknown;
        approved?: string[];
        reads?: ReadState[];
    }) {
        const { snapshot } = await snapshotOf(bothReady);
        return evaluateReadiness({
            host: PREPROD_HOST,
            takenAt: NOW,
            asOfs: ["2026-12-20"],
            reads: options.reads ?? ALL_READS,
            marks: {
                trackerStart: snapshot.mark,
                trackerEnd: snapshot.mark,
                legacyStart: legacyMark([]),
                legacyEnd: legacyMark([]),
            },
            universe: universeOf(OU),
            snapshot,
            legacy: [],
            uploads: options.uploads,
            acceptedMissing: [],
            linksBefore: options.before,
            acceptedBrokenLinks: options.approved ?? [],
        });
    }

    it("zero broken before, zero after: READY", async () => {
        const uploads = [up("u1", READY_2025)];

        const report = await judge({ uploads, before: baselineOf(uploads) });

        expect(report).toMatchObject({ ready: true, exitCode: 0 });
        expect(report.criteria?.c4Links).toMatchObject({ baseline: true, newlyBroken: [], preExistingNotApproved: [] });
    });

    it("an old broken link, unchanged and on the owner's list: permitted", async () => {
        const uploads = [up("u1", READY_2025), up("u2", "gone0000001")];

        const report = await judge({ uploads, before: baselineOf(uploads), approved: ["u2"] });

        expect(report).toMatchObject({ ready: true, exitCode: 0 });
        expect(report.criteria?.c4BrokenLinks).toEqual(["u2"]);
        expect(report.criteria?.c4Links.preExistingApproved).toEqual(["u2"]);
    });

    it("an old broken link that is not on the owner's list: NOT READY", async () => {
        const uploads = [up("u1", READY_2025), up("u2", "gone0000001")];

        const report = await judge({ uploads, before: baselineOf(uploads) });

        expect(report).toMatchObject({ ready: false, exitCode: 10 });
        expect(report.criteria?.c4Links.preExistingNotApproved).toEqual(["u2"]);
    });

    it("a link broken by the migration: NOT READY, and the owner's list cannot excuse it", async () => {
        // Before: u3 pointed to a DataStore id; after: that id is not a READY entity.
        const uploads = [up("u1", READY_2025), up("u3", "legacy00009")];
        const before = baselineOf(uploads, [READY_2025, "legacy00009"]);

        const report = await judge({ uploads, before, approved: ["u3"] });

        expect(report).toMatchObject({ ready: false, exitCode: 10 });
        expect(report.criteria?.c4Links.newlyBroken).toEqual(["u3"]);
        expect(report.criteria?.c4Links.preExistingApproved).toEqual([]);
    });

    it("an old broken link that was repaired: fine; its approval is reported as not used", async () => {
        const uploads = [up("u1", READY_2025)];
        const before = baselineOf(uploads, []);

        const report = await judge({ uploads, before, approved: ["u1"] });

        expect(before.broken).toBe(1);
        expect(report).toMatchObject({ ready: true, exitCode: 0 });
        expect(report.criteria?.c4Links.unusedApprovals).toEqual(["u1"]);
    });

    it("a broken upload that names another submission than before, or was made after the baseline, is newly broken", () => {
        const before = baselineOf([up("u2", "gone0000001")]);
        const after = linkSnapshot(
            NOW,
            PREPROD_HOST,
            "tracker",
            checkUploadLinks([up("u2", "gone0000002"), up("u9", "gone0000009"), up("u8", "")], new Map())
        );

        expect(gateUploadLinks(after, before, ["u2", "u9"])).toMatchObject({
            newlyBroken: ["u2", "u9"],
            preExistingApproved: [],
            unusedApprovals: ["u2", "u9"],
        });
    });

    it("without a baseline every broken link blocks, and an owner's list without a baseline refuses the run", async () => {
        const uploads = [up("u1", READY_2025), up("u2", "gone0000001")];

        const report = await judge({ uploads });

        expect(report).toMatchObject({ ready: false, exitCode: 10 });
        expect(report.criteria?.c4Links).toMatchObject({ baseline: false, withoutBaseline: ["u2"] });
        await expect(judge({ uploads, approved: ["u2"] })).rejects.toThrow(/needs --links-before/);
    });

    it.each([
        ["cut short (counts do not match)", (b: LinkSnapshot) => ({ ...b, uploads: b.uploads.slice(1) })],
        ["no list of uploads", (b: LinkSnapshot) => ({ ...b, uploads: undefined })],
        ["an upload without a state", (b: LinkSnapshot) => ({ ...b, uploads: [{ ...b.uploads[0], state: "?" }] })],
        ["not JSON", () => "{ not json"],
        ["the wrong schema", (b: LinkSnapshot) => ({ ...b, schema: "other/1" })],
        ["taken in the future", (b: LinkSnapshot) => ({ ...b, takenAt: "2027-01-01T00:00:00.000Z" })],
    ])("an incomplete baseline (%s) is NOT READY: exit 3, nothing classified", async (_name, damage) => {
        const uploads = [up("u1", READY_2025), up("u2", "gone0000001")];

        const report = await judge({ uploads, before: damage(baselineOf(uploads)), approved: ["u2"] });

        expect(report).toMatchObject({ ready: false, exitCode: 3, rows: [] });
        expect(report.stopReason).toMatch(/link baseline/);
    });

    it("an incomplete read of the uploads after the migration is NOT READY: exit 3", async () => {
        const uploads = [up("u1", READY_2025)];
        const reads = ALL_READS.map(read =>
            read.name === "uploads" ? { ...read, status: "failed" as const, detail: "page 3 failed" } : read
        );

        const report = await judge({ uploads, before: baselineOf(uploads), reads });

        expect(report).toMatchObject({ ready: false, exitCode: 3 });
    });

    it("a baseline of another instance is refused", async () => {
        const uploads = [up("u1", READY_2025)];

        await expect(
            judge({ uploads, before: { ...baselineOf(uploads), host: "extranet.who.int/dhis2-indiv" } })
        ).rejects.toThrow(/not of portal-uat/);
    });

    it("the owner's list of broken links: one upload id per line, # comments; a repeat or a spaced id refuses", () => {
        expect(parseAcceptedBrokenLinks("# signed 8 Dec\nu2\n\nu3 # old\n")).toEqual(["u2", "u3"]);
        expect(() => parseAcceptedBrokenLinks("u2\nu2\n")).toThrow(/repeats/);
        expect(() => parseAcceptedBrokenLinks("u2 u3\n")).toThrow(/not one upload id/);
    });
});

// ---- The run: reads only, fails closed, writes only into a new folder ------------------------------------------------

function fakeReaders(overrides: Partial<ReadinessReaders> = {}): ReadinessReaders & { calls: string[] } {
    const calls: string[] = [];
    const wrap =
        <T>(name: string, value: () => T | Promise<T>) =>
        async () => {
            calls.push(name);
            return value();
        };
    const mark = { entities: [], deletedIds: [], mark: "same" };
    return {
        calls,
        readModules: wrap("modules", () => modules),
        readActivePairs: wrap("enrolments", () => [{ orgUnit: OU, module: AMC }]),
        readSnapshot: wrap("snapshot", () => mark),
        // The DataStore still holds the 2025 key, under the id the program also holds it: READY, not legacy-only.
        readLegacy: wrap("legacy", () => [
            { id: submissionEntityId(keyOf("2025")), module: AMC, orgUnit: OU, period: "2025" },
        ]),
        readUploads: wrap("uploads", () => []),
        ...overrides,
    };
}

function tempDir() {
    return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "readiness-")), "out");
}

const runWith = (readers: ReadinessReaders, extra: Partial<Parameters<typeof runReadiness>[0]> = {}) =>
    runReadiness({
        request: { target: "preprod", expectedHost: PREPROD_HOST },
        actualUrl: PREPROD_URL,
        asOfDates: ["2026-12-20"],
        now: NOW,
        readers,
        mode: "readiness",
        outDir: tempDir(),
        log: vi.fn(),
        ...extra,
    });

describe("runReadiness: no write path, fail closed", () => {
    it("writes the four files into a new folder and nothing else; the reader interface has no writer", async () => {
        const outDir = tempDir();
        const readers = fakeReaders({ readSnapshot: async () => (await snapshotOf(bothReady)).snapshot });

        const result = await runWith(readers, { outDir });

        expect(result.exitCode).toBe(0);
        expect(fs.readdirSync(outDir).sort()).toEqual([
            "keys.csv",
            "readiness.json",
            "summary.txt",
            "upload-links.json",
        ]);
        expect(Object.keys(readers).filter(name => /write|post|save|create|delete|repair/i.test(name))).toEqual([]);
        expect(JSON.parse(fs.readFileSync(path.join(outDir, "readiness.json"), "utf8")).contentSha256).toBe(
            result.report?.contentSha256
        );
    });

    it("a folder that already holds files is refused before any read", async () => {
        const outDir = tempDir();
        fs.mkdirSync(outDir, { recursive: true });
        fs.writeFileSync(path.join(outDir, "old.txt"), "x");
        const readers = fakeReaders();

        await expect(runWith(readers, { outDir })).rejects.toThrow(OperatorGuardError);
        expect(readers.calls).toEqual([]);
    });

    it("a wrong target or host is refused before any read", async () => {
        const readers = fakeReaders();

        await expect(runWith(readers, { request: { target: "prod", expectedHost: PREPROD_HOST } })).rejects.toThrow(
            OperatorGuardError
        );
        await expect(runWith(readers, { request: { expectedHost: PREPROD_HOST } })).rejects.toThrow(
            /--target is required/
        );
        expect(readers.calls).toEqual([]);
    });

    it("a read that fails stops the later reads: exit 3, the reason is in the summary, no classification", async () => {
        const outDir = tempDir();
        const readers = fakeReaders({
            readUploads: async () => {
                throw new Error("timeout of 60000ms exceeded");
            },
        });

        const result = await runWith(readers, { outDir });

        expect(result.exitCode).toBe(3);
        // The uploads read is the one that failed: the tracker (end) and legacy (end) reads were never attempted.
        expect(readers.calls).toEqual(["modules", "enrolments", "snapshot", "legacy"]);
        expect(result.report?.reads.slice(-2).map(read => read.detail)).toEqual([
            "not attempted after an earlier read failed",
            "not attempted after an earlier read failed",
        ]);
        expect(fs.readFileSync(path.join(outDir, "summary.txt"), "utf8")).toMatch(/uploads: failed \(timeout/);
        expect(result.report?.rows).toEqual([]);
    });

    it("a 403 is exit 4, not 'failed'", async () => {
        const result = await runWith(
            fakeReaders({
                readSnapshot: async () => {
                    throw Object.assign(new Error("Forbidden"), { response: { status: 403 } });
                },
            })
        );

        expect(result.exitCode).toBe(4);
    });

    it("a complete read of an empty DataStore list is a confirmed empty legacy list, not a failed read", async () => {
        const result = await runWith(
            fakeReaders({
                readLegacy: async () => [],
                readSnapshot: async () => (await snapshotOf(bothReady)).snapshot,
            })
        );

        expect(result.exitCode).toBe(0);
        expect(result.report?.reads.find(read => read.name === "legacy (start)")).toEqual({
            name: "legacy (start)",
            status: "complete",
            detail: "CONFIRMED_EMPTY_LIST: HTTP 200 with an empty list []",
        });
        expect(result.report?.legacyEvidence).toBe("CONFIRMED_EMPTY_LIST");
        expect(result.report?.criteria?.c3LegacyOnly).toEqual([]);
    });

    it.each([
        ["unauthorized (401)", 401, 4],
        ["forbidden (403)", 403, 4],
        ["a server error (500)", 500, 3],
    ])("a DataStore read that is %s fails closed: nothing classified", async (_name, status, exitCode) => {
        const refused = Object.assign(new Error(`Request failed with status code ${status}`), { response: { status } });
        const result = await runWith(fakeReaders({ readLegacy: () => Promise.reject(refused) }));

        expect(result.exitCode).toBe(exitCode);
        expect(result.report?.ready).toBe(false);
        expect(result.report?.rows).toEqual([]);
    });

    it("a lost answer or a malformed list fails closed: exit 3", async () => {
        const lost = await runWith(fakeReaders({ readLegacy: () => Promise.reject(new Error("timeout")) }));
        const malformed = await runWith(fakeReaders({ readLegacy: async () => legacyRecordsOf({ list: [] }) }));

        expect(lost.exitCode).toBe(3);
        expect(malformed.exitCode).toBe(3);
        expect(malformed.report?.reads.find(read => read.name === "legacy (start)")?.detail).toMatch(/malformed/);
    });

    it("the program changing between the first and the last read is exit 30", async () => {
        let reads = 0;
        const result = await runWith(
            fakeReaders({ readSnapshot: async () => ({ entities: [], deletedIds: [], mark: `m${reads++}` }) })
        );

        expect(result.exitCode).toBe(30);
    });

    it("the owner's list is read once, hashed into the result, and a bad one refuses before any read", async () => {
        const readers = fakeReaders({ readSnapshot: async () => (await snapshotOf([stored("2025")])).snapshot });
        const text = `${keyOf("2024")}\n`;

        const result = await runWith(readers, { acceptedMissingText: text });

        expect(result.exitCode).toBe(0);
        expect(result.report?.acceptedMissingSha256).toHaveLength(64);
        const fresh = fakeReaders();
        await expect(runWith(fresh, { acceptedMissingText: "garbage" })).rejects.toThrow(ReadinessInputError);
        expect(fresh.calls).toEqual([]);
    });

    it("the legacy link baseline: where every upload points in the DataStore, then compared with the run after", async () => {
        const baselineDir = tempDir();
        const uploads = [{ id: "u1", submissionId: "legacy00001", module: AMC, orgUnit: OU, period: "2025" }];
        const legacy = [{ id: "legacy00001", module: AMC, orgUnit: OU, period: "2025" }];
        const baseline = await runWith(
            fakeReaders({ readUploads: async () => uploads, readLegacy: async () => legacy }),
            {
                mode: "capture-legacy-links",
                outDir: baselineDir,
            }
        );
        expect(baseline.exitCode).toBe(0);
        expect(baseline.links).toMatchObject({ source: "legacy", linked: 1 });

        const outDir = tempDir();
        const after = await runWith(
            fakeReaders({
                readUploads: async () => uploads,
                readLegacy: async () => legacy,
                readSnapshot: async () => (await snapshotOf([stored("2025"), stored("2024")])).snapshot,
            }),
            { outDir, linksBeforeText: fs.readFileSync(path.join(baselineDir, "upload-links.json"), "utf8") }
        );

        // The DataStore still says legacy00001 and the program holds the key under its derived id: KEY_MISMATCH, link broken.
        expect(after.exitCode).toBe(20);
        expect(JSON.parse(fs.readFileSync(path.join(outDir, "upload-links-compare.json"), "utf8")).newlyBroken).toEqual(
            ["u1"]
        );
    });
});

describe("R3: the legacy evidence is machine-readable, and a 404 is never a confirmed empty list", () => {
    const record = { id: "legacy00001", module: AMC, orgUnit: OU, period: "2025" };
    const only2025 = async () => (await snapshotOf([stored("2025")])).snapshot;
    const absent = () => legacyRecordsOf(undefined);

    it("HTTP 200 with []: CONFIRMED_EMPTY_LIST in the report, the read detail and the summary; bulk may use it", async () => {
        const result = await runWith(fakeReaders({ readLegacy: async () => [], readSnapshot: only2025 }));

        expect(result.report).toMatchObject({ legacyEvidence: "CONFIRMED_EMPTY_LIST", ready: false });
        expect(result.report?.criteria?.c1LegacyAnswered).toBe(true);
        expect(result.report?.prepareCandidates.length).toBeGreaterThan(0);
        expect(summaryText(result.report as never)).toContain("C1 legacy list evidence: CONFIRMED_EMPTY_LIST");
    });

    it("HTTP 200 with records: RECORDS", async () => {
        const result = await runWith(fakeReaders({ readLegacy: async () => [record], readSnapshot: only2025 }));

        expect(result.report?.legacyEvidence).toBe("RECORDS");
        expect(result.report?.criteria?.c1LegacyAnswered).toBe(true);
    });

    it("404 (an absent key, or a key hidden from the account: the API cannot tell them apart): NOT READY, no candidate, labelled as 404", async () => {
        const empty = await runWith(fakeReaders({ readLegacy: async () => [], readSnapshot: only2025 }));
        const masked = await runWith(fakeReaders({ readLegacy: async () => absent(), readSnapshot: only2025 }));

        expect(masked.report).toMatchObject({
            legacyEvidence: "LEGACY_KEY_ABSENT_404",
            ready: false,
            exitCode: 10,
            prepareCandidates: [],
        });
        expect(masked.report?.criteria?.c1LegacyAnswered).toBe(false);
        expect(empty.report?.prepareCandidates.length).toBeGreaterThan(0);
        const detail = masked.report?.reads.find(read => read.name === "legacy (start)")?.detail ?? "";
        expect(detail).toMatch(/^LEGACY_KEY_ABSENT_404/);
        expect(detail).not.toBe(empty.report?.reads.find(read => read.name === "legacy (start)")?.detail);
        expect(summaryText(masked.report as never)).toMatch(/LEGACY_KEY_ABSENT_404 \(NOT an HTTP 200 answer/);
    });

    it("G3: on a fixture that is otherwise READY (every key stored), HTTP 200 [] gives READY / exit 0 and only the 404 turns it NOT READY / exit 10", async () => {
        const bothStored = async () => (await snapshotOf(bothReady)).snapshot;

        const answered = await runWith(fakeReaders({ readLegacy: async () => [], readSnapshot: bothStored }));
        const hidden = await runWith(fakeReaders({ readLegacy: async () => absent(), readSnapshot: bothStored }));

        expect(answered).toMatchObject({ exitCode: 0 });
        expect(answered.report).toMatchObject({ ready: true, legacyEvidence: "CONFIRMED_EMPTY_LIST" });
        expect(hidden).toMatchObject({ exitCode: 10 });
        expect(hidden.report).toMatchObject({ ready: false, legacyEvidence: "LEGACY_KEY_ABSENT_404" });
        // The 404 is the sole blocker: every other criterion is identical to the READY run.
        expect({ ...hidden.report?.criteria, c1LegacyAnswered: true }).toEqual(answered.report?.criteria);
        expect(hidden.report?.criteria?.c1LegacyAnswered).toBe(false);
        expect(hidden.report?.rows).toEqual(answered.report?.rows);
    });

    it("a 404 on only one of the two legacy reads is still LEGACY_KEY_ABSENT_404", async () => {
        let reads = 0;
        const result = await runWith(
            fakeReaders({ readLegacy: async () => (reads++ === 0 ? absent() : []), readSnapshot: only2025 })
        );

        expect(result.report).toMatchObject({ legacyEvidence: "LEGACY_KEY_ABSENT_404", ready: false });
    });

    it("every other answer fails closed and is not classified: 401, 403, 5xx, a lost answer, a malformed list", async () => {
        const failing = (status: number) =>
            Promise.reject(Object.assign(new Error(`status ${status}`), { response: { status } }));
        for (const [readLegacy, exitCode] of [
            [() => failing(401), 4],
            [() => failing(403), 4],
            [() => failing(503), 3],
            [() => Promise.reject(new Error("timeout")), 3],
            [async () => legacyRecordsOf("[]"), 3],
        ] as const) {
            const result = await runWith(fakeReaders({ readLegacy }));
            expect(result.exitCode).toBe(exitCode);
            expect(result.report).toMatchObject({ ready: false, rows: [], prepareCandidates: [] });
        }
    });

    it("an incomplete legacy read at the end of the run (the start was fine) is exit 3, nothing classified", async () => {
        let reads = 0;
        const result = await runWith(
            fakeReaders({
                readLegacy: async () => (reads++ === 0 ? [] : Promise.reject(new Error("page 2 failed"))),
                readSnapshot: only2025,
            })
        );

        expect(result).toMatchObject({ exitCode: 3 });
        expect(result.report).toMatchObject({ ready: false, rows: [], prepareCandidates: [] });
    });
});

describe("R3: the upload-link baseline must be the legacy capture, taken before the migration", () => {
    const upload = { id: "u1", submissionId: "legacy00001", module: AMC, orgUnit: OU, period: "2025" };
    const linkedLegacy = [{ id: "legacy00001", module: AMC, orgUnit: OU, period: "2025" }];
    const BEFORE = new Date(NOW.getTime() - 3600 * 1000);
    const sha = (text: string) => crypto.createHash("sha256").update(text).digest("hex");
    const readers = () =>
        fakeReaders({
            readUploads: async () => [upload],
            readLegacy: async () => linkedLegacy,
            readSnapshot: async () => (await snapshotOf([stored("2025"), stored("2024")])).snapshot,
        });

    it("a readiness run's own upload-links.json (source tracker) is refused as the baseline", async () => {
        const first = await runWith(readers());
        const trackerFile = JSON.stringify(first.links);

        const second = await runWith(readers(), { linksBeforeText: trackerFile });

        expect(first.links?.source).toBe("tracker");
        expect(second).toMatchObject({ exitCode: 3 });
        expect(second.report?.stopReason).toMatch(/source is "tracker", not "legacy"/);
        expect(second.report?.rows).toEqual([]);
    });

    it("a Tracker result relabelled as legacy is refused: it calls an upload broken that the DataStore links now", async () => {
        // Where the uploads point after the migration (u1 broken in the program), relabelled as a pre-migration capture.
        const afterMigration = linkSnapshot(
            BEFORE,
            PREPROD_HOST,
            "legacy",
            checkUploadLinks([upload], indexOfLegacy([]))
        );

        const result = await runWith(readers(), { linksBeforeText: JSON.stringify(afterMigration) });

        expect(result.exitCode).toBe(3);
        expect(result.report?.stopReason).toMatch(/not the DataStore list it claims to be/);
        expect(result.report?.stopReason).toContain("u1");
        expect(result.report?.rows).toEqual([]);
    });

    it("the same relabelled file cannot be rescued by the owner's list of accepted broken links", async () => {
        const afterMigration = linkSnapshot(
            BEFORE,
            PREPROD_HOST,
            "legacy",
            checkUploadLinks([upload], indexOfLegacy([]))
        );

        const result = await runWith(readers(), {
            linksBeforeText: JSON.stringify(afterMigration),
            acceptedBrokenLinksText: "u1\n",
        });

        expect(result.exitCode).toBe(3);
        expect(result.report?.ready).toBe(false);
    });

    it("a genuine legacy capture is used, and its SHA-256 is in the report, the summary and the comparison", async () => {
        const captureDir = tempDir();
        const capture = await runWith(readers(), { mode: "capture-legacy-links", outDir: captureDir });
        const baselineText = fs.readFileSync(path.join(captureDir, "upload-links.json"), "utf8");
        expect(capture.links?.source).toBe("legacy");

        const outDir = tempDir();
        const result = await runWith(readers(), { outDir, linksBeforeText: baselineText });

        expect(result.report?.linksBeforeSha256).toBe(sha(baselineText));
        expect(fs.readFileSync(path.join(outDir, "summary.txt"), "utf8")).toContain(sha(baselineText));
        expect(result.report?.criteria?.c4Links.baseline).toBe(true);
    });

    it("a baseline of broken links after a migration that broke them is newly broken, even when the owner lists it", async () => {
        // Before: u1 linked in the DataStore. After: the program holds another id for the key: u1 is broken NOW.
        const before = linkSnapshot(
            BEFORE,
            PREPROD_HOST,
            "legacy",
            checkUploadLinks([upload], indexOfLegacy(linkedLegacy))
        );

        const result = await runWith(readers(), {
            linksBeforeText: JSON.stringify(before),
            acceptedBrokenLinksText: "u1\n",
        });

        expect(result.report?.criteria?.c4Links.newlyBroken).toEqual(["u1"]);
        expect(result.report?.criteria?.c4Links.preExistingApproved).toEqual([]);
        expect(result.report?.ready).toBe(false);
    });

    it("capture on an absent key (404) writes no baseline: with it every upload would read as already broken", async () => {
        const outDir = tempDir();

        const result = await runWith(
            fakeReaders({ readUploads: async () => [upload], readLegacy: async () => legacyRecordsOf(undefined) }),
            { mode: "capture-legacy-links", outDir }
        );

        expect(result.exitCode).toBe(3);
        expect(fs.existsSync(path.join(outDir, "upload-links.json"))).toBe(false);
        expect(fs.readFileSync(path.join(outDir, "summary.txt"), "utf8")).toMatch(
            /needs the DataStore list itself \(HTTP 200\)[\s\S]*No link baseline was written/
        );
    });

    it.each([
        ["an incomplete uploads read", { readUploads: () => Promise.reject(new Error("page 3 failed")) }],
        ["a refused legacy read", { readLegacy: () => Promise.reject({ response: { status: 403 } }) }],
    ])("capture with %s writes no baseline", async (_name, overrides) => {
        const outDir = tempDir();

        const result = await runWith(fakeReaders(overrides as never), { mode: "capture-legacy-links", outDir });

        expect([3, 4]).toContain(result.exitCode);
        expect(fs.existsSync(path.join(outDir, "upload-links.json"))).toBe(false);
    });
});

describe("the DataStore list is judged on the answer, never on truthiness (owner decision 4)", () => {
    const record = { id: "legacy00001", module: AMC, orgUnit: OU, period: "2025", status: "COMPLETE" };
    /** d2-api's DataStore `get`: the 404 of a missing key resolves to undefined; any other failure rejects. */
    const apiAnswering = (answer: () => Promise<unknown>) => {
        const asked: string[] = [];
        const api = {
            dataStore: (namespace: string) => ({
                get: (key: string) => {
                    asked.push(`${namespace}/${key}`);
                    return { getData: answer };
                },
            }),
        };
        return { api: api as never, asked };
    };

    it("a successful [] is a confirmed empty list", async () => {
        const { api, asked } = apiAnswering(async () => []);

        expect(await readLegacyRecords(api)).toEqual([]);
        expect(asked).toEqual(["glass/data-submissions"]);
    });

    it("a successful non-empty list gives its records, each one inspected", async () => {
        const { api } = apiAnswering(async () => [record]);

        expect(await readLegacyRecords(api)).toEqual([{ id: "legacy00001", module: AMC, orgUnit: OU, period: "2025" }]);
    });

    it("no key (404) is an empty list, as the app's own DataStore reader reads it (listCollection: data ?? [])", async () => {
        const { api } = apiAnswering(async () => undefined);

        expect(await readLegacyRecords(api)).toEqual([]);
    });

    it.each([
        ["unauthorized", 401],
        ["forbidden", 403],
        ["a server error", 500],
    ])("%s rejects: it is never an empty list", async (_name, status) => {
        const { api } = apiAnswering(() =>
            Promise.reject(Object.assign(new Error(`status ${status}`), { response: { status } }))
        );

        await expect(readLegacyRecords(api)).rejects.toMatchObject({ response: { status } });
    });

    it("a lost answer rejects", async () => {
        const { api } = apiAnswering(() => Promise.reject(new Error("timeout of 60000ms exceeded")));

        await expect(readLegacyRecords(api)).rejects.toThrow(/timeout/);
    });

    it.each([
        ["null", null],
        ["an object", { submissions: [] }],
        ["text", "[]"],
        ["a record without its fields", [{ id: "legacy00001", module: AMC }]],
        ["a record that is not an object", [null]],
        ["a field that is not text", [{ ...record, period: 2025 }]],
    ])("a malformed answer (%s) rejects", async (_name, answer) => {
        const { api } = apiAnswering(async () => answer);

        await expect(readLegacyRecords(api)).rejects.toThrow(/malformed|as text/);
    });
});

describe("the real readers over the fake tracker API: GET only, so not one POST", () => {
    it("reads the program, deleted entities included, and never posts", async () => {
        const { program, snapshot } = await snapshotOf(bothReady);

        expect(snapshot.entities.map(item => item.key).sort()).toEqual([keyOf("2024"), keyOf("2025")].sort());
        expect(program.requests.posts).toHaveLength(0);
        expect(
            program.requests.searches.every(search => search.includeDeleted === true && search.ouMode === "ALL")
        ).toBe(true);
    });

    it("a page that fails fails the whole read: no partial snapshot", async () => {
        const program = fakeProgram(bothReady, { searchFails: () => true });
        const repository = new GlassDataSubmissionProgramRepository(program.api, {} as never, [0, 0]);

        await expect(repository.readSnapshot().toPromise()).rejects.toBeDefined();
    });

    it("every page is read: a full page asks for the next one", async () => {
        const many = Array.from({ length: 501 }, (_, index) => stored(String(1000 + index), OU));
        const { snapshot, program } = await snapshotOf(many);

        expect(snapshot.entities).toHaveLength(501);
        expect(program.requests.searches.map(search => search.page)).toEqual([1, 2]);
    });

    it("the enrolment reader: only ACTIVE enrolments, one pair each; an unknown module code is an error, not a skipped pair", async () => {
        const get = (instances: unknown[]) => ({
            get: () => ({ getData: async () => ({ instances }), cancel: () => {} }),
        });
        const entity = (code: string, status: string, orgUnit = OU) => ({
            trackedEntity: `te${code}${status}${orgUnit}`.slice(0, 11),
            orgUnit,
            attributes: [{ attribute: "Fh6atHPjdxC", value: code }],
            enrollments: [{ status, program: "oo0bqS0AqMI" }],
        });
        const readers = (instances: unknown[]) =>
            buildReadinessReaders(
                {
                    tracker: {
                        trackedEntities: get(instances),
                        post: () => {
                            throw new Error("no write");
                        },
                    },
                } as never,
                { listCollection: () => Future.success(modules) } as never,
                {} as never,
                { getAllUploads: () => Future.success([]) }
            );

        expect(
            await readers([
                entity("AMC", "ACTIVE"),
                entity("AMC", "CANCELLED", OU2),
                entity("AMC", "ACTIVE"),
            ]).readActivePairs()
        ).toEqual([{ orgUnit: OU, module: AMC }]);
        await expect(readers([entity("MYSTERY", "ACTIVE")]).readActivePairs()).rejects.toThrow(/module code/);
    });
});
