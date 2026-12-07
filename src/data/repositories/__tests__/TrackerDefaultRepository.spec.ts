import { vi } from "vitest";
import { CancelableResponse } from "@eyeseetea/d2-api/repositories/CancelableResponse";
import { Instance } from "../../entities/Instance";
import { TrackerDefaultRepository } from "../TrackerDefaultRepository";

// Lookup parameters proven on stock DHIS2 2.41.10.1 and 2.43.2.1 (performance-241-243-parameter-compatibility,
// Attempt 3): plural id names joined by "," and orgUnitMode=ALL for tracked entities, plural events with no mode.
// The singular names (trackedEntity, event, ouMode) are ignored by 2.43 and rejected next to the plural ones by 2.41.
// These lookups decide what a delete may remove, so an answer that cannot be read, or that holds an item without a usable
// id, is an error and never "none of these exist" (delete false-success M1).

type Params = Record<string, unknown>;
type Call = { url: string; params: Params };

const LEGACY_PARAMS = ["trackedEntity", "event", "ouMode"];

function createRepository(answer: (call: Call) => Promise<unknown>) {
    const calls: Call[] = [];
    const get = vi.fn((url: string, params: Params) => {
        const call = { url, params };
        calls.push(call);
        return CancelableResponse.build({
            response: () => answer(call).then(data => ({ status: 200, data, headers: {} } as any)),
        });
    });
    const repository = new TrackerDefaultRepository(new Instance({ url: "https://dhis2.test" }));
    // Only the raw `get` exists: a lookup that goes through the typed `api.tracker` wrappers fails here.
    (repository as unknown as { api: unknown }).api = { get };
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    return { repository, calls };
}

function sent(calls: Call[]): Params;
function sent(calls: Call[], field: "url"): string;
function sent(calls: Call[], field?: "url"): Params | string {
    const call = calls[0];
    if (!call) throw new Error("No request was sent");
    return field === "url" ? call.url : call.params;
}

const ok = (data: unknown) => () => Promise.resolve(data);

// Answers that must fail: not an object, no collection, a collection that is not an array, and a collection holding an
// item that cannot be matched to a requested id. A good item next to a bad one fails too.
const unusableAnswers = (key: "trackedEntities" | "events", idKey: "trackedEntity" | "event") => {
    const good = { [idKey]: "a", orgUnit: "ou1", program: "prog1" };
    return [
        ["null", null],
        ["a string", "<html>login</html>"],
        ["an object without the collection", { unexpected: true }],
        ["a collection that is not an array", { [key]: { a: 1 } }],
        ["a null item", { [key]: [null] }],
        ["an item without an id", { [key]: [{ orgUnit: "ou1", program: "prog1" }] }],
        ["an item with a blank id", { [key]: [{ [idKey]: "  ", orgUnit: "ou1", program: "prog1" }] }],
        ["an item with a non-text id", { [key]: [{ [idKey]: 7, orgUnit: "ou1", program: "prog1" }] }],
        ["a good item next to an item without an id", { [key]: [good, { orgUnit: "ou1", program: "prog1" }] }],
    ] as const;
};

type Lookup = (repository: TrackerDefaultRepository, ids: string[]) => { toPromise: () => Promise<unknown[]> };
const lookups: [string, "trackedEntities" | "events", Lookup][] = [
    ["tracked entities by type", "trackedEntities", (r, ids) => r.getExistingTrackedEntities(ids, "type1")],
    [
        "tracked entities with their programs",
        "trackedEntities",
        (r, ids) => r.getExistingTrackedEntitiesWithPrograms(ids, "type1"),
    ],
    ["events", "events", (r, ids) => r.getExistingEvents(ids, "prog1")],
];

