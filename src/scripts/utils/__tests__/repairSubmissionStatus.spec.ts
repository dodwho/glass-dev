import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { vi } from "vitest";
import { GlassDataSubmission } from "../../../domain/entities/GlassDataSubmission";
import { GlassDataSubmissionProgramRepository } from "../../../data/repositories/GlassDataSubmissionProgramRepository";
import {
    dataSubmissionKey,
    dataSubmissionsProgramIds,
    RESERVED_EAR_WHO_STAGE,
    whoStageOfModule,
} from "../../../data/repositories/utils/dataSubmissionsProgram";
import { FakeOptions, fakeProgram } from "../../../data/repositories/__tests__/fakeSubmissionsProgram";
import { submission } from "../../../data/repositories/__tests__/glassDataSubmissionsContract";
import { AMC_MODULE_ID, EGASP_MODULE_ID } from "../../../domain/entities/GlassMetadataReferences";
import { GlassModule } from "../../../domain/entities/GlassModule";
import {
    authorizeRegion,
    authorizeRepair,
    OrgUnitPath,
    planRepair,
    RepairInput,
    RepairRun,
    RepairUser,
    runRepair,
    whoOperatorGroups,
    whoStageOfKey,
    WhoStageSharing,
} from "../repairSubmissionStatus";

const PREPROD_URL = "https://portal-uat.who.int/dhis2-indiv";
const PREPROD_HOST = "portal-uat.who.int/dhis2-indiv";
const PROD_URL = "https://extranet.who.int/dhis2-indiv";
const PROD_HOST = "extranet.who.int/dhis2-indiv";
const ID = "subm0000001";
const KEY = dataSubmissionKey({ module: AMC_MODULE_ID, orgUnit: "ou1", period: "2024" });

/**
 * glass/modules as the WHO apps read it. AMC's approval list holds the module admin group AND the country group
 * "AMR-AMC data capture" (the real quirk): only the first is a WHO decision-stage writer.
 */
const MODULES = [
    {
        id: AMC_MODULE_ID,
        name: "AMC",
        userGroups: {
            approveAccess: [{ id: "amcApprove1" }, { id: "amcCapture1" }],
            captureAccess: [{ id: "amcCapture1" }],
        },
    },
    {
        id: EGASP_MODULE_ID,
        name: "EGASP",
        userGroups: { approveAccess: [{ id: "egaspApprov" }], captureAccess: [{ id: "egaspCaptur" }] },
    },
] as unknown as GlassModule[];

/** The AMC WHO decision stage (one stage per module): only the AMC admin group writes data, public none, no country group. */
const STAGE: WhoStageSharing = {
    publicAccess: "--------",
    userGroupAccesses: [
        { id: "amcApprove1", access: "rwrw----" },
        { id: "egaspApprov", access: "r-r-----" },
        { id: "amcCapture1", access: "r-r-----" },
    ],
};

/** The EGASP WHO decision stage: only the EGASP admin group writes data. */
const EGASP_STAGE: WhoStageSharing = {
    publicAccess: "--------",
    userGroupAccesses: [
        { id: "egaspApprov", access: "rwrw----" },
        { id: "amcApprove1", access: "r-r-----" },
    ],
};

/** Synthetic hierarchy: ou1 (the key's org unit) is in region A, ou2 in region B, both under one root. */
const ORG_UNITS: Record<string, OrgUnitPath> = {
    ou1: { id: "ou1", path: "/root/regionA/ou1" },
    ou2: { id: "ou2", path: "/root/regionB/ou2" },
};
const GLOBAL_SCOPE: OrgUnitPath[] = [{ id: "root", path: "/root" }];
const REGION_A: OrgUnitPath[] = [{ id: "regionA", path: "/root/regionA" }];
const REGION_B: OrgUnitPath[] = [{ id: "regionB", path: "/root/regionB" }];

/** A global WHO/module admin of AMC (the key's module, capture at the root); no ALL authority is read or needed. */
const WHO: RepairUser = {
    id: "whouser0001",
    username: "who.operator",
    userGroups: [{ id: "amcApprove1" }],
    organisationUnits: GLOBAL_SCOPE,
};
/** A country data-capture account of AMC: in the approval list of AMC but with no write on the WHO stage. */
const COUNTRY: RepairUser = { id: "country0001", username: "country.user", userGroups: [{ id: "amcCapture1" }] };
/** A superuser of the shared instance (ALL) who is in no GLASS approval group. */
const SUPERUSER: RepairUser = { id: "superuser01", username: "widp.admin", userGroups: [{ id: "widpAdmins1" }] };
/** An admin of another module (EGASP). */
const OTHER_MODULE: RepairUser = { id: "egaspwho001", username: "egasp.who", userGroups: [{ id: "egaspApprov" }] };

