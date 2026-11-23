import { vi } from "vitest";
import { D2Api } from "@eyeseetea/d2-api/2.41";
import { createAmcD2Reader, createAmcD2Writer } from "../amcDeletePeriodOuD2";

const waitForJob = vi.hoisted(() => vi.fn());
vi.mock("../../../data/repositories/utils/waitForJob", () => ({
    waitForJob: (...args: unknown[]) => ({ toPromise: () => waitForJob(...args) }),
}));

/** A d2-api stand-in that records the request and answers from the given functions. */
function fakeApi(answers: {
    programs?: { id: string; name: string; programType: string }[];
    orgUnits?: { id: string; code?: string }[];
    trackedEntities?: (params: Record<string, unknown>) => unknown[];
    events?: (params: Record<string, unknown>) => unknown[];
}) {
    const calls = {
        trackedEntities: [] as Record<string, unknown>[],
        events: [] as Record<string, unknown>[],
        programs: [] as Record<string, unknown>[],
        orgUnits: [] as Record<string, unknown>[],
        posts: [] as { params: unknown; payload: unknown }[],
    };
    const api = {
        models: {
            programs: {
                get: (params: Record<string, unknown>) => {
                    calls.programs.push(params);
                    return { getData: async () => ({ objects: answers.programs ?? [] }) };
                },
            },
            organisationUnits: {
                get: (params: Record<string, unknown>) => {
                    calls.orgUnits.push(params);
                    return { getData: async () => ({ objects: answers.orgUnits ?? [] }) };
                },
            },
        },
        tracker: {
            trackedEntities: {
                get: (params: Record<string, unknown>) => {
                    calls.trackedEntities.push(params);
                    return { getData: async () => ({ instances: answers.trackedEntities?.(params) ?? [] }) };
                },
            },
            events: {
                get: (params: Record<string, unknown>) => {
                    calls.events.push(params);
                    return { getData: async () => ({ instances: answers.events?.(params) ?? [] }) };
                },
            },
            postAsync: (params: unknown, payload: unknown) => {
                calls.posts.push({ params, payload });
                return { getData: async () => ({ response: { id: "job1" } }) };
            },
        },
    };
    return { api: api as unknown as D2Api, calls };
}

describe("createAmcD2Reader", () => {
    it("reads a program's kind from its metadata and leaves out programs the instance does not have", async () => {
        const { api, calls } = fakeApi({
            programs: [
                { id: "progA", name: "Register", programType: "WITH_REGISTRATION" },
                { id: "progB", name: "Events", programType: "WITHOUT_REGISTRATION" },
            ],
        });
        const programs = await createAmcD2Reader(api).resolvePrograms(["progA", "progB", "progMissing"]);
        expect(programs).toEqual([
            { id: "progA", name: "Register", kind: "trackedEntities" },
            { id: "progB", name: "Events", kind: "events" },
        ]);
        expect(calls.programs[0]).toMatchObject({ filter: { id: { in: ["progA", "progB", "progMissing"] } } });
    });

    it("maps level-3 org unit codes to ids and always adds Kosovo", async () => {
        const { api, calls } = fakeApi({
            orgUnits: [{ id: "ouA", code: "ARM" }, { id: "ouNoCode" }],
        });
        const ids = await createAmcD2Reader(api).orgUnitIdsByCode();
        expect(ids).toEqual({ ARM: "ouA", "601624": "I8AMbKhxlj9" });
        expect(calls.orgUnits[0]).toMatchObject({ filter: { level: { eq: "3" } } });
    });

    it("reads tracked entities for the one org unit and the year, with the org unit of each, page by page", async () => {
        const page = (n: number) => Array.from({ length: n }, (_, i) => ({ trackedEntity: `tei${i}`, orgUnit: "ouA" }));
        const { api, calls } = fakeApi({
            trackedEntities: params => (params.page === 1 ? page(250) : params.page === 2 ? page(7) : []),
        });
        const records = await createAmcD2Reader(api).trackedEntities("ouA", "2014", "progA");
        expect(records).toHaveLength(257);
        expect(records[0]).toEqual({ id: "tei0", orgUnit: "ouA" });
        expect(calls.trackedEntities).toHaveLength(2);
        expect(calls.trackedEntities[0]).toMatchObject({
            program: "progA",
            orgUnit: "ouA",
            ouMode: "SELECTED",
            enrollmentEnrolledAfter: "2014-01-01",
            enrollmentEnrolledBefore: "2014-12-31",
            fields: { trackedEntity: true, orgUnit: true },
            pageSize: 250,
        });
    });

    it("reads events for the one org unit and the year, asking for each event's org unit", async () => {
        const { api, calls } = fakeApi({ events: () => [{ event: "evt1", orgUnit: "ouA" }, {}] });
        const records = await createAmcD2Reader(api).events("ouA", "2015", "progB");
        expect(records).toEqual([{ id: "evt1", orgUnit: "ouA" }]);
        expect(calls.events[0]).toMatchObject({
            program: "progB",
            orgUnit: "ouA",
            ouMode: "SELECTED",
            occurredAfter: "2015-01-01",
            occurredBefore: "2015-12-31",
            fields: { event: true, orgUnit: true },
        });
    });

    it("stops paging after a page that is not full, also when the first page is empty", async () => {
        const { api, calls } = fakeApi({});
        expect(await createAmcD2Reader(api).events("ouA", "2015", "progB")).toEqual([]);
        expect(calls.events).toHaveLength(1);
    });
});

