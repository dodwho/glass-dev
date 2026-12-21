import { Future } from "../../../domain/entities/Future";
import { GlassDataSubmission } from "../../../domain/entities/GlassDataSubmission";
import { DataStoreClient } from "../../data-store/DataStoreClient";
import { GlassDataSubmissionProgramRepository } from "../GlassDataSubmissionProgramRepository";
import { dataSubmissionKey, toTrackedEntity } from "../utils/dataSubmissionsProgram";
import { submissionEntityId } from "../utils/submissionId";
import { fakeProgram, FakeOptions } from "./fakeSubmissionsProgram";
import { changedBy, submission } from "./glassDataSubmissionsContract";

// The explicit create (`createPrepared`, used only by yarn submissions-prepare-key). One submission key maps to one
// tracked-entity uid, so a second create of the same key is refused by the server. A create is posted ONCE: an ambiguous
// answer (500, lost response) is settled by re-reading that exact uid, never by posting again (decision 7 Dec 2026).
// The enrolment and event ids stay random.

const candidate = (overrides: Partial<GlassDataSubmission> = {}) => submission("randomCandidateId", overrides);
const uidOf = (submissionToKey: GlassDataSubmission) => submissionEntityId(dataSubmissionKey(submissionToKey));
const U = uidOf(candidate());

const noModules = { listCollection: () => Future.success([]) } as unknown as DataStoreClient;

/** Waits run at once in tests; the real default waits 250 ms and then 750 ms before each repeat of a failed read. */
function repositoryFor(program: ReturnType<typeof fakeProgram>, readBackoffMs: number[] = [0, 0]) {
    return new GlassDataSubmissionProgramRepository(program.api, noModules, readBackoffMs);
}

/** The end of one explicit create. A read that failed or an untrusted entity is the error channel, not a result. */
const prepare = (program: ReturnType<typeof fakeProgram>, who = candidate()) =>
    repositoryFor(program).createPrepared(who).runAsync();

/** Fails the first `failures` reads of the derived uid (a lost response each time), then lets them through. */
function failFirstUidReads(failures: number) {
    let failed = 0;
    return (params: Record<string, any>) => params.trackedEntity === U && failed++ < failures;
}

const programWith = (options: FakeOptions = {}, initial: GlassDataSubmission[] = []) => fakeProgram(initial, options);
const createdEntityIds = (program: ReturnType<typeof fakeProgram>) =>
    program.requests.posts.flatMap(({ request }) => (request.trackedEntities ?? []).map((e: any) => e.trackedEntity));

describe("GlassDataSubmissionProgramRepository.createPrepared: a module with no WHO stage", () => {
    it("answers a WHO change for it with an error value, posts nothing, and does not throw out of the Future mapper", async () => {
        const program = programWith();
        const withDecision = candidate({
            module: "moduleWithoutStage",
            status: "APPROVED",
            statusHistory: [
                { to: "PENDING_APPROVAL", changedAt: "2024-01-01T00:00:00.000Z" },
                { from: "PENDING_APPROVAL", to: "APPROVED", changedAt: "2024-01-02T00:00:00.000Z" },
            ],
        });

        const result = await prepare(program, withDecision);

        expect(result.data).toBeUndefined();
        expect(result.error).toMatch(/moduleWithoutStage has no WHO decision stage/);
        expect(program.requests.posts).toHaveLength(0);
    });

    it("still creates it when its history holds no WHO decision (country changes only)", async () => {
        const program = programWith();

        const result = await prepare(program, candidate({ module: "moduleWithoutStage" }));

        expect(result.data).toMatchObject({ result: "CREATED" });
    });
});

describe("GlassDataSubmissionProgramRepository.createPrepared: create once under the derived tracked-entity uid", () => {
    it("creates the tracked entity under the uid derived from the key, not under the candidate's own id", async () => {
        const program = programWith();

        const result = await prepare(program);

        expect(createdEntityIds(program)).toEqual([U]);
        expect(result.data).toEqual({ result: "CREATED", submission: expect.objectContaining({ id: U }) });
        expect(program.stored().map(ds => ds.id)).toEqual([U]);
    });

    it("stores one entity when two runs create the same key together, and both report the same id", async () => {
        const program = programWith();

        const [a, b] = await Promise.all([prepare(program), prepare(program, candidate({ id: "otherTabCandidate" }))]);

        expect(program.stored().map(ds => ds.id)).toEqual([U]);
        expect([a, b].map(item => item.data?.result)).toEqual(["CREATED", "EXISTS"]);
        expect([a, b].map(item => (item.data as any).submission.id)).toEqual([U, U]);
        expect(createdEntityIds(program)).toEqual([U, U]);
    });

    it("does not post the same entity twice for one run after a clean 200", async () => {
        const program = programWith();

        await prepare(program);

        expect(program.requests.posts).toHaveLength(1);
    });

    it("a key already stored: EXISTS with the stored submission, zero POSTs", async () => {
        const program = programWith({}, [candidate({ id: "alreadyThere" })]);

        const result = await prepare(program);

        expect(result.data).toEqual({ result: "EXISTS", submission: expect.objectContaining({ id: "alreadyThere" }) });
        expect(program.writes()).toBe(0);
    });
});

