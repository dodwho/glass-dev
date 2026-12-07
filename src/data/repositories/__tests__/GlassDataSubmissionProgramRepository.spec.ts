import _ from "lodash";
import { Future } from "../../../domain/entities/Future";
import { GlassDataSubmission } from "../../../domain/entities/GlassDataSubmission";
import { GlassModule } from "../../../domain/entities/GlassModule";
import { DataStoreClient } from "../../data-store/DataStoreClient";
import { GlassDataSubmissionProgramRepository } from "../GlassDataSubmissionProgramRepository";
import {
    dataSubmissionKey,
    dataSubmissionsProgramIds as ids,
    toStageEvent,
    toTrackedEntity,
} from "../utils/dataSubmissionsProgram";
import { submissionEntityId } from "../utils/submissionId";
import { fakeProgram } from "./fakeSubmissionsProgram";
import {
    changedBy,
    ContractHarness,
    describeDataSubmissionsContract,
    submission,
} from "./glassDataSubmissionsContract";

function dataStoreWithModules(modules: Pick<GlassModule, "id" | "name">[]): DataStoreClient {
    return { listCollection: () => Future.success(modules) } as unknown as DataStoreClient;
}

const makeHarness = (
    initial: GlassDataSubmission[],
    modules: Pick<GlassModule, "id" | "name">[] = []
): ContractHarness => {
    const program = fakeProgram(initial);
    return {
        repository: new GlassDataSubmissionProgramRepository(program.api, dataStoreWithModules(modules)),
        stored: program.stored,
        writes: program.writes,
        createdId: candidate => submissionEntityId(dataSubmissionKey(candidate)),
    };
};

describeDataSubmissionsContract("Program adapter", makeHarness);