describe("createAmcD2Writer", () => {
    beforeEach(() => waitForJob.mockReset());

    it("sends tracked entities as one DELETE import with the rule engine skipped, and waits for the job", async () => {
        waitForJob.mockResolvedValue({ status: "OK", stats: { deleted: 2 } });
        const { api, calls } = fakeApi({});
        await createAmcD2Writer(api).deleteTrackedEntities([
            { id: "tei1", orgUnit: "ouA" },
            { id: "tei2", orgUnit: "ouA" },
        ]);
        expect(calls.posts).toEqual([
            {
                params: { importStrategy: "DELETE", skipRuleEngine: true },
                payload: {
                    trackedEntities: [
                        { trackedEntity: "tei1", orgUnit: "ouA" },
                        { trackedEntity: "tei2", orgUnit: "ouA" },
                    ],
                },
            },
        ]);
        expect(waitForJob).toHaveBeenCalledWith(api, "TRACKER_IMPORT_JOB", "job1");
    });

    it("sends events as one DELETE import", async () => {
        waitForJob.mockResolvedValue({ status: "OK", stats: { deleted: 1 } });
        const { api, calls } = fakeApi({});
        await createAmcD2Writer(api).deleteEvents(["evt1"]);
        expect(calls.posts[0]).toEqual({
            params: { importStrategy: "DELETE", skipRuleEngine: true },
            payload: { events: [{ event: "evt1" }] },
        });
    });

    it("fails the batch when the job ends in ERROR, naming the first reports and no more", async () => {
        waitForJob.mockResolvedValue({
            status: "ERROR",
            validationReport: { errorReports: ["m1", "m2", "m3", "m4"].map(message => ({ message })) },
        });
        const { api } = fakeApi({});
        // Anchored at the end: a fourth report must not follow.
        await expect(createAmcD2Writer(api).deleteEvents(["evt1"])).rejects.toThrow(
            /events: the delete job ended with ERROR: m1 \| m2 \| m3$/
        );
    });

    it("fails the batch when DHIS2 gives no job result, instead of reading it as 0 deleted", async () => {
        waitForJob.mockResolvedValue(null);
        const { api } = fakeApi({});
        await expect(createAmcD2Writer(api).deleteTrackedEntities([{ id: "t", orgUnit: "o" }])).rejects.toThrow(
            /no result for the delete job job1/
        );
    });

    it("does not compare the deleted count with the batch (the read-back after the run checks the end state)", async () => {
        waitForJob.mockResolvedValue({ status: "OK", stats: { deleted: 0 } });
        const { api } = fakeApi({});
        await expect(createAmcD2Writer(api).deleteEvents(["evt1"])).resolves.toBeUndefined();
    });
});