const history: GlassDataSubmission["statusHistory"] = [
    { to: "NOT_COMPLETED", changedAt: "2026-10-01T00:00:00.000Z" },
    { from: "NOT_COMPLETED", to: "COMPLETE", changedAt: "2026-10-02T00:00:00.000Z" },
    { from: "COMPLETE", to: "PENDING_APPROVAL", changedAt: "2026-10-03T00:00:00.000Z" },
];

/** A submission that was PENDING_APPROVAL; the country then deleted that latest event: blocked until WHO repairs it. */
function blockedProgram(options: FakeOptions = {}) {
    const program = fakeProgram([submission(ID, { status: "PENDING_APPROVAL", statusHistory: history })], options);
    const events = (program.entity(ID)?.enrollments[0]?.events ?? []) as { event: string; occurredAt: string }[];
    const newest = [...events].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt)).at(-1);
    program.deleteEvent(newest?.event ?? "");
    const tail = [...events]
        .filter(event => event.event !== newest?.event)
        .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))
        .at(-1);
    return { program, tail: tail?.event ?? "", deleted: newest?.event ?? "" };
}

const input = (tail: string, overrides: Partial<RepairInput> = {}): RepairInput => ({
    id: ID,
    key: KEY,
    tail,
    to: "COMPLETE",
    reason: "TICKET-1",
    ...overrides,
});

async function setup(
    options: { program?: FakeOptions; user?: RepairUser; target?: "preprod" | "prod"; stage?: WhoStageSharing } = {}
) {
    const { program, tail } = blockedProgram(options.program);
    const repository = new GlassDataSubmissionProgramRepository(program.api, {} as never, [0, 0]);
    const auditDir = fs.mkdtempSync(path.join(os.tmpdir(), "repair-"));
    const log = vi.fn();
    const prod = options.target === "prod";
    const run = (execute: boolean, overrides: Partial<RepairRun> = {}, changes: Partial<RepairInput> = {}) =>
        runRepair({
            request: { target: prod ? "prod" : "preprod", expectedHost: prod ? PROD_HOST : PREPROD_HOST, execute },
            actualUrl: prod ? PROD_URL : PREPROD_URL,
            input: input(tail, changes),
            repository,
            readUser: async () => options.user ?? WHO,
            readModules: async () => MODULES,
            readWhoStageSharing: async () => options.stage ?? STAGE,
            readOrgUnit: async id => ORG_UNITS[id] ?? Promise.reject(new Error("HTTP 404")),
            confirm: async () => undefined,
            secrets: [],
            auditDir,
            log,
            ...overrides,
        });
    return { run, program, repository, tail, auditDir, log };
}

const eventsOf = (program: ReturnType<typeof fakeProgram>) =>
    (program.entity(ID)?.enrollments[0]?.events ?? []).filter((event: { deleted?: boolean }) => !event.deleted);

describe("repair: the plan is decided on what was read", () => {
    it("a blocked submission, the exact identity and the named newest event give one plan: from = that event's status", async () => {
        const { repository, tail } = await setup();
        const read = await repository.readForRepair(ID).toPromise();

        const planned = planRepair(read, WHO, input(tail));

        expect(read).toMatchObject({ kind: "FOUND", blocked: true, key: KEY });
        expect(planned).toMatchObject({ plan: { id: ID, from: "COMPLETE", to: "COMPLETE", stage: "COUNTRY" } });
    });

    it("a WHO status goes to the WHO stage", async () => {
        const { repository, tail } = await setup();
        const read = await repository.readForRepair(ID).toPromise();

        expect(planRepair(read, WHO, input(tail, { to: "APPROVED" }))).toMatchObject({
            plan: { stage: "WHO", to: "APPROVED" },
        });
    });

    it.each([
        ["no reason", WHO, WHO, { reason: " " }, /--reason/],
        ["another entity id", WHO, WHO, { id: "other000001" }, /not other000001|The entity read/],
        ["another key", WHO, WHO, { key: `${AMC_MODULE_ID}|ou1|2023` }, /holds the key/],
        ["a stale newest event", WHO, WHO, { tail: "someoldevent" }, /changed since the dry run/],
        ["a status that does not exist", WHO, WHO, { to: "DONE" }, /not a submission status/],
        ["a key that is not a key", WHO, WHO, { key: "nope" }, /not a submission key/],
    ])("refuses %s", async (_name, _who, user, changes, message) => {
        const { repository, tail } = await setup();
        const read = await repository.readForRepair(ID).toPromise();

        const planned = planRepair(read, user, input(tail, changes as Partial<RepairInput>));

        expect(planned).toMatchObject({ refusal: expect.stringMatching(message) });
    });

    it("refuses a submission that is not blocked, one that cannot be trusted, and one that is not there", async () => {
        const healthy = fakeProgram([submission(ID, { status: "COMPLETE", statusHistory: history.slice(0, 2) })]);
        const repository = new GlassDataSubmissionProgramRepository(healthy.api, {} as never, [0, 0]);
        const read = await repository.readForRepair(ID).toPromise();
        const tail = read.kind === "FOUND" ? read.tails[0]?.event ?? "" : "";

        expect(planRepair(read, WHO, input(tail))).toMatchObject({ refusal: expect.stringMatching(/not blocked/) });
        expect(planRepair({ kind: "ABSENT" }, WHO, input(tail))).toMatchObject({
            refusal: expect.stringMatching(/can be read/),
        });

        const edited = fakeProgram([submission(ID, { status: "COMPLETE", statusHistory: history.slice(0, 2) })]);
        edited.entity(ID)?.attributes.splice(0, 1, { attribute: "wrongattr", value: "x" });
        const editedRead = await new GlassDataSubmissionProgramRepository(edited.api, {} as never, [0, 0])
            .readForRepair(ID)
            .toPromise();
        expect(planRepair(editedRead, WHO, input(tail))).toMatchObject({
            refusal: expect.stringMatching(/holds the key/),
        });
    });
});