describe("GlassDataSubmissionProgramRepository", () => {
    const repositoryFor = (program: ReturnType<typeof fakeProgram>) =>
        new GlassDataSubmissionProgramRepository(program.api, dataStoreWithModules([]));

    it("names the org unit and the key in every search, never asks for all org units", async () => {
        const program = fakeProgram([submission("a")]);
        const repository = repositoryFor(program);

        await repository.getSpecificDataSubmission("AMC", "ou1", "2024").toPromise();
        await repository.getDataSubmissionsByModuleAndOU("AMC", "ou1").toPromise();
        await repository.getOpenDataSubmissionsByOU("ou1", "2024").toPromise();

        expect(program.requests.searches.map(({ ouMode, orgUnit, filter }) => ({ ouMode, orgUnit, filter }))).toEqual([
            { ouMode: "SELECTED", orgUnit: "ou1", filter: `${ids.keyAttribute}:eq:AMC|ou1|2024` },
            { ouMode: "SELECTED", orgUnit: "ou1", filter: `${ids.keyAttribute}:sw:AMC|` },
            { ouMode: "SELECTED", orgUnit: "ou1", filter: `${ids.keyAttribute}:ew:|2024` },
        ]);
    });

    it("reads every page when an org unit holds more submissions than one page", async () => {
        const many = _.range(0, 501).map(index => submission(`id${index}`, { period: `${2000 + index}` }));
        const repository = repositoryFor(fakeProgram(many));

        const found = await repository.getDataSubmissionsByModuleAndOU("AMC", "ou1").toPromise();

        expect(found).toHaveLength(501);
    });

    it("shows an org unit outside the user's scope as an error, and creates nothing", async () => {
        const program = fakeProgram([], { searchableOrgUnits: ["ou1"] });
        const repository = repositoryFor(program);

        const read = await repository.getSpecificDataSubmission("AMC", "ou9", "2024").runAsync();
        const create = await repository.getOrCreate(submission("new", { orgUnit: "ou9" })).runAsync();

        expect(read.error).toBe("Organisation unit is not part of the search scope");
        expect(create.error).toBe("Organisation unit is not part of the search scope");
        expect(program.writes()).toBe(0);
    });

    it("returns the submission another tab created first, when DHIS2 refuses the second one for its key", async () => {
        const program = fakeProgram([], { createdByOtherTab: submission("winner") });

        const result = await repositoryFor(program).getOrCreate(submission("mine")).toPromise();

        expect(result.id).toBe("winner");
        expect(program.stored().map(ds => ds.id)).toEqual(["winner"]);
    });

    it("returns the same submission as the other tab when DHIS2 accepts two simultaneous creations of one key", async () => {
        const program = fakeProgram([], { createdByOtherTab: submission("aOther"), duplicateKeysAccepted: true });

        const result = await repositoryFor(program).getOrCreate(submission("zMine")).toPromise();

        // Both are stored (the server accepted the duplicate key); every reader picks the lowest id of equal histories.
        const mine = submissionEntityId(dataSubmissionKey(submission("zMine")));
        expect(result.id).toBe([mine, "aOther"].sort()[0]);
        expect(program.stored().map(ds => ds.id)).toEqual(["aOther", mine]);
    });

    it("adds one event on the existing enrolment for a status change, with the previous status and who changed it", async () => {
        const program = fakeProgram([
            submission("ds1", {
                status: "COMPLETE",
                statusHistory: [{ to: "COMPLETE", changedAt: "2024-01-01T00:00:00.000Z" }],
            }),
        ]);
        await repositoryFor(program)
            .changeStatus("ds1", { from: ["COMPLETE"], to: "PENDING_APPROVAL" }, changedBy)
            .toPromise();

        const { params, request } = program.requests.posts[0] ?? {};
        expect(params).toEqual({ importStrategy: "CREATE", atomicMode: "ALL" });
        expect(request.trackedEntities).toBeUndefined();
        expect(request.events).toHaveLength(1);
        expect(request.events[0]).toEqual(
            expect.objectContaining({
                trackedEntity: "ds1",
                programStage: ids.countryStage,
                orgUnit: "ou1",
                dataValues: expect.arrayContaining([
                    { dataElement: ids.countryStatus, value: "PENDING_APPROVAL" },
                    { dataElement: ids.previousStatus, value: "COMPLETE" },
                    { dataElement: ids.originalChangedBy, value: "some.user (userId12345)" },
                ]),
            })
        );
        expect(request.events[0].enrollment).toBe(program.entity("ds1")?.enrollments[0]?.enrollment);
    });

    it("shows a refused write to the WHO decision stage as an error with DHIS2's reason, and changes nothing", async () => {
        const program = fakeProgram(
            [
                submission("ds1", {
                    status: "PENDING_APPROVAL",
                    statusHistory: [{ to: "PENDING_APPROVAL", changedAt: "2024-01-01T00:00:00.000Z" }],
                }),
            ],
            { noWhoStageAccess: true }
        );

        const result = await repositoryFor(program)
            .changeStatus("ds1", { from: ["PENDING_APPROVAL"], to: "APPROVED" }, changedBy)
            .runAsync();

        expect(result.error).toContain("E1095");
        expect(result.error).toContain("no data write access to ProgramStage");
        expect(program.stored()[0]?.status).toBe("PENDING_APPROVAL");
    });

    it("names a submission whose key a country edited after the WHO decision, and changes nothing", async () => {
        const program = fakeProgram([
            submission("approved123", {
                period: "2022",
                status: "APPROVED",
                statusHistory: [
                    { to: "PENDING_APPROVAL", changedAt: "2024-01-01T00:00:00.000Z" },
                    { from: "PENDING_APPROVAL", to: "APPROVED", changedAt: "2024-02-01T00:00:00.000Z" },
                ],
            }),
        ]);
        const attribute = program.entity("approved123")?.attributes[0];
        if (attribute) attribute.value = "AMC|ou1|2023"; // the edit DHIS2 accepts from a country account
        const repository = repositoryFor(program);

        const read = await repository.getSpecificDataSubmission("AMC", "ou1", "2023").runAsync();
        const change = await repository
            .changeStatus("approved123", { from: ["APPROVED"], to: "PENDING_UPDATE_APPROVAL" }, changedBy)
            .runAsync();

        expect(read.error).toMatch(/approved123: .*WHO decision .* was made on AMC\|ou1\|2022/);
        expect(change.error).toMatch(/approved123/);
        expect(program.writes()).toBe(0);
    });

    it("names a submission a country registered in its own org unit with another country's key", async () => {
        const program = fakeProgram([submission("own12345678")]);
        program.add({ ...(toTrackedEntity(submission("squat123456", { orgUnit: "ou2" })) as any), orgUnit: "ou1" });

        const result = await repositoryFor(program).getDataSubmissionsByModuleAndOU("AMC", "ou1").runAsync();

        expect(result.error).toMatch(/squat123456: its key AMC\|ou2\|2024 names org unit ou2.*registered in ou1/);
    });

    it("asks DHIS2 for the org unit each submission is registered in", async () => {
        const program = fakeProgram([submission("a")]);

        await repositoryFor(program).getDataSubmissionsByModuleAndOU("AMC", "ou1").toPromise();

        expect(program.requests.searches[0]?.fields).toEqual(expect.objectContaining({ orgUnit: true }));
    });

    it("D-g3: reads a submission that also holds an event of a stage the app does not know, with its real status, and names nothing", async () => {
        const read = async (withFutureStage: boolean) => {
            const program = fakeProgram([]);
            const entity = JSON.parse(
                JSON.stringify(
                    toTrackedEntity(
                        submission("a", {
                            status: "COMPLETE",
                            statusHistory: [
                                { to: "NOT_COMPLETED", changedAt: "2024-01-01T00:00:00.000Z" },
                                { from: "NOT_COMPLETED", to: "COMPLETE", changedAt: "2024-02-01T00:00:00.000Z" },
                            ],
                        })
                    )
                )
            );
            const events: any[] = entity.enrollments[0].events;
            if (withFutureStage)
                events.push({
                    ...events[0],
                    programStage: "FutureStg01", // the same synthetic id as the d2-reports test
                    occurredAt: "2030-01-01T00:00:00.000",
                    dataValues: [{ dataElement: ids.countryStatus, value: "REJECTED" }],
                });
            program.add(entity);
            return repositoryFor(program).getDataSubmissionsByModuleAndOU("AMC", "ou1").runAsync();
        };

        const without = await read(false);
        const withFuture = await read(true);

        expect(withFuture.error).toBeUndefined();
        expect(withFuture.data).toEqual(without.data);
        expect(withFuture.data?.[0]?.status).toBe("COMPLETE");
    });

    it("names the entities that cannot be read as a submission (bad key, no status), instead of leaving them out", async () => {
        const program = fakeProgram([submission("a")]);
        const entity = (trackedEntity: string, key: string, events: any[]) => ({
            trackedEntity,
            orgUnit: "ou1",
            attributes: [{ attribute: ids.keyAttribute, value: key }],
            enrollments: [{ enrollment: `enrol${trackedEntity}`, program: ids.program, events }],
        });
        program.add(entity("badKey12345", "AMC|ou1", [])); // key lacks the period
        program.add(entity("noEvents123", "AMC|ou1|2023", [])); // no status change at all

        const result = await repositoryFor(program).getDataSubmissionsByModuleAndOU("AMC", "ou1").runAsync();

        expect(result.error).toContain("badKey12345");
        expect(result.error).toContain("noEvents123");
    });
});

