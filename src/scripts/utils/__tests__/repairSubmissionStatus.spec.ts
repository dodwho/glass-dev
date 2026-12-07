import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { vi } from "vitest";
import { GlassDataSubmission } from "../../../domain/entities/GlassDataSubmission";
import { GlassDataSubmissionProgramRepository } from "../../../data/repositories/GlassDataSubmissionProgramRepository";
import { dataSubmissionKey } from "../../../data/repositories/utils/dataSubmissionsProgram";
import { FakeOptions, fakeProgram } from "../../../data/repositories/__tests__/fakeSubmissionsProgram";
import { submission } from "../../../data/repositories/__tests__/glassDataSubmissionsContract";
import { GlassModule } from "../../../domain/entities/GlassModule";
import {
    authorizeRepair,
    planRepair,
    RepairInput,
    RepairRun,
    RepairUser,
    runRepair,
    whoOperatorGroups,
    WhoStageSharing,
} from "../repairSubmissionStatus";

const PREPROD_URL = "https://portal-uat.who.int/dhis2-indiv";
const PREPROD_HOST = "portal-uat.who.int/dhis2-indiv";
const PROD_URL = "https://extranet.who.int/dhis2-indiv";
const PROD_HOST = "extranet.who.int/dhis2-indiv";
const ID = "subm0000001";
const KEY = dataSubmissionKey({ module: "AMC", orgUnit: "ou1", period: "2024" });

/**
 * glass/modules as the WHO apps read it. AMC's approval list holds the module admin group AND the country group
 * "AMR-AMC data capture" (the real quirk): only the first is a WHO decision-stage writer.
 */
const MODULES = [
    {
        id: "AMC",
        name: "AMC",
        userGroups: {
            approveAccess: [{ id: "amcApprove1" }, { id: "amcCapture1" }],
            captureAccess: [{ id: "amcCapture1" }],
        },
    },
    {
        id: "EGASP",
        name: "EGASP",
        userGroups: { approveAccess: [{ id: "egaspApprov" }], captureAccess: [{ id: "egaspCaptur" }] },
    },
] as unknown as GlassModule[];

/** The WHO decision stage as in the PREPROD snapshot: the module admin groups write data, public none, no country group. */
const STAGE: WhoStageSharing = {
    publicAccess: "--------",
    userGroupAccesses: [
        { id: "amcApprove1", access: "rwrw----" },
        { id: "egaspApprov", access: "rwrw----" },
        { id: "amcCapture1", access: "r-r-----" },
    ],
};

/** A WHO/module admin of AMC (the key's module); no ALL authority is read or needed. */
const WHO: RepairUser = { id: "whouser0001", username: "who.operator", userGroups: [{ id: "amcApprove1" }] };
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
        ["another key", WHO, WHO, { key: "AMC|ou1|2023" }, /holds the key/],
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
        const egaspKey = dataSubmissionKey({ module: "EGASP", orgUnit: "ou1", period: "2024" });
        expect(authorizeRepair(OTHER_MODULE, MODULES, STAGE, egaspKey)).toEqual({});
        expect(authorizeRepair(WHO, MODULES, STAGE, egaspKey).refusal).toMatch(/module EGASP/);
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
        expect(whoOperatorGroups(STAGE)).toEqual({ groups: ["amcApprove1", "egaspApprov"] });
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
        ["the key's module is not in glass/modules", WHO, MODULES.filter(item => item.id !== "AMC")],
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
        expect((await run(true, {}, { key: "AMC|ou2|2024" })).exitCode).toBe(2);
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