describe("GlassDataSubmissionProgramRepository.createPrepared: an ambiguous answer is settled by reading the exact uid, never by posting again", () => {
    it("HTTP 500 after the loser's insert failed: reports the winner's stored entity and its ids, with no second post", async () => {
        const program = programWith({
            createdByOtherTab: candidate({ id: U }),
            ambiguousPost: { mode: "http-500", persisted: false },
        });

        const result = await prepare(program);

        expect(result.data).toEqual({ result: "CREATED", submission: expect.objectContaining({ id: U }) });
        expect(program.requests.posts).toHaveLength(1);
        expect(createdEntityIds(program)).toEqual([U]);
        expect(program.entity(U)?.enrollments).toHaveLength(1);
    });

    it("the later status change uses the STORED enrolment, never the proposed one", async () => {
        const program = programWith({
            createdByOtherTab: candidate({
                id: U,
                status: "COMPLETE",
                statusHistory: [{ to: "COMPLETE", changedAt: "2024-01-01T00:00:00.000Z" }],
            }),
            ambiguousPost: { mode: "http-500", persisted: false },
        });
        const repository = repositoryFor(program);
        const proposed = toTrackedEntity(candidate()).enrollments?.[0]?.enrollment;

        await repository.createPrepared(candidate()).toPromise();
        await repository.changeStatus(U, { from: ["COMPLETE"], to: "PENDING_APPROVAL" }, changedBy).toPromise();

        const statusPost = program.requests.posts[program.requests.posts.length - 1];
        const storedEnrolment = program.entity(U)?.enrollments[0]?.enrollment;
        expect(statusPost?.request.events[0].enrollment).toBe(storedEnrolment);
        expect(storedEnrolment).not.toBe(proposed);
    });

    it("HTTP 500 after the write was stored: CREATED from the read-back, one post, no random-id fallback", async () => {
        const program = programWith({ ambiguousPost: { mode: "http-500", persisted: true } });

        const result = await prepare(program);

        expect(result.data).toEqual({ result: "CREATED", submission: expect.objectContaining({ id: U }) });
        expect(program.requests.posts).toHaveLength(1);
        expect(program.stored()).toHaveLength(1);
    });

    it("lost response after the write was stored: CREATED from the read-back, one post", async () => {
        const program = programWith({ ambiguousPost: { mode: "lose-response", persisted: true } });

        const result = await prepare(program);

        expect(result.data?.result).toBe("CREATED");
        expect(program.requests.posts).toHaveLength(1);
    });

    it("HTTP 500 and nothing readable: COULD_NOT_VERIFY, and the same uid is NOT posted again (a second post would have worked)", async () => {
        const program = programWith({ ambiguousPost: { mode: "http-500", persisted: false, times: 1 } });

        const result = await prepare(program);

        expect(result.data?.result).toBe("COULD_NOT_VERIFY");
        expect(createdEntityIds(program)).toEqual([U]);
        expect(program.stored()).toHaveLength(0);
    });

    it("every answer lost and nothing readable: one post only, COULD_NOT_VERIFY, always on the derived uid", async () => {
        const program = programWith({ ambiguousPost: { mode: "lose-response", persisted: false, times: 99 } });

        const result = await prepare(program);

        expect(createdEntityIds(program)).toEqual([U]);
        expect(result.data).toEqual({
            result: "COULD_NOT_VERIFY",
            reason: expect.stringContaining("nothing is stored"),
        });
        expect(program.stored()).toHaveLength(0);
    });

    it("an empty read-back is one answer: it is not repeated and does not become NOT_SAVED", async () => {
        const program = programWith({ ambiguousPost: { mode: "http-500", persisted: false, times: 99 } });

        const result = await prepare(program);

        expect(program.requests.searches.filter(params => params.trackedEntity === U)).toHaveLength(1);
        expect(program.requests.posts).toHaveLength(1);
        expect(result.data?.result).toBe("COULD_NOT_VERIFY");
    });

    it("cannot read back after an ambiguous answer: COULD_NOT_VERIFY, no second post", async () => {
        const program = programWith({
            ambiguousPost: { mode: "lose-response", persisted: true },
            searchFails: params => params.trackedEntity === U,
        });

        const result = await prepare(program);

        expect(program.requests.posts).toHaveLength(1);
        expect(result.data).toEqual({
            result: "COULD_NOT_VERIFY",
            reason: expect.stringContaining("could not be read back"),
        });
    });

    it("first read-back fails, second succeeds: adopts the stored entity with no second post", async () => {
        const program = programWith({
            ambiguousPost: { mode: "lose-response", persisted: true },
            searchFails: failFirstUidReads(1),
        });

        const result = await prepare(program);

        expect(result.data?.result).toBe("CREATED");
        expect(program.requests.posts).toHaveLength(1);
        expect(program.stored()).toHaveLength(1);
    });

    it("two transient read-back failures, third succeeds: adopts the stored entity with no second post", async () => {
        const program = programWith({
            ambiguousPost: { mode: "http-500", persisted: true },
            searchFails: failFirstUidReads(2),
        });

        const result = await prepare(program);

        expect(result.data?.result).toBe("CREATED");
        expect(program.requests.posts).toHaveLength(1);
        expect(program.stored()).toHaveLength(1);
    });

    it("three failed read-backs: COULD_NOT_VERIFY after exactly 3 reads of the uid, no second post", async () => {
        const program = programWith({
            ambiguousPost: { mode: "lose-response", persisted: true },
            searchFails: failFirstUidReads(99),
        });

        const result = await prepare(program);

        const uidReads = program.requests.searches.filter(params => params.trackedEntity === U);
        // the checks before the create read by key or org unit, so every read of the uid is a reconciliation attempt
        expect(uidReads).toHaveLength(3);
        expect(program.requests.posts).toHaveLength(1);
        expect(result.data?.result).toBe("COULD_NOT_VERIFY");
    });

    it("read-backs wait by the bounded read back-off they were given", async () => {
        const program = programWith({
            ambiguousPost: { mode: "lose-response", persisted: true },
            searchFails: failFirstUidReads(99),
        });
        const started = Date.now();

        await repositoryFor(program, [40, 80]).createPrepared(candidate()).runAsync();

        expect(Date.now() - started).toBeGreaterThanOrEqual(110);
    });

    it("E1114 with failing read-backs: never a random replacement id, nothing but the derived uid is posted", async () => {
        const program = programWith({ deletedUids: [U], searchFails: failFirstUidReads(2) });

        const result = await prepare(program);

        expect(createdEntityIds(program)).toEqual([U]);
        expect(program.requests.posts).toHaveLength(1);
        expect(result.data?.result).toBe("COULD_NOT_VERIFY");
        expect(program.stored()).toHaveLength(0);
    });

    it("another entity holds the derived uid with another key: COULD_NOT_VERIFY, nothing overwritten, no random fallback", async () => {
        const program = programWith({}, [candidate({ id: U, period: "1999" })]);

        const result = await prepare(program);

        expect(result.data?.result).toBe("COULD_NOT_VERIFY");
        expect(program.requests.posts).toHaveLength(1);
        expect(createdEntityIds(program)).toEqual([U]);
        expect(program.stored()).toHaveLength(1);
    });

    it("the derived uid was deleted earlier (E1114): no random-id fallback, COULD_NOT_VERIFY", async () => {
        const program = programWith({ deletedUids: [U] });

        const result = await prepare(program);

        expect(program.requests.posts).toHaveLength(1);
        expect(createdEntityIds(program)).toEqual([U]);
        expect(result.data).toEqual({ result: "COULD_NOT_VERIFY", reason: expect.stringContaining("deleted earlier") });
        expect(program.stored()).toHaveLength(0);
    });

    it("the key is already held by an entity with another id (E1064 only): EXISTS with that entity, creates nothing more", async () => {
        const program = programWith({ createdByOtherTab: candidate({ id: "legacyRandomId" }) });

        const result = await prepare(program);

        expect(result.data).toEqual({
            result: "EXISTS",
            submission: expect.objectContaining({ id: "legacyRandomId" }),
        });
        expect(program.requests.posts).toHaveLength(1);
        expect(program.stored().map(ds => ds.id)).toEqual(["legacyRandomId"]);
    });

    it("a definite refusal that is not about the id or key is NOT_SAVED and is not repeated", async () => {
        const program = programWith({ refuseCreate: { codes: ["E5000"] } });

        const result = await prepare(program);

        expect(program.requests.posts).toHaveLength(1);
        expect(result.data?.result).toBe("NOT_SAVED");
    });

    it("E1001 (the account may not create): NO_CREATE_RIGHT, one post, nothing stored", async () => {
        const program = programWith({ refuseCreate: { codes: ["E5000", "E1001"] } });

        const result = await prepare(program);

        expect(result.data).toEqual({ result: "NO_CREATE_RIGHT" });
        expect(program.requests.posts).toHaveLength(1);
        expect(program.stored()).toEqual([]);
    });

    it("a read that fails before the post is an error and nothing is posted", async () => {
        const program = programWith({ searchFails: () => true });

        const result = await prepare(program);

        expect(result.error).toBeTruthy();
        expect(program.writes()).toBe(0);
    });
});