describe("TrackerDefaultRepository delete lookups", () => {
    afterEach(() => vi.restoreAllMocks());

    describe.each(lookups)("%s: every lookup", (_name, key, lookup) => {
        it("reads a valid empty answer as none of the ids exist", async () => {
            const { repository, calls } = createRepository(ok({ [key]: [] }));

            expect(await lookup(repository, ["a"]).toPromise()).toEqual([]);
            expect(calls).toHaveLength(1);
        });

        it("sends no request when there are no ids", async () => {
            const { repository, calls } = createRepository(ok({ [key]: [] }));

            expect(await lookup(repository, []).toPromise()).toEqual([]);
            expect(calls).toHaveLength(0);
        });

        it("fails as a whole when one chunk of several cannot be read", async () => {
            const ids = Array.from({ length: 150 }, (_, i) => `id${i}`);
            const { repository } = createRepository(call =>
                Promise.resolve(call.params[key] === ids.slice(0, 100).join(",") ? { [key]: [] } : { unexpected: true })
            );

            await expect(lookup(repository, ids).toPromise()).rejects.toBeDefined();
        });
    });

    describe("tracked entities by id and tracked entity type", () => {
        it("asks with trackedEntities, comma-separated ids and orgUnitMode=ALL, and no legacy parameter", async () => {
            const { repository, calls } = createRepository(ok({ trackedEntities: [] }));
            await repository.getExistingTrackedEntities(["a", "b", "c"], "type1").toPromise();

            expect(calls).toHaveLength(1);
            expect(sent(calls, "url")).toBe("/tracker/trackedEntities");
            expect(sent(calls)).toMatchObject({
                trackedEntities: "a,b,c",
                trackedEntityType: "type1",
                orgUnitMode: "ALL",
            });
            for (const name of LEGACY_PARAMS) expect(sent(calls)).not.toHaveProperty(name);
        });

        it("returns the entities and org units the server answers with, across chunks of 100", async () => {
            const ids = Array.from({ length: 150 }, (_, i) => `te${i}`);
            const { repository, calls } = createRepository(call =>
                Promise.resolve({
                    trackedEntities: String(call.params.trackedEntities)
                        .split(",")
                        .filter(id => id !== "te7")
                        .map(trackedEntity => ({ trackedEntity, orgUnit: "ou1" })),
                })
            );

            const found = await repository.getExistingTrackedEntities(ids, "type1").toPromise();

            expect(calls.map(c => String(c.params.trackedEntities).split(",").length)).toEqual([100, 50]);
            expect(found.map(({ trackedEntity }) => trackedEntity)).toEqual(ids.filter(id => id !== "te7"));
        });

        it("reads the answer of a server that names the collection instances", async () => {
            const { repository } = createRepository(ok({ instances: [{ trackedEntity: "a", orgUnit: "ou1" }] }));
            expect(await repository.getExistingTrackedEntities(["a"], "type1").toPromise()).toEqual([
                { trackedEntity: "a", orgUnit: "ou1" },
            ]);
        });

        it.each(unusableAnswers("trackedEntities", "trackedEntity"))(
            "fails on an answer that is %s, instead of reporting that none exist",
            async (_name, answer) => {
                const { repository } = createRepository(ok(answer));
                await expect(repository.getExistingTrackedEntities(["a"], "type1").toPromise()).rejects.toBeDefined();
            }
        );

        it("passes a server refusal on as an error and asks only once", async () => {
            const { repository, calls } = createRepository(() =>
                Promise.reject({ response: { status: 400, data: { message: "not authorized" } } })
            );
            await expect(repository.getExistingTrackedEntities(["a"], "type1").toPromise()).rejects.toBeDefined();
            expect(calls).toHaveLength(1);
            expect(sent(calls).orgUnitMode).toBe("ALL");
        });
    });

    describe("tracked entities with their programs", () => {
        it("asks as the type lookup does, plus the enrollment programs, with no date filter", async () => {
            const { repository, calls } = createRepository(ok({ trackedEntities: [] }));
            await repository.getExistingTrackedEntitiesWithPrograms(["a", "b"], "type1").toPromise();

            expect(sent(calls, "url")).toBe("/tracker/trackedEntities");
            expect(sent(calls)).toMatchObject({
                trackedEntities: "a,b",
                trackedEntityType: "type1",
                orgUnitMode: "ALL",
                fields: "trackedEntity,orgUnit,enrollments[program]",
            });
            for (const name of [...LEGACY_PARAMS, "enrollmentEnrolledBefore", "program"]) {
                expect(sent(calls)).not.toHaveProperty(name);
            }
        });

        it("returns each entity with the programs it is enrolled in, or none", async () => {
            const { repository } = createRepository(
                ok({
                    trackedEntities: [
                        { trackedEntity: "a", orgUnit: "ou1", enrollments: [{ program: "p1" }, { program: "p2" }] },
                        { trackedEntity: "b", orgUnit: "ou1" },
                    ],
                })
            );

            expect(await repository.getExistingTrackedEntitiesWithPrograms(["a", "b"], "type1").toPromise()).toEqual([
                { trackedEntity: "a", orgUnit: "ou1", programs: ["p1", "p2"] },
                { trackedEntity: "b", orgUnit: "ou1", programs: [] },
            ]);
        });

        it("fails on an enrollment without a program instead of reading it as no enrollment", async () => {
            const { repository } = createRepository(
                ok({ trackedEntities: [{ trackedEntity: "a", orgUnit: "ou1", enrollments: [{}] }] })
            );
            await expect(
                repository.getExistingTrackedEntitiesWithPrograms(["a"], "type1").toPromise()
            ).rejects.toBeDefined();
        });

        it.each(unusableAnswers("trackedEntities", "trackedEntity"))(
            "fails on an answer that is %s, instead of reporting that none exist",
            async (_name, answer) => {
                const { repository } = createRepository(ok(answer));
                await expect(
                    repository.getExistingTrackedEntitiesWithPrograms(["a"], "type1").toPromise()
                ).rejects.toBeDefined();
            }
        );
    });

    describe("events by id and program", () => {
        it("asks with events and comma-separated ids, and no org-unit mode or legacy parameter", async () => {
            const { repository, calls } = createRepository(ok({ events: [] }));
            await repository.getExistingEvents(["a", "b", "c"], "prog1").toPromise();

            expect(sent(calls, "url")).toBe("/tracker/events");
            expect(sent(calls)).toMatchObject({ events: "a,b,c", program: "prog1", fields: "event,orgUnit,program" });
            for (const name of [...LEGACY_PARAMS, "orgUnitMode"]) expect(sent(calls)).not.toHaveProperty(name);
        });

        it("returns the events, org units and programs the server answers with, across chunks of 100", async () => {
            const ids = Array.from({ length: 101 }, (_, i) => `ev${i}`);
            const { repository, calls } = createRepository(call =>
                Promise.resolve({
                    events: String(call.params.events)
                        .split(",")
                        .map(event => ({ event, orgUnit: "ou1", program: "prog1" })),
                })
            );

            const found = await repository.getExistingEvents(ids, "prog1").toPromise();

            expect(calls).toHaveLength(2);
            expect(found.map(({ event }) => event)).toEqual(ids);
        });

        it("reads the answer of a server that names the collection instances", async () => {
            const event = { event: "a", orgUnit: "ou1", program: "prog1" };
            const { repository } = createRepository(ok({ instances: [event] }));
            expect(await repository.getExistingEvents(["a"], "prog1").toPromise()).toEqual([event]);
        });

        it.each(unusableAnswers("events", "event"))(
            "fails on an answer that is %s, instead of reporting that none exist",
            async (_name, answer) => {
                const { repository } = createRepository(ok(answer));
                await expect(repository.getExistingEvents(["a"], "prog1").toPromise()).rejects.toBeDefined();
            }
        );

        it("passes a server refusal on as an error and asks only once", async () => {
            const { repository, calls } = createRepository(() =>
                Promise.reject({ response: { status: 403, data: { message: "not authorized" } } })
            );
            await expect(repository.getExistingEvents(["a"], "prog1").toPromise()).rejects.toBeDefined();
            expect(calls).toHaveLength(1);
        });
    });
});
