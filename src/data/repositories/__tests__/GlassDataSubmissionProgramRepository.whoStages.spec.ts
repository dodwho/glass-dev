import { Future } from "../../../domain/entities/Future";
import { GlassDataSubmission } from "../../../domain/entities/GlassDataSubmission";
import {
    AMC_MODULE_ID,
    AMR_FUNGAL_MODULE_ID,
    AMR_INDIVIDUAL_MODULE_ID,
    AMR_MODULE_ID,
    EGASP_MODULE_ID,
} from "../../../domain/entities/GlassMetadataReferences";
import { DataStoreClient } from "../../data-store/DataStoreClient";
import { GlassDataSubmissionProgramRepository } from "../GlassDataSubmissionProgramRepository";
import { dataSubmissionsProgramIds as ids, whoStageOfModule } from "../utils/dataSubmissionsProgram";
import { fakeProgram } from "./fakeSubmissionsProgram";
import { changedBy, submission } from "./glassDataSubmissionsContract";

/**
 * One WHO decision stage per module (owner direction of 9 Dec 2026). The server lets only that module's admin group write
 * its stage; these tests pin what the app does around that: it writes a module's decision to its own stage and no other,
 * it never counts a decision found in a stage that is not the module's, and a module with no stage cannot be decided.
 */
const repositoryFor = (program: ReturnType<typeof fakeProgram>) =>
    new GlassDataSubmissionProgramRepository(program.api, {
        listCollection: () => Future.success([]),
    } as unknown as DataStoreClient);

const MODULES = [
    ["AMC", AMC_MODULE_ID],
    ["AMR - Individual", AMR_INDIVIDUAL_MODULE_ID],
    ["AMR", AMR_MODULE_ID],
    ["AMR - Fungal", AMR_FUNGAL_MODULE_ID],
    ["EGASP", EGASP_MODULE_ID],
] as const;

const pending = (module: string, id = "ds1"): GlassDataSubmission =>
    submission(id, {
        module,
        status: "PENDING_APPROVAL",
        statusHistory: [{ to: "PENDING_APPROVAL", changedAt: "2024-01-01T00:00:00.000Z" }],
    });

const APPROVE = { from: ["PENDING_APPROVAL" as const], to: "APPROVED" as const };

describe("a WHO decision is written to the stage of its module and no other", () => {
    it.each(MODULES)("%s: approval goes to its own stage", async (_name, module) => {
        const program = fakeProgram([pending(module)]);

        await repositoryFor(program).changeStatus("ds1", APPROVE, changedBy).toPromise();

        const events = program.requests.posts.flatMap(post => post.request.events ?? []);
        expect(events).toHaveLength(1);
        expect(events[0].programStage).toBe(whoStageOfModule(module));
        expect(events[0].programStage).not.toBe(ids.legacyWhoStage);
        expect(events[0].programStage).not.toBe(ids.countryStage);
        expect(program.stored()[0]?.status).toBe("APPROVED");
    });

    it("gives the six modules six different stages: Individual and Fungal share code, not a stage", () => {
        const stages = MODULES.map(([, module]) => whoStageOfModule(module));
        expect(new Set(stages).size).toBe(MODULES.length);
        expect(whoStageOfModule(AMR_INDIVIDUAL_MODULE_ID)).not.toBe(whoStageOfModule(AMR_FUNGAL_MODULE_ID));
    });

    it("a country change still goes to the country stage, for every module", async () => {
        for (const [, module] of MODULES) {
            const program = fakeProgram([
                submission("ds1", {
                    module,
                    status: "COMPLETE",
                    statusHistory: [{ to: "COMPLETE", changedAt: "2024-01-01T00:00:00.000Z" }],
                }),
            ]);

            await repositoryFor(program)
                .changeStatus("ds1", { from: ["COMPLETE"], to: "PENDING_APPROVAL" }, changedBy)
                .toPromise();

            expect(program.requests.posts[0]?.request.events[0].programStage).toBe(ids.countryStage);
        }
    });

    it("refuses a decision for a module with no WHO stage (EAR until its id is added), posting nothing", async () => {
        const program = fakeProgram([pending("moduleWithoutStage")]);

        const result = await repositoryFor(program).changeStatus("ds1", APPROVE, changedBy).runAsync();

        expect(result.error).toMatch(/has no WHO decision stage/);
        expect(program.requests.posts).toHaveLength(0);
        expect(program.stored()[0]?.status).toBe("PENDING_APPROVAL");
    });
});

