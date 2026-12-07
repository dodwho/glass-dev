import { GlassDataSubmission } from "../../../domain/entities/GlassDataSubmission";
import { toTrackedEntity } from "../utils/dataSubmissionsProgram";
import { fakeProgram } from "./fakeSubmissionsProgram";
import { submission } from "./glassDataSubmissionsContract";

// The fake is test support only: these tests pin the few server behaviours the Tracker create/reconcile tests rely on.

const post = (program: ReturnType<typeof fakeProgram>, request: object) =>
    program.api.tracker.post({ importStrategy: "CREATE", atomicMode: "ALL" }, request as any).getData();

const entityOf = (id: string, overrides: Partial<GlassDataSubmission> = {}) =>
    toTrackedEntity(submission(id, overrides));

const codesOf = (error: any) => error?.response?.data?.validationReport?.errorReports?.map((r: any) => r.errorCode);

describe("fakeProgram (the parts the create and reconcile tests need)", () => {
    it("refuses a second tracked entity with an existing uid (E1002), even when its key differs", async () => {
        const program = fakeProgram([submission("sameUid")]);

        const error = await post(program, { trackedEntities: [entityOf("sameUid", { period: "1999" })] }).catch(e => e);

        expect(error.response.status).toBe(409);
        expect(codesOf(error)).toEqual(["E1002"]);
        expect(program.stored()).toHaveLength(1);
    });

    it("lists E1002 and E1064 together when both the uid and the key exist", async () => {
        const program = fakeProgram([submission("sameUid")]);

        const error = await post(program, { trackedEntities: [entityOf("sameUid")] }).catch(e => e);

        expect(codesOf(error)).toEqual(["E1002", "E1064"]);
    });

    it("refuses a uid that was deleted (E1114)", async () => {
        const program = fakeProgram([], { deletedUids: ["burned"] });

        const error = await post(program, { trackedEntities: [entityOf("burned")] }).catch(e => e);

        expect(codesOf(error)).toEqual(["E1114"]);
        expect(program.stored()).toHaveLength(0);
    });

    it("refuses an event uid that already exists (E1030)", async () => {
        const program = fakeProgram([submission("ds1")]);
        const enrollment = program.entity("ds1")?.enrollments[0] ?? { enrollment: "", events: [] as any[] };
        const existingEvent = enrollment.events[0];

        const error = await post(program, {
            events: [{ ...existingEvent, trackedEntity: "ds1", enrollment: enrollment.enrollment }],
        }).catch(e => e);

        expect(codesOf(error)).toEqual(["E1030"]);
        expect(enrollment.events).toHaveLength(1);
    });

    it("can store the write and then lose the response (no HTTP response at all)", async () => {
        const program = fakeProgram([], { ambiguousPost: { mode: "lose-response", persisted: true } });

        const error = await post(program, { trackedEntities: [entityOf("ds1")] }).catch(e => e);

        expect(error.response).toBeUndefined();
        expect(program.stored().map(ds => ds.id)).toEqual(["ds1"]);
    });

    it("can answer HTTP 500 after storing the write", async () => {
        const program = fakeProgram([], { ambiguousPost: { mode: "http-500", persisted: true } });

        const error = await post(program, { trackedEntities: [entityOf("ds1")] }).catch(e => e);

        expect(error.response.status).toBe(500);
        expect(program.stored().map(ds => ds.id)).toEqual(["ds1"]);
    });

    it("can answer HTTP 500 without storing, for the first N posts only", async () => {
        const program = fakeProgram([], { ambiguousPost: { mode: "http-500", persisted: false, times: 1 } });

        const first = await post(program, { trackedEntities: [entityOf("ds1")] }).catch(e => e);
        const second = await post(program, { trackedEntities: [entityOf("ds1")] });

        expect(first.response.status).toBe(500);
        expect(second.status).toBe("OK");
        expect(program.stored().map(ds => ds.id)).toEqual(["ds1"]);
    });

    it("can fail a read, to leave stored state that cannot be re-read", async () => {
        const program = fakeProgram([submission("ds1")], { searchFails: params => params.trackedEntity === "ds1" });

        const error = await program.api.tracker.trackedEntities
            .get({ trackedEntity: "ds1", ouMode: "ACCESSIBLE", page: 1, pageSize: 5 } as any)
            .getData()
            .catch(e => e);

        expect(error.response).toBeUndefined();
    });
});
