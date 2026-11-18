import _ from "lodash";
import { CancelableResponse } from "@eyeseetea/d2-api/repositories/CancelableResponse";
import { Future } from "../../../domain/entities/Future";
import { GlassDataSubmission } from "../../../domain/entities/GlassDataSubmission";
import { GlassModule } from "../../../domain/entities/GlassModule";
import { D2Api } from "../../../types/d2-api";
import { DataStoreClient } from "../../data-store/DataStoreClient";
import { GlassDataSubmissionProgramRepository } from "../GlassDataSubmissionProgramRepository";
import {
    dataSubmissionsProgramIds as ids,
    historyFromEvents,
    parseDataSubmissionKey,
    toTrackedEntity,
} from "../utils/dataSubmissionsProgram";
import {
    changedBy,
    ContractHarness,
    describeDataSubmissionsContract,
    submission,
} from "./glassDataSubmissionsContract";

type FakeEntity = {
    trackedEntity: string;
    orgUnit: string;
    attributes: { attribute: string; value: string }[];
    enrollments: { enrollment: string; program: string; events: any[] }[];
};

type FakeOptions = {
    /** Org units the user may search; any other gives the 403 DEV gave a country account (10 Nov). */
    searchableOrgUnits?: string[];
    /** Another tab or machine creates this submission just before our creation arrives. */
    createdByOtherTab?: GlassDataSubmission;
    /** DHIS2 checks the key before it saves, so two simultaneous creations of one key both succeed (DEV, 10 Nov). */
    duplicateKeysAccepted?: boolean;
    /** The user has no write access to the WHO decision stage (E1095 on DEV, 10 Nov). */
    noWhoStageAccess?: boolean;
};

const keyOf = (entity: FakeEntity) =>
    entity.attributes.find(attribute => attribute.attribute === ids.keyAttribute)?.value;

/** Fails as DHIS2 does: the HTTP status and the report in the response, as axios reports a refused request. */
function httpError(status: number, data: object): Error {
    return Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } });
}

function importRefusal(errorCode: string, message: string) {
    return httpError(409, {
        status: "ERROR",
        message: "Import failed",
        validationReport: { errorReports: [{ errorCode, message }] },
    });
}

/**
 * The tracker API as DEV answered it for the submissions program: search by org unit and key filter, a unique key, a
 * 403 for an org unit outside the user's scope, events added to an existing enrolment, pages of `pageSize`.
 */
function fakeProgram(initial: GlassDataSubmission[], options: FakeOptions = {}) {
    const copy = <T>(value: T) => JSON.parse(JSON.stringify(value)) as T;
    const entities: FakeEntity[] = initial.map(item => copy(toTrackedEntity(item) as unknown as FakeEntity));
    let otherTabDone = false;
    const requests = { searches: [] as Record<string, any>[], posts: [] as { params: any; request: any }[] };

    const respond = <T>(compute: () => T) =>
        CancelableResponse.build<T>({
            response: () =>
                new Promise((resolve, reject) =>
                    setTimeout(() => {
                        try {
                            resolve({ status: 200, headers: {}, data: compute() });
                        } catch (error) {
                            reject(error);
                        }
                    }, 5)
                ),
        });

    const search = (params: Record<string, any>) => {
        requests.searches.push(params);
        if (
            params.ouMode === "SELECTED" &&
            options.searchableOrgUnits &&
            !options.searchableOrgUnits.includes(params.orgUnit)
        )
            throw httpError(403, { message: "Organisation unit is not part of the search scope" });

        let found = entities;
        if (params.ouMode === "SELECTED") found = found.filter(entity => entity.orgUnit === params.orgUnit);
        if (params.trackedEntity) found = found.filter(entity => entity.trackedEntity === params.trackedEntity);
        if (params.filter) {
            const [attribute, operator, ...rest] = String(params.filter).split(":");
            const wanted = rest.join(":");
            found = found.filter(entity => {
                const value = entity.attributes.find(item => item.attribute === attribute)?.value ?? "";
                return operator === "eq"
                    ? value === wanted
                    : operator === "sw"
                    ? value.startsWith(wanted)
                    : value.endsWith(wanted);
            });
        }
        const start = (params.page - 1) * params.pageSize;
        return { instances: copy(found.slice(start, start + params.pageSize)) };
    };

    const post = (params: any, request: any) => {
        requests.posts.push({ params: copy(params), request: copy(request) });
        if (options.createdByOtherTab && !otherTabDone) {
            otherTabDone = true;
            entities.push(copy(toTrackedEntity(options.createdByOtherTab) as unknown as FakeEntity));
        }
        for (const entity of (request.trackedEntities ?? []) as FakeEntity[]) {
            const key = keyOf(entity);
            if (!options.duplicateKeysAccepted && entities.some(stored => keyOf(stored) === key))
                throw importRefusal(
                    "E1064",
                    `E1064: Non-unique attribute value \`${key}\` for attribute \`${ids.keyAttribute}\``
                );
            entities.push(copy(entity));
        }
        for (const event of (request.events ?? []) as any[]) {
            if (event.programStage === ids.whoStage && options.noWhoStageAccess)
                throw importRefusal(
                    "E1095",
                    `E1095: User: \`user1\`, has no data write access to ProgramStage: \`${ids.whoStage}\`.`
                );
            const enrollment = entities
                .find(entity => entity.trackedEntity === event.trackedEntity)
                ?.enrollments.find(item => item.enrollment === event.enrollment);
            if (!enrollment) throw importRefusal("E1000", "enrolment not found");
            enrollment.events.push(copy(event));
        }
        return { status: "OK" };
    };

    const api = {
        tracker: {
            trackedEntities: { get: (params: Record<string, any>) => respond(() => search(params)) },
            post: (params: any, request: any) => respond(() => post(params, request)),
        },
    } as unknown as D2Api;

    const stored = (): GlassDataSubmission[] =>
        entities.map(entity => {
            const statusHistory = historyFromEvents(entity.enrollments[0]?.events ?? []);
            return {
                id: entity.trackedEntity,
                ...(parseDataSubmissionKey(keyOf(entity) ?? "") as Pick<
                    GlassDataSubmission,
                    "module" | "orgUnit" | "period"
                >),
                status: _.last(statusHistory)?.to as GlassDataSubmission["status"],
                statusHistory,
            };
        });

    return {
        api,
        stored,
        requests,
        add: (entity: FakeEntity) => entities.push(entity),
        entity: (id: string) => entities.find(entity => entity.trackedEntity === id),
        writes: () => requests.posts.length,
    };
}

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

        expect(result.id).toBe("aOther");
        expect(program.stored().map(ds => ds.id)).toEqual(["aOther", "zMine"]);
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