const REFUSAL = /not in a user group that both approves module AMC and is a WHO operator group/;

describe("repair: only a WHO operator group that approves the key's module may repair it (not ALL)", () => {
    it("A. a WHO/module admin of the key's module is allowed", () => {
        expect(authorizeRepair(WHO, MODULES, STAGE, KEY)).toEqual({});
    });

    it.each([
        ["B. a country data-capture account (in the AMC approval list, no WHO-stage write)", COUNTRY],
        ["C. a superuser (ALL) of the shared instance in no GLASS group", SUPERUSER],
        ["D. an admin of another module", OTHER_MODULE],
    ])("refuses %s", (_name, user) => {
        expect(authorizeRepair(user, MODULES, STAGE, KEY).refusal).toMatch(REFUSAL);
    });

    it("D. the module is the key's: an EGASP admin may repair an EGASP key, not an AMC one", () => {
        const egaspKey = dataSubmissionKey({ module: EGASP_MODULE_ID, orgUnit: "ou1", period: "2024" });
        expect(authorizeRepair(OTHER_MODULE, MODULES, EGASP_STAGE, egaspKey)).toEqual({});
        expect(authorizeRepair(WHO, MODULES, EGASP_STAGE, egaspKey).refusal).toMatch(/module EGASP/);
    });

    it("C. a user with the ALL authority is refused on the groups alone: the authorities are never read", () => {
        const withAll = { ...SUPERUSER, authorities: ["ALL"] } as RepairUser;
        expect(authorizeRepair(withAll, MODULES, STAGE, KEY).refusal).toMatch(REFUSAL);
    });

    it("G. no group that approves the module writes the WHO stage: refused even for its approver", () => {
        const onlyEgaspWrites: WhoStageSharing = {
            publicAccess: "--------",
            userGroupAccesses: [{ id: "egaspApprov", access: "rwrw----" }],
        };
        expect(authorizeRepair(WHO, MODULES, onlyEgaspWrites, KEY).refusal).toMatch(/is a WHO operator group/);
        const nobodyWrites: WhoStageSharing = { publicAccess: "--------", userGroupAccesses: [] };
        expect(authorizeRepair(WHO, MODULES, nobodyWrites, KEY).refusal).toMatch(/No user group may write/);
    });

    it.each([
        ["public data write", { ...STAGE, publicAccess: "rwrw----" }, /writable by everyone/],
        ["public access unreadable", { ...STAGE, publicAccess: undefined }, /public access could not be read/],
        ["group sharing missing", { publicAccess: "--------" }, /could not be read exactly/],
        [
            "a group without an id",
            { publicAccess: "--------", userGroupAccesses: [{ access: "rwrw----" }] },
            /could not be read exactly/,
        ],
        [
            "a garbled access string",
            { publicAccess: "--------", userGroupAccesses: [{ id: "amcApprove1", access: "yes" }] },
            /could not be read exactly/,
        ],
    ])("F. stage sharing that cannot be trusted refuses: %s", (_name, stage, message) => {
        expect(authorizeRepair(WHO, MODULES, stage as WhoStageSharing, KEY).refusal).toMatch(message);
        expect(whoOperatorGroups(stage as WhoStageSharing)).toHaveProperty("refusal");
    });

    it("lists exactly the groups with data write as the WHO operator groups", () => {
        expect(whoOperatorGroups(STAGE)).toEqual({ groups: ["amcApprove1"] });
    });

    it("G1. split membership is refused: an AMC approval-only group plus another module's WHO-stage writer group", async () => {
        // amcCapture1 approves AMC but cannot write the WHO stage; egaspApprov writes the WHO stage but approves EGASP only.
        const split: RepairUser = {
            id: "split000001",
            username: "split.user",
            userGroups: [{ id: "amcCapture1" }, { id: "egaspApprov" }],
        };

        expect(authorizeRepair(split, MODULES, STAGE, KEY).refusal).toMatch(REFUSAL);

        const { run, program } = await setup({ user: split });
        const result = await run(true);

        expect(result).toMatchObject({ outcome: "REFUSED", exitCode: 2 });
        expect(program.requests.searches).toHaveLength(0);
        expect(program.requests.posts).toHaveLength(0);
    });

    it("G2. with module approval, the WHO-stage group needs data write: rw------ (metadata only) is refused, r-rw---- (data only) qualifies", async () => {
        const stageWith = (access: string): WhoStageSharing => ({
            publicAccess: "--------",
            userGroupAccesses: [
                { id: "amcApprove1", access },
                { id: "egaspApprov", access: "rwrw----" },
            ],
        });
        const metadataOnly = stageWith("rw------");
        const dataOnly = stageWith("r-rw----");

        expect(whoOperatorGroups(metadataOnly)).toEqual({ groups: ["egaspApprov"] });
        expect(authorizeRepair(WHO, MODULES, metadataOnly, KEY).refusal).toMatch(/is a WHO operator group/);
        expect(whoOperatorGroups(dataOnly)).toEqual({ groups: ["amcApprove1", "egaspApprov"] });
        expect(authorizeRepair(WHO, MODULES, dataOnly, KEY)).toEqual({});

        const refused = await setup({ stage: metadataOnly });
        const result = await refused.run(true);
        expect(result).toMatchObject({ outcome: "REFUSED", exitCode: 2 });
        expect(refused.program.requests.posts).toHaveLength(0);
    });

    it.each([
        ["E. the account's groups were not read", { ...WHO, userGroups: undefined as never }, MODULES],
        ["E. a group without an id", { ...WHO, userGroups: [{}] as never }, MODULES],
        ["glass/modules was not read", WHO, undefined as never],
        ["the key's module is not in glass/modules", WHO, MODULES.filter(item => item.id !== AMC_MODULE_ID)],
        ["the module is there twice", WHO, [...MODULES, MODULES[0]] as GlassModule[]],
        [
            "the module has no approval groups",
            WHO,
            [{ ...MODULES[0], userGroups: { approveAccess: [], captureAccess: [] } }] as unknown as GlassModule[],
        ],
        ["the approval groups cannot be read", WHO, [{ ...MODULES[0], userGroups: {} }] as unknown as GlassModule[]],
    ])("refuses when membership cannot be established: %s", (_name, user, modules) => {
        expect(authorizeRepair(user as RepairUser, modules, STAGE, KEY).refusal).toBeTruthy();
    });

    it.each([
        ["B. a country account", { user: COUNTRY }],
        ["C. a superuser outside the GLASS groups", { user: SUPERUSER }],
        ["D. an admin of another module", { user: OTHER_MODULE }],
        ["G. a stage no approver of AMC can write", { stage: { publicAccess: "--------", userGroupAccesses: [] } }],
    ])("%s is refused with --execute: no read of the submission, no POST", async (_name, options) => {
        const { run, program } = await setup(options);

        const result = await run(true);

        expect(result).toMatchObject({ outcome: "REFUSED", exitCode: 2 });
        expect(program.requests.searches).toHaveLength(0);
        expect(program.requests.posts).toHaveLength(0);
    });

    it.each([
        ["E. the account read fails", { readUser: () => Promise.reject(new Error("timeout")) }],
        ["E. the glass/modules read fails", { readModules: () => Promise.reject(new Error("HTTP 500")) }],
        ["F. the stage sharing read fails", { readWhoStageSharing: () => Promise.reject(new Error("HTTP 403")) }],
    ])("%s: refused, no read of the submission, no POST", async (_name, overrides) => {
        const { run, program } = await setup();

        const result = await run(true, overrides as Partial<RepairRun>);

        expect(result).toMatchObject({ outcome: "REFUSED", exitCode: 2 });
        expect(fs.readFileSync(result.reportPath ?? "", "utf8")).toMatch(/the account cannot be checked/);
        expect(program.requests.searches).toHaveLength(0);
        expect(program.requests.posts).toHaveLength(0);
    });
});