describe("a country account or another module's admin is refused by the server on every module stage", () => {
    it.each(MODULES)("%s: a refused write stores nothing and the status stays", async (_name, module) => {
        // The fake refuses any write to a WHO stage with E1095, as DHIS2 does for an account with no data write on it.
        const program = fakeProgram([pending(module)], { noWhoStageAccess: true });

        const result = await repositoryFor(program).changeStatus("ds1", APPROVE, changedBy).runAsync();

        expect(result.error).toContain("E1095");
        expect(result.error).toContain(whoStageOfModule(module));
        expect(program.stored()[0]?.status).toBe("PENDING_APPROVAL");
    });
});

/** A decision event of any stage, created by the server after the seeded events (1 Nov) and before the fake server clock (1 Dec). */
const strayDecision = (programStage: string, key: string, createdAt = "2026-11-15T00:00:00.000") => ({
    event: "strayEvent01",
    orgUnit: "ou1",
    programStage,
    occurredAt: "2024-02-01T00:00:00.000",
    status: "COMPLETED",
    deleted: false,
    createdAt,
    updatedAt: createdAt,
    updatedBy: { username: "other_admin" },
    dataValues: [
        { dataElement: ids.whoDecision, value: "APPROVED" },
        { dataElement: ids.decidedKey, value: key },
        { dataElement: ids.previousStatus, value: "PENDING_APPROVAL" },
    ],
});

describe("a decision found in a stage that is not the module's never counts", () => {
    const key = `${AMC_MODULE_ID}|ou1|2024`;
    const read = (program: ReturnType<typeof fakeProgram>) =>
        repositoryFor(program).getDataSubmissionsByModuleAndOU(AMC_MODULE_ID, "ou1").runAsync();

    it.each([
        ["another module's stage (Individual)", whoStageOfModule(AMR_INDIVIDUAL_MODULE_ID)],
        ["the closed first stage", ids.legacyWhoStage],
    ])("%s: the submission stays PENDING_APPROVAL and is blocked, not approved", async (_name, stage) => {
        const program = fakeProgram([pending(AMC_MODULE_ID)]);
        program.entity("ds1")?.enrollments[0]?.events.push(strayDecision(stage as string, key));

        const result = await read(program);

        expect(result.data?.submissions.map(item => item.status) ?? []).not.toContain("APPROVED");
        expect(result.data?.blocked).toHaveLength(1);
        expect(result.data?.blocked[0]?.diagnostic).toMatch(/does not count/);
    });

    it("the same decision in the module's own stage counts (the control)", async () => {
        const program = fakeProgram([pending(AMC_MODULE_ID)]);
        program
            .entity("ds1")
            ?.enrollments[0]?.events.push(strayDecision(whoStageOfModule(AMC_MODULE_ID) as string, key));

        const result = await read(program);

        expect(result.data?.blocked).toEqual([]);
        expect(result.data?.submissions[0]?.status).toBe("APPROVED");
    });

    it("a status change appended after it in the right stage clears the block, and the decision still never counts", async () => {
        const program = fakeProgram([pending(AMC_MODULE_ID)]);
        program.entity("ds1")?.enrollments[0]?.events.push(strayDecision(ids.legacyWhoStage, key));
        expect((await read(program)).data?.blocked).toHaveLength(1);

        // The repair: one event after the newest one that counts, in the stage that does.
        const repaired = await repositoryFor(program)
            .appendRepairStatus({
                id: "ds1",
                key,
                enrollment: program.entity("ds1")?.enrollments[0]?.enrollment ?? "",
                from: "PENDING_APPROVAL",
                to: "PENDING_APPROVAL",
                changedBy,
            })
            .toPromise();

        expect(repaired.result).toBe("SAVED");
        const after = await read(program);
        expect(after.data?.blocked).toEqual([]);
        expect(after.data?.submissions[0]?.status).toBe("PENDING_APPROVAL");
    });

    it("a wrong-stage decision of an older server time does not block a later change that counts", async () => {
        const program = fakeProgram([pending(AMC_MODULE_ID)]);
        program
            .entity("ds1")
            ?.enrollments[0]?.events.push(strayDecision(ids.legacyWhoStage, key, "2026-10-01T00:00:00.000"));

        const result = await read(program);

        expect(result.data?.blocked).toEqual([]);
        expect(result.data?.submissions[0]?.status).toBe("PENDING_APPROVAL");
    });

    it("a module with no stage: a decision in any WHO stage blocks it and never counts", async () => {
        const program = fakeProgram([pending("moduleWithoutStage")]);
        program
            .entity("ds1")
            ?.enrollments[0]?.events.push(
                strayDecision(whoStageOfModule(AMC_MODULE_ID) as string, "moduleWithoutStage|ou1|2024")
            );

        const result = await repositoryFor(program)
            .getDataSubmissionsByModuleAndOU("moduleWithoutStage", "ou1")
            .runAsync();

        expect(result.data?.submissions.map(item => item.status) ?? []).not.toContain("APPROVED");
        expect(result.data?.blocked).toHaveLength(1);
    });
});