/**
 * R-27: a country account may edit the key of its own entity (DEV, 6 Nov 2026). The search for the exact key then finds
 * nothing, and opening the page must not create a second submission beside the edited one.
 */
describe("GlassDataSubmissionProgramRepository: opening a page beside an edited key", () => {
    const repositoryFor = (program: ReturnType<typeof fakeProgram>) =>
        new GlassDataSubmissionProgramRepository(program.api, dataStoreWithModules([]));
    const editKey = (program: ReturnType<typeof fakeProgram>, id: string, key: string) => {
        const attribute = program.entity(id)?.attributes[0];
        if (attribute) attribute.value = key;
    };

    it("A: refuses to create, names the entity and writes nothing when the country keyed its entity to another country", async () => {
        const program = fakeProgram([submission("edited12345", { status: "COMPLETE" })]);
        editKey(program, "edited12345", "AMC|ou2|2024");

        const result = await repositoryFor(program).getOrCreate(submission("new12345678")).runAsync();

        expect(result.error).toMatch(/edited12345: its key AMC\|ou2\|2024 names org unit ou2.*registered in ou1/);
        expect(program.writes()).toBe(0);
        expect(program.stored().map(ds => ds.id)).toEqual(["edited12345"]);
    });

    it("B: refuses to create and writes nothing when the country moved a decided submission to another period", async () => {
        const program = fakeProgram([
            submission("approved123", {
                period: "2022",
                status: "APPROVED",
                statusHistory: [
                    { to: "PENDING_APPROVAL", changedAt: "2024-01-01T00:00:00.000Z" },
                    { from: "PENDING_APPROVAL", to: "APPROVED", changedAt: "2024-02-01T00:00:00.000Z" },
                ],
            }),
        ]);
        editKey(program, "approved123", "AMC|ou1|2023");

        const result = await repositoryFor(program)
            .getOrCreate(submission("new12345678", { period: "2022" }))
            .runAsync();

        expect(result.error).toMatch(/approved123: .*WHO decision .* was made on AMC\|ou1\|2022/);
        expect(program.writes()).toBe(0);
    });

    it("C (known limit): an edit inside the org unit with no WHO decision cannot be told from a real record, so the old period's page still creates", async () => {
        const program = fakeProgram([submission("moved123456", { period: "2022", status: "COMPLETE" })]);
        editKey(program, "moved123456", "AMC|ou1|2023");

        const created = await repositoryFor(program)
            .getOrCreate(submission("new12345678", { period: "2022" }))
            .toPromise();

        const newId = submissionEntityId(dataSubmissionKey(submission("new12345678", { period: "2022" })));
        expect(created.id).toBe(newId);
        expect(program.stored().map(ds => ds.id)).toEqual(["moved123456", newId]);
    });

    it("still creates when every entity of the org unit is trusted, and never searches outside the org unit", async () => {
        const program = fakeProgram([
            submission("other123456", { period: "2023" }),
            submission("fra", { orgUnit: "ou2" }),
        ]);

        const created = await repositoryFor(program).getOrCreate(submission("new12345678")).toPromise();

        const newId = submissionEntityId(dataSubmissionKey(submission("new12345678")));
        expect(created.id).toBe(newId);
        // Searches by key or org unit stay in the org unit; the only other read asks for the one derived uid.
        const searches = program.requests.searches;
        expect(
            searches
                .filter(search => !search.trackedEntity)
                .every(search => search.ouMode === "SELECTED" && search.orgUnit === "ou1")
        ).toBe(true);
        expect(searches.filter(search => search.trackedEntity).map(search => search.trackedEntity)).toEqual([newId]);
    });

    it("is not blocked by an untrusted entity of another org unit", async () => {
        const program = fakeProgram([submission("edited12345", { orgUnit: "ou2" })]);
        editKey(program, "edited12345", "AMC|ou3|2024");

        const created = await repositoryFor(program).getOrCreate(submission("new12345678")).toPromise();

        expect(created.id).toBe(submissionEntityId(dataSubmissionKey(submission("new12345678"))));
    });
});