describe("repair: a regional account repairs only in its region (capture org units, read from the server)", () => {
    const REGIONAL_A: RepairUser = { ...WHO, id: "regionA0001", username: "region.a", organisationUnits: REGION_A };
    const REGIONAL_B: RepairUser = { ...WHO, id: "regionB0001", username: "region.b", organisationUnits: REGION_B };
    const OUTSIDE = /outside the capture org units/;
    const UNKNOWN = /region is unknown/;

    it("same region: a region A admin of AMC may repair an AMC key of a region A country, and the run writes once", async () => {
        expect(authorizeRegion(REGIONAL_A, ORG_UNITS.ou1, KEY)).toEqual({});

        const { run, program } = await setup({ user: REGIONAL_A });
        const result = await run(true);

        expect(result).toMatchObject({ outcome: "SAVED", exitCode: 0 });
        expect(program.requests.posts).toHaveLength(1);
    });

    it("other region: a region B admin of AMC is refused before the submission is read; no POST", async () => {
        expect(authorizeRegion(REGIONAL_B, ORG_UNITS.ou1, KEY).refusal).toMatch(OUTSIDE);

        const { run, program } = await setup({ user: REGIONAL_B });
        const result = await run(true);

        expect(result).toMatchObject({ outcome: "REFUSED", exitCode: 2 });
        expect(fs.readFileSync(result.reportPath ?? "", "utf8")).toMatch(OUTSIDE);
        expect(program.requests.searches).toHaveLength(0);
        expect(program.requests.posts).toHaveLength(0);
    });

    it("global admin: capture at the root reaches every country under it, and nothing outside it", () => {
        expect(authorizeRegion(WHO, ORG_UNITS.ou1, KEY)).toEqual({});
        const ou2Key = dataSubmissionKey({ module: AMC_MODULE_ID, orgUnit: "ou2", period: "2024" });
        expect(authorizeRegion(WHO, ORG_UNITS.ou2, ou2Key)).toEqual({});
        // "Global" only where explicitly authorized: a capture root of another hierarchy does not reach this one.
        const otherTree = { ...WHO, organisationUnits: [{ id: "otherRoot", path: "/otherRoot" }] };
        expect(authorizeRegion(otherTree, ORG_UNITS.ou1, KEY).refusal).toMatch(OUTSIDE);
    });

    it("capture at a country does not reach its region or a sibling: deeper scope never widens", () => {
        const countryScope = { ...WHO, organisationUnits: [ORG_UNITS.ou2 as OrgUnitPath] };
        expect(authorizeRegion(countryScope, ORG_UNITS.ou1, KEY).refusal).toMatch(OUTSIDE);
        const regionKey = dataSubmissionKey({ module: AMC_MODULE_ID, orgUnit: "regionA", period: "2024" });
        const onlyOu1 = { ...WHO, organisationUnits: [ORG_UNITS.ou1 as OrgUnitPath] };
        expect(authorizeRegion(onlyOu1, { id: "regionA", path: "/root/regionA" }, regionKey).refusal).toMatch(OUTSIDE);
    });

    it.each([
        ["no capture org units read", { ...WHO, organisationUnits: undefined }, ORG_UNITS.ou1],
        ["an empty capture list", { ...WHO, organisationUnits: [] }, ORG_UNITS.ou1],
        ["a capture org unit without a path", { ...WHO, organisationUnits: [{ id: "root" }] as never }, ORG_UNITS.ou1],
        [
            "a capture path that does not end in its own id",
            { ...WHO, organisationUnits: [{ id: "regionA", path: "/root" }] },
            ORG_UNITS.ou1,
        ],
        ["the key's org unit has no path", WHO, { id: "ou1" }],
        ["the key's org unit was not returned", WHO, undefined],
        ["a malformed path", WHO, { id: "ou1", path: "root/regionA/ou1" }],
        ["a path with an empty segment", WHO, { id: "ou1", path: "/root//ou1" }],
    ])("missing or ambiguous region metadata refuses: %s", (_name, user, target) => {
        expect(authorizeRegion(user as RepairUser, target, KEY).refusal).toMatch(UNKNOWN);
    });

    it("the org unit read fails (403/404): refused, no read of the submission, no POST", async () => {
        const { run, program } = await setup({ user: REGIONAL_A });

        const result = await run(true, { readOrgUnit: () => Promise.reject(new Error("HTTP 404")) });

        expect(result).toMatchObject({ outcome: "REFUSED", exitCode: 2 });
        expect(fs.readFileSync(result.reportPath ?? "", "utf8")).toMatch(/key's org unit could not be read/);
        expect(program.requests.searches).toHaveLength(0);
        expect(program.requests.posts).toHaveLength(0);
    });

    it("a key whose org unit is not a plain id is refused without any org unit read (it would go into a URL)", async () => {
        const readOrgUnit = vi.fn(async (id: string) => ORG_UNITS[id] as OrgUnitPath);
        const { run, program } = await setup({ user: REGIONAL_A });

        const result = await run(true, { readOrgUnit }, { key: `${AMC_MODULE_ID}|..%2Fme|2024` });

        expect(result).toMatchObject({ outcome: "REFUSED", exitCode: 2 });
        expect(readOrgUnit).not.toHaveBeenCalled();
        expect(program.requests.posts).toHaveLength(0);
    });

    it("country user: refused even in its own country with --execute (module rule first, the region does not help)", async () => {
        const countryInOu1 = { ...COUNTRY, organisationUnits: [ORG_UNITS.ou1 as OrgUnitPath] };
        const readOrgUnit = vi.fn(async (id: string) => ORG_UNITS[id] as OrgUnitPath);
        const { run, program } = await setup({ user: countryInOu1 });

        const result = await run(true, { readOrgUnit });

        expect(result).toMatchObject({ outcome: "REFUSED", exitCode: 2 });
        expect(readOrgUnit).not.toHaveBeenCalled();
        expect(program.requests.posts).toHaveLength(0);
    });

    it("wrong module: a region A EGASP admin is refused on a region A AMC key", async () => {
        const egaspInA = { ...OTHER_MODULE, organisationUnits: REGION_A };
        expect(authorizeRegion(egaspInA, ORG_UNITS.ou1, KEY)).toEqual({});
        expect(authorizeRepair(egaspInA, MODULES, STAGE, KEY).refusal).toMatch(REFUSAL);

        const { run, program } = await setup({ user: egaspInA });
        expect(await run(true)).toMatchObject({ outcome: "REFUSED", exitCode: 2 });
        expect(program.requests.posts).toHaveLength(0);
    });

    it("forged region: a path for another org unit, or a look-alike prefix, is refused", () => {
        // The server answered for a different org unit than the key names.
        expect(authorizeRegion(REGIONAL_A, ORG_UNITS.ou2, KEY).refusal).toMatch(UNKNOWN);
        // A path that claims region A but does not end in the key's org unit.
        expect(authorizeRegion(REGIONAL_A, { id: "ou1", path: "/root/regionA" }, KEY).refusal).toMatch(UNKNOWN);
        // "regionAB" starts with the text "regionA" but is not under it: segments are compared, not text.
        const lookAlike = { id: "ou1", path: "/root/regionAB/ou1" };
        expect(authorizeRegion(REGIONAL_A, lookAlike, KEY).refusal).toMatch(OUTSIDE);
        // The ALL authority on the account is never read.
        const withAll = { ...REGIONAL_B, authorities: ["ALL"] } as RepairUser;
        expect(authorizeRegion(withAll, ORG_UNITS.ou1, KEY).refusal).toMatch(OUTSIDE);
    });

    it("forged key: an entity registered in another region but keyed to an in-region org unit is refused after the read", async () => {
        const { repository, tail } = await setup({ user: REGIONAL_A });
        const read = await repository.readForRepair(ID).toPromise();
        expect(read).toMatchObject({ kind: "FOUND", orgUnit: "ou1" });

        const registeredElsewhere = { ...read, orgUnit: "ou2" } as typeof read;
        expect(planRepair(registeredElsewhere, REGIONAL_A, input(tail))).toMatchObject({
            refusal: expect.stringMatching(/registered in org unit ou2, not in ou1/),
        });
    });
});

describe("repair: dry run is the default and writes nothing", () => {
    it("prints the events, the plan and the tail to give back; one entity read, not one POST; a report file", async () => {
        const { run, program, tail, auditDir } = await setup();

        const result = await run(false);

        expect(result).toMatchObject({ outcome: "DRY_RUN", exitCode: 0 });
        expect(program.requests.posts).toHaveLength(0);
        expect(program.requests.searches.every(search => search.trackedEntity === ID)).toBe(true);
        const report = fs.readFileSync(result.reportPath ?? "", "utf8");
        expect(report).toContain(tail);
        expect(report).toContain("Plan: append COUNTRY event COMPLETE -> COMPLETE");
        expect(fs.readdirSync(auditDir).some(file => file.endsWith(".json"))).toBe(true);
    });

    it("a refused plan is exit 2 even as a dry run, and says why", async () => {
        const { run, program } = await setup({ user: COUNTRY });

        const result = await run(false);

        expect(result).toMatchObject({ outcome: "REFUSED", exitCode: 2 });
        expect(program.requests.posts).toHaveLength(0);
    });
});

describe("repair: --execute is one write attempt", () => {
    it("appends one event after the newest live one, clears the block, and verifies it by reading", async () => {
        const { run, program } = await setup();
        const before = eventsOf(program).length;

        const result = await run(true);

        expect(result).toMatchObject({ outcome: "SAVED", exitCode: 0 });
        expect(program.requests.posts).toHaveLength(1);
        expect(eventsOf(program)).toHaveLength(before + 1);
        const read = await new GlassDataSubmissionProgramRepository(program.api, {} as never, [0, 0])
            .readForRepair(ID)
            .toPromise();
        expect(read).toMatchObject({ kind: "FOUND", blocked: false });
        expect(fs.readFileSync(result.reportPath ?? "", "utf8")).toContain("After: blocked=false");
    });

    it("the answer is lost and the event is not visible: one POST, COULD_NOT_VERIFY, never posted again, told not to run it again", async () => {
        const { run, program } = await setup({
            program: { ambiguousPost: { mode: "lose-response", persisted: false, times: 9 } },
        });

        const result = await run(true);

        expect(result).toMatchObject({ outcome: "COULD_NOT_VERIFY", exitCode: 1 });
        expect(program.requests.posts).toHaveLength(1);
        expect(result.audit?.failures[0]?.error).toMatch(/Do not run this again/);
        expect(result.audit?.failures[0]?.error).not.toMatch(/NOT_SAVED/);
    });

    it("a 5xx while the write was in fact stored is confirmed by the read-back: SAVED, one POST", async () => {
        const { run, program } = await setup({ program: { ambiguousPost: { mode: "http-500", persisted: true } } });

        const result = await run(true);

        expect(result).toMatchObject({ outcome: "SAVED", exitCode: 0 });
        expect(program.requests.posts).toHaveLength(1);
    });

    it("a definite refusal is NOT_SAVED, after one POST", async () => {
        const { run, program } = await setup({ program: { noWhoStageAccess: true } });

        const result = await run(true, {}, { to: "APPROVED" });

        expect(result).toMatchObject({ outcome: "NOT_SAVED", exitCode: 1 });
        expect(program.requests.posts).toHaveLength(1);
        expect(eventsOf(program)).toHaveLength(2);
    });

    it("H/I. exactly one submission is in scope and at most one write is planned: the plan names this id and key", async () => {
        const { run, program } = await setup();

        const result = await run(true);

        expect(result.audit).toMatchObject({ plannedCount: 1, attemptedCount: 1, scope: { id: ID, key: KEY } });
        expect(program.requests.posts).toHaveLength(1);
    });

    it("H. another submission's id or key is refused: no write", async () => {
        const { run, program } = await setup();

        expect((await run(true, {}, { id: "other000001" })).exitCode).toBe(2);
        expect((await run(true, {}, { key: `${AMC_MODULE_ID}|ou2|2024` })).exitCode).toBe(2);
        expect(program.requests.posts).toHaveLength(0);
    });

    it("J. an answer that is lost twice over is never replayed, whichever way it was lost", async () => {
        for (const mode of ["lose-response", "http-500"] as const) {
            const { run, program } = await setup({ program: { ambiguousPost: { mode, persisted: false, times: 9 } } });

            const result = await run(true);

            expect(result.outcome).toBe("COULD_NOT_VERIFY");
            expect(program.requests.posts).toHaveLength(1);
        }
    });

    it("a country account is refused before any write, even with --execute", async () => {
        const { run, program } = await setup({ user: COUNTRY });

        const result = await run(true);

        expect(result).toMatchObject({ outcome: "REFUSED", exitCode: 2 });
        expect(program.requests.posts).toHaveLength(0);
    });

    it("a newest event that changed since the dry run is refused, nothing is written", async () => {
        const { run, program } = await setup();

        const result = await run(true, {}, { tail: "staleevent01" });

        expect(result.exitCode).toBe(2);
        expect(program.requests.posts).toHaveLength(0);
    });

    it("on PROD it needs the typed phrase: none or a wrong one writes nothing, the right one writes once", async () => {
        const none = await setup({ target: "prod" });
        expect((await none.run(true)).exitCode).toBe(2);
        expect((await none.run(true, { confirm: async () => "yes" })).exitCode).toBe(2);
        expect(none.program.requests.posts).toHaveLength(0);

        const right = await setup({ target: "prod" });
        const result = await right.run(true, { confirm: async () => "PROD repair-submission-status 1" });
        expect(result.exitCode).toBe(0);
        expect(right.program.requests.posts).toHaveLength(1);
    });

    it("the instance must be the one named: a wrong host stops everything before any read", async () => {
        const { run, program } = await setup();

        await expect(
            run(true, { request: { target: "prod", expectedHost: PROD_HOST, execute: true } })
        ).rejects.toThrow(/configured for/);
        expect(program.requests.searches).toHaveLength(0);
    });
});

/**
 * A submission blocked not by a deleted event but by a WHO decision stored in a stage that is not its module's (a superuser,
 * an older import or a stage with wrong sharing can put one there). It never counts; it blocks that submission until a change
 * is appended after it, in the right stage, and the repair tool is the one way to do that.
 */
describe("repair: clearing a submission blocked by a decision in the wrong stage", () => {
    const strayDecision = (programStage: string, createdAt: string | undefined) => ({
        event: "strayEvent01",
        orgUnit: "ou1",
        programStage,
        occurredAt: "2026-10-04T00:00:00.000",
        status: "COMPLETED",
        deleted: false,
        ...(createdAt ? { createdAt, updatedAt: createdAt } : {}),
        updatedBy: { username: "other_admin" },
        dataValues: [
            { dataElement: dataSubmissionsProgramIds.whoDecision, value: "APPROVED" },
            { dataElement: dataSubmissionsProgramIds.decidedKey, value: KEY },
            { dataElement: dataSubmissionsProgramIds.previousStatus, value: "PENDING_APPROVAL" },
        ],
    });

    /** The country events of `history`, then one stray decision newer than all of them. */
    function strayProgram(stage: string, createdAt: string | undefined = "2026-11-15T00:00:00.000") {
        const program = fakeProgram([submission(ID, { status: "PENDING_APPROVAL", statusHistory: history })]);
        program.entity(ID)?.enrollments[0]?.events.push(strayDecision(stage, createdAt));
        const countryTail = (program.entity(ID)?.enrollments[0]?.events ?? [])
            .filter((event: { event: string }) => event.event !== "strayEvent01")
            .sort((a: { occurredAt: string }, b: { occurredAt: string }) => a.occurredAt.localeCompare(b.occurredAt))
            .at(-1) as { event: string };
        const repository = new GlassDataSubmissionProgramRepository(program.api, {} as never, [0, 0]);
        return { program, repository, tail: countryTail.event };
    }

    const runWith = (
        { program, repository, tail }: ReturnType<typeof strayProgram>,
        execute: boolean,
        changes: Partial<RepairInput> = {}
    ) =>
        runRepair({
            request: { target: "preprod", expectedHost: PREPROD_HOST, execute },
            actualUrl: PREPROD_URL,
            input: input(tail, { to: "PENDING_APPROVAL", ...changes }),
            repository,
            readUser: async () => WHO,
            readModules: async () => MODULES,
            readWhoStageSharing: async () => STAGE,
            readOrgUnit: async id => ORG_UNITS[id] as OrgUnitPath,
            confirm: async () => undefined,
            secrets: [],
            auditDir: fs.mkdtempSync(path.join(os.tmpdir(), "repair-")),
            log: vi.fn(),
        }).then(result => ({ result, program }));

    it.each([
        ["the closed first stage", dataSubmissionsProgramIds.legacyWhoStage],
        ["another module's stage", whoStageOfModule(EGASP_MODULE_ID) as string],
        ["the stage reserved for EAR", RESERVED_EAR_WHO_STAGE],
    ])(
        "a decision in %s blocks the submission and the repair follows the newest event that counts",
        async (_name, stage) => {
            const { repository, tail } = strayProgram(stage);

            const read = await repository.readForRepair(ID).toPromise();

            // The stray decision is the newest event by date, but it never counts: the tail is the last country change.
            expect(read).toMatchObject({
                kind: "FOUND",
                blocked: true,
                problem: expect.stringMatching(/does not count/),
            });
            expect(read.kind === "FOUND" && read.tails.map(item => item.event)).toEqual([tail]);
            expect(planRepair(read, WHO, input(tail, { to: "PENDING_APPROVAL" }))).toMatchObject({
                plan: { from: "PENDING_APPROVAL", to: "PENDING_APPROVAL", stage: "COUNTRY" },
            });
        }
    );

    it("--execute appends one event and the block is gone; the stray decision is still stored and still not counted", async () => {
        const setUp = strayProgram(dataSubmissionsProgramIds.legacyWhoStage);

        const { result, program } = await runWith(setUp, true);

        expect(result).toMatchObject({ outcome: "SAVED", exitCode: 0 });
        expect(program.requests.posts).toHaveLength(1);
        const after = await setUp.repository.readForRepair(ID).toPromise();
        expect(after).toMatchObject({ kind: "FOUND", blocked: false });
        expect(eventsOf(program).some((event: { event: string }) => event.event === "strayEvent01")).toBe(true);
        expect(program.stored()[0]?.status).toBe("PENDING_APPROVAL");
    });

    it("refuses a repair that names the stray decision as the newest event: it is not the tail", async () => {
        const setUp = strayProgram(dataSubmissionsProgramIds.legacyWhoStage);

        const { result, program } = await runWith(setUp, true, { tail: "strayEvent01" });

        expect(result).toMatchObject({ outcome: "REFUSED", exitCode: 2 });
        expect(program.requests.posts).toHaveLength(0);
    });

    it("a stray decision whose server time is missing stays blocking: it cannot be shown to be older", async () => {
        const setUp = strayProgram(dataSubmissionsProgramIds.legacyWhoStage, undefined);

        const read = await setUp.repository.readForRepair(ID).toPromise();

        expect(read).toMatchObject({ kind: "FOUND", blocked: true });
    });

    it("a repair of an EAR key is refused while EAR has no stage: nothing can be appended for it", async () => {
        const setUp = strayProgram(RESERVED_EAR_WHO_STAGE);
        const earKey = "earModule01|ou1|2024";

        const { result, program } = await runWith(setUp, true, { key: earKey, to: "APPROVED" });

        expect(result).toMatchObject({ outcome: "REFUSED", exitCode: 2 });
        expect(program.requests.posts).toHaveLength(0);
    });

    it("the sharing that authorises a repair is that of the key's own module stage, never another's", () => {
        const egaspKey = dataSubmissionKey({ module: EGASP_MODULE_ID, orgUnit: "ou1", period: "2024" });

        expect(whoStageOfKey(KEY)).toBe(whoStageOfModule(AMC_MODULE_ID));
        expect(whoStageOfKey(egaspKey)).toBe(whoStageOfModule(EGASP_MODULE_ID));
        expect(whoStageOfKey(KEY)).not.toBe(whoStageOfKey(egaspKey));
        expect(whoStageOfKey("earModule01|ou1|2024")).toBeUndefined();
        expect(whoStageOfKey("not a key")).toBeUndefined();
    });
});