/**
 * MF-10 (stock DHIS2 2.41.10.1, lab 4 Dec 2026): a country can delete its own COMPLETED country-stage event, the row stays
 * with `deleted: true`, and `includeDeleted=true` returns it. A deleted status must never roll the status back unseen.
 */
describe("GlassDataSubmissionProgramRepository: deleted status events (MF-10)", () => {
    const repositoryFor = (program: ReturnType<typeof fakeProgram>) =>
        new GlassDataSubmissionProgramRepository(program.api, dataStoreWithModules([]));
    const history = [
        { to: "NOT_COMPLETED", changedAt: "2024-01-01T00:00:00.000Z" },
        { from: "NOT_COMPLETED", to: "COMPLETE", changedAt: "2024-02-01T00:00:00.000Z" },
        { from: "COMPLETE", to: "PENDING_APPROVAL", changedAt: "2024-03-01T00:00:00.000Z" },
    ] as GlassDataSubmission["statusHistory"];
    const pending = (id: string, overrides: Partial<GlassDataSubmission> = {}) =>
        submission(id, { status: "PENDING_APPROVAL", statusHistory: history, ...overrides });
    /** The uid of the entity's nth event, oldest first. */
    const eventOf = (program: ReturnType<typeof fakeProgram>, id: string, index: number) =>
        _.sortBy(program.entity(id)?.enrollments[0]?.events ?? [], event => event.occurredAt)[index]?.event as string;

    it("R1: every read asks for deleted rows and for what is needed to judge a deletion", async () => {
        const program = fakeProgram([pending("a")]);
        const repository = repositoryFor(program);

        await repository.getSpecificDataSubmission("AMC", "ou1", "2024").toPromise();
        await repository.getDataSubmissionsByModuleAndOU("AMC", "ou1").toPromise();
        await repository.getOpenDataSubmissionsByOU("ou1", "2024").toPromise();
        await repository
            .changeStatus("a", { from: ["PENDING_APPROVAL"], to: "PENDING_UPDATE_APPROVAL" }, changedBy)
            .toPromise();

        // the change reads the entity by id first and again to confirm it
        expect(program.requests.searches.length).toBeGreaterThanOrEqual(5);
        program.requests.searches.forEach(search => {
            expect(search.includeDeleted).toBe(true);
            expect(search.fields).toEqual(
                expect.objectContaining({
                    deleted: true,
                    enrollments: expect.objectContaining({
                        deleted: true,
                        events: expect.objectContaining({
                            deleted: true,
                            createdAt: true,
                            updatedAt: true,
                            updatedBy: { username: true },
                            orgUnit: true,
                        }),
                    }),
                })
            );
        });
    });

    it("R2: a submission whose latest status was deleted is named, not shown with the earlier status", async () => {
        const program = fakeProgram([pending("a")]);
        program.deleteEvent(eventOf(program, "a", 2), "country_a");

        const result = await repositoryFor(program).getSpecificDataSubmission("AMC", "ou1", "2024").runAsync();

        expect(result.data).toBeUndefined();
        expect(result.error).toContain("Data submission a");
        expect(result.error).toContain("PENDING_APPROVAL");
        expect(result.error).toContain("country_a");
    });

    it("R2b: changing the status of it is refused with that reason and posts nothing", async () => {
        const program = fakeProgram([pending("a")]);
        program.deleteEvent(eventOf(program, "a", 2));

        const result = await repositoryFor(program)
            .changeStatus("a", { from: ["COMPLETE"], to: "PENDING_APPROVAL" }, changedBy)
            .runAsync();

        expect(result.error).toMatch(/Data submission a: .*deleted/);
        expect(program.writes()).toBe(0);
    });

    it("R3: opening the page for its key shows the error and creates no second entity", async () => {
        const program = fakeProgram([pending("a")]);
        program.deleteEvent(eventOf(program, "a", 2));

        const result = await repositoryFor(program).getOrCreate(submission("new12345678")).runAsync();

        expect(result.error).toMatch(/deleted/);
        expect(program.writes()).toBe(0);
        expect(program.stored()).toHaveLength(1);
    });

    it("R4: a deleted entity with the same key is ignored: not a duplicate, not a problem", async () => {
        const program = fakeProgram([pending("a")]);
        program.add({ ...JSON.parse(JSON.stringify(toTrackedEntity(pending("gone")))), deleted: true });

        const result = await repositoryFor(program).getSpecificDataSubmission("AMC", "ou1", "2024").runAsync();

        expect(result.error).toBeUndefined();
        expect(result.data?.map(item => item.id)).toEqual(["a"]);
    });

    it("R4b: a deleted enrolment is ignored as well", async () => {
        const program = fakeProgram([pending("a")]);
        const second = JSON.parse(JSON.stringify(program.entity("a")));
        second.enrollments[0].enrollment = "deletedEnrol";
        second.enrollments[0].deleted = true;
        program.entity("a")?.enrollments.unshift(second.enrollments[0]);

        const result = await repositoryFor(program).getSpecificDataSubmission("AMC", "ou1", "2024").runAsync();

        expect(result.error).toBeUndefined();
        expect(result.data?.[0]?.status).toBe("PENDING_APPROVAL");
    });

    it("R5: the only status deleted leaves no live status and is named", async () => {
        const program = fakeProgram([submission("a")]);
        program.deleteEvent(eventOf(program, "a", 0));

        const result = await repositoryFor(program).getSpecificDataSubmission("AMC", "ou1", "2024").runAsync();

        expect(result.error).toMatch(/Data submission a: .*no status change is left/);
    });

    it("R6: an older status deleted blocks that submission", async () => {
        const program = fakeProgram([pending("a")]);
        program.deleteEvent(eventOf(program, "a", 1));

        const result = await repositoryFor(program).getSpecificDataSubmission("AMC", "ou1", "2024").runAsync();

        expect(result.error).toMatch(/deleted/);
    });

    it("R7: a bad submission does not stop another one: its own read, a status change and a new submission still work", async () => {
        const program = fakeProgram([pending("bad"), pending("good", { period: "2023" })]);
        program.deleteEvent(eventOf(program, "bad", 2));
        const repository = repositoryFor(program);

        const good = await repository.getSpecificDataSubmission("AMC", "ou1", "2023").runAsync();
        const change = await repository
            .changeStatus("good", { from: ["PENDING_APPROVAL"], to: "PENDING_UPDATE_APPROVAL" }, changedBy)
            .runAsync();
        const created = await repository.getOrCreate(submission("new12345678", { period: "2022" })).runAsync();
        const bad = await repository.getSpecificDataSubmission("AMC", "ou1", "2024").runAsync();

        expect(good.error).toBeUndefined();
        expect(good.data?.[0]?.status).toBe("PENDING_APPROVAL");
        expect(change.error).toBeUndefined();
        expect(created.error).toBeUndefined();
        expect(created.data?.period).toBe("2022");
        expect(bad.error).toMatch(/deleted/);
    });

    it("R7b: another country's submissions read normally, and the list of the blocked country names the bad one", async () => {
        const program = fakeProgram([pending("bad"), pending("other", { orgUnit: "ou2" })]);
        program.deleteEvent(eventOf(program, "bad", 2));
        const repository = repositoryFor(program);

        const other = await repository.getDataSubmissionsByModuleAndOU("AMC", "ou2").runAsync();
        const blocked = await repository.getDataSubmissionsByModuleAndOU("AMC", "ou1").runAsync();

        expect(other.error).toBeUndefined();
        expect(other.data?.map(item => item.id)).toEqual(["other"]);
        // known limit: the list has no way to show one blocked item, so it names it instead of leaving it out
        expect(blocked.error).toContain("Data submission bad");
    });

    it("R8: a submission whose key an edit made untrusted still blocks creation beside it, as before", async () => {
        const program = fakeProgram([pending("edited12345")]);
        const attribute = program.entity("edited12345")?.attributes[0];
        if (attribute) attribute.value = "AMC|ou2|2024";

        const result = await repositoryFor(program).getOrCreate(submission("new12345678")).runAsync();

        expect(result.error).toMatch(/No data submission was created/);
        expect(program.writes()).toBe(0);
    });

    it("R9: an event of an unknown stage, live or deleted, is ignored and quarantines nothing", async () => {
        const program = fakeProgram([pending("a")]);
        const events: any[] = program.entity("a")?.enrollments[0]?.events ?? [];
        const future = {
            ...events[0],
            event: "futureEvt01",
            programStage: "FutureStg01",
            orgUnit: "ou9",
            status: "ACTIVE",
        };
        events.push(future, { ...future, event: "futureEvt02", deleted: true, updatedAt: "2030-01-01T00:00:00.000" });

        const result = await repositoryFor(program).getSpecificDataSubmission("AMC", "ou1", "2024").runAsync();

        expect(result.error).toBeUndefined();
        expect(result.data?.[0]?.status).toBe("PENDING_APPROVAL");
    });

    it("R10: a repair event added after the deletion makes the submission readable again, with the visible status", async () => {
        const program = fakeProgram([pending("a")]);
        program.deleteEvent(eventOf(program, "a", 2));
        const repository = repositoryFor(program);
        expect((await repository.getSpecificDataSubmission("AMC", "ou1", "2024").runAsync()).error).toBeDefined();

        // the repair (a later package) is one appended status that follows on from the live one (COMPLETE); the app's
        // own change is refused while blocked (R2b), so it is posted straight to the tracker API here
        const repair = toStageEvent(pending("a"), {
            from: "COMPLETE",
            to: "NOT_COMPLETED",
            changedAt: "2024-04-01T00:00:00.000Z",
        });
        await program.api.tracker
            .post({}, {
                events: [
                    { ...repair, trackedEntity: "a", enrollment: program.entity("a")?.enrollments[0]?.enrollment },
                ],
            } as any)
            .getData();
        const repaired = await repository.getSpecificDataSubmission("AMC", "ou1", "2024").runAsync();

        expect(repaired.error).toBeUndefined();
        expect(repaired.data?.[0]?.status).toBe("NOT_COMPLETED");
    });
});
