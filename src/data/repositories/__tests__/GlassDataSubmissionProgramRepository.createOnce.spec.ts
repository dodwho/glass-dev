import { Future } from "../../../domain/entities/Future";
import { GlassDataSubmission } from "../../../domain/entities/GlassDataSubmission";
import { DataStoreClient } from "../../data-store/DataStoreClient";
import { GlassDataSubmissionProgramRepository } from "../GlassDataSubmissionProgramRepository";
import { dataSubmissionKey, toTrackedEntity } from "../utils/dataSubmissionsProgram";
import { submissionEntityId } from "../utils/submissionId";
import { fakeProgram, FakeOptions } from "./fakeSubmissionsProgram";
import { changedBy, submission } from "./glassDataSubmissionsContract";

// One submission key maps to one tracked-entity uid, so a second create of the same key is refused by the server and an
// ambiguous answer (500, lost response) is settled by re-reading that uid. The enrolment and event ids stay random.

const candidate = (overrides: Partial<GlassDataSubmission> = {}) => submission("randomCandidateId", overrides);
const uidOf = (submissionToKey: GlassDataSubmission) => submissionEntityId(dataSubmissionKey(submissionToKey));
const U = uidOf(candidate());

const noModules = { listCollection: () => Future.success([]) } as unknown as DataStoreClient;

/** Retries run at once in tests; the real default waits 250 ms and then 750 ms. */
function repositoryFor(
    program: ReturnType<typeof fakeProgram>,
    backoffMs: number[] = [0, 0],
    readBackoffMs: number[] = [0, 0]
) {
    return new GlassDataSubmissionProgramRepository(program.api, noModules, backoffMs, readBackoffMs);
}

/** Fails the first `failures` reads of the derived uid (a lost response each time), then lets them through. */
function failFirstUidReads(failures: number) {
    let failed = 0;
    return (params: Record<string, any>) => params.trackedEntity === U && failed++ < failures;
}

const programWith = (options: FakeOptions = {}, initial: GlassDataSubmission[] = []) => fakeProgram(initial, options);
const createdEntityIds = (program: ReturnType<typeof fakeProgram>) =>
    program.requests.posts.flatMap(({ request }) => (request.trackedEntities ?? []).map((e: any) => e.trackedEntity));

describe("GlassDataSubmissionProgramRepository: create once under the derived tracked-entity uid", () => {
    it("creates the tracked entity under the uid derived from the key, not under the candidate's own id", async () => {
        const program = programWith();

        const result = await repositoryFor(program).getOrCreate(candidate()).toPromise();

        expect(createdEntityIds(program)).toEqual([U]);
        expect(result.id).toBe(U);
        expect(program.stored().map(ds => ds.id)).toEqual([U]);
    });

    it("stores one entity when two tabs create the same key together, and both get the same id", async () => {
        const program = programWith();

        const [a, b] = await Promise.all([
            repositoryFor(program).getOrCreate(candidate()).toPromise(),
            repositoryFor(program)
                .getOrCreate(candidate({ id: "otherTabCandidate" }))
                .toPromise(),
        ]);

        expect(program.stored().map(ds => ds.id)).toEqual([U]);
        expect([a.id, b.id]).toEqual([U, U]);
        expect(createdEntityIds(program)).toEqual([U, U]);
    });

    it("does not post the same entity twice for one caller after a clean 200", async () => {
        const program = programWith();

        await repositoryFor(program).getOrCreate(candidate()).toPromise();

        expect(program.requests.posts).toHaveLength(1);
    });
});

describe("GlassDataSubmissionProgramRepository: ambiguous create answers are settled by re-reading the derived uid", () => {
    it("HTTP 500 after the loser's insert failed: returns the winner's stored entity and its ids, with no second post", async () => {
        const program = programWith({
            createdByOtherTab: candidate({ id: U }),
            ambiguousPost: { mode: "http-500", persisted: false },
        });

        const result = await repositoryFor(program).getOrCreate(candidate()).toPromise();

        expect(result.id).toBe(U);
        expect(program.requests.posts).toHaveLength(1);
        expect(createdEntityIds(program)).toEqual([U]);
        expect(program.entity(U)?.enrollments).toHaveLength(1);
    });

    it("the loser's later status change uses the STORED enrolment, never its own proposed one", async () => {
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

        await repository.getOrCreate(candidate()).toPromise();
        await repository.changeStatus(U, { from: ["COMPLETE"], to: "PENDING_APPROVAL" }, changedBy).toPromise();

        const statusPost = program.requests.posts[program.requests.posts.length - 1];
        const storedEnrolment = program.entity(U)?.enrollments[0]?.enrollment;
        expect(statusPost?.request.events[0].enrollment).toBe(storedEnrolment);
        expect(storedEnrolment).not.toBe(proposed);
    });

    it("HTTP 500 after the write was stored: SAVED from the re-read, one post, no random-id fallback", async () => {
        const program = programWith({ ambiguousPost: { mode: "http-500", persisted: true } });

        const result = await repositoryFor(program).getOrCreate(candidate()).toPromise();

        expect(result.id).toBe(U);
        expect(program.requests.posts).toHaveLength(1);
        expect(program.stored()).toHaveLength(1);
    });

    it("lost response after the write was stored: SAVED from the re-read, one post", async () => {
        const program = programWith({ ambiguousPost: { mode: "lose-response", persisted: true } });

        const result = await repositoryFor(program).getOrCreate(candidate()).toPromise();

        expect(result.id).toBe(U);
        expect(program.requests.posts).toHaveLength(1);
    });

    it("HTTP 500 and nothing stored (NOT_SAVED): posts the same uid again and then succeeds", async () => {
        const program = programWith({ ambiguousPost: { mode: "http-500", persisted: false, times: 1 } });

        const result = await repositoryFor(program).getOrCreate(candidate()).toPromise();

        expect(result.id).toBe(U);
        expect(createdEntityIds(program)).toEqual([U, U]);
        expect(program.stored()).toHaveLength(1);
    });

    it("keeps failing with NOT_SAVED: stops after the first post and two retries, always on the derived uid", async () => {
        const program = programWith({ ambiguousPost: { mode: "lose-response", persisted: false, times: 99 } });

        const result = await repositoryFor(program).getOrCreate(candidate()).runAsync();

        expect(createdEntityIds(program)).toEqual([U, U, U]);
        expect(result.error).toContain("was not saved");
        expect(program.stored()).toHaveLength(0);
    });

    it("waits between retries by the bounded back-off it was given", async () => {
        const program = programWith({ ambiguousPost: { mode: "http-500", persisted: false, times: 99 } });
        const started = Date.now();

        await repositoryFor(program, [40, 80]).getOrCreate(candidate()).runAsync();

        expect(Date.now() - started).toBeGreaterThanOrEqual(110);
    });

    it("cannot re-read after an ambiguous answer: COULD_NOT_VERIFY, no second post, and the error says do not repeat", async () => {
        const program = programWith({
            ambiguousPost: { mode: "lose-response", persisted: true },
            searchFails: params => params.trackedEntity === U,
        });

        const result = await repositoryFor(program).getOrCreate(candidate()).runAsync();

        expect(program.requests.posts).toHaveLength(1);
        expect(result.error).toContain("could not be confirmed");
        expect(result.error).toContain("do not repeat");
    });

    it("first re-read fails, second succeeds: adopts the stored entity with no second post", async () => {
        const program = programWith({
            ambiguousPost: { mode: "lose-response", persisted: true },
            searchFails: failFirstUidReads(1),
        });

        const result = await repositoryFor(program).getOrCreate(candidate()).toPromise();

        expect(result.id).toBe(U);
        expect(program.requests.posts).toHaveLength(1);
        expect(program.stored()).toHaveLength(1);
    });

    it("two transient re-read failures, third succeeds: adopts the stored entity with no second post", async () => {
        const program = programWith({
            ambiguousPost: { mode: "http-500", persisted: true },
            searchFails: failFirstUidReads(2),
        });

        const result = await repositoryFor(program).getOrCreate(candidate()).toPromise();

        expect(result.id).toBe(U);
        expect(program.requests.posts).toHaveLength(1);
        expect(program.stored()).toHaveLength(1);
    });

    it("three failed re-reads: COULD_NOT_VERIFY after exactly 3 reads, no second post", async () => {
        const program = programWith({
            ambiguousPost: { mode: "lose-response", persisted: true },
            searchFails: failFirstUidReads(99),
        });

        const result = await repositoryFor(program).getOrCreate(candidate()).runAsync();

        const uidReads = program.requests.searches.filter(params => params.trackedEntity === U);
        // the checks before the create read by key or org unit, so every read of the uid is a reconciliation attempt
        expect(uidReads).toHaveLength(3);
        expect(program.requests.posts).toHaveLength(1);
        expect(result.error).toContain("could not be confirmed");
        expect(result.error).toContain("do not repeat");
    });

    it("re-reads wait by the bounded read back-off it was given", async () => {
        const program = programWith({
            ambiguousPost: { mode: "lose-response", persisted: true },
            searchFails: failFirstUidReads(99),
        });
        const started = Date.now();

        await repositoryFor(program, [0, 0], [40, 80]).getOrCreate(candidate()).runAsync();

        expect(Date.now() - started).toBeGreaterThanOrEqual(110);
    });

    it("a read that answers but finds nothing is not retried as a read failure (NOT_SAVED rule unchanged)", async () => {
        const program = programWith({ ambiguousPost: { mode: "http-500", persisted: false, times: 99 } });

        await repositoryFor(program).getOrCreate(candidate()).runAsync();

        expect(program.requests.searches.filter(params => params.trackedEntity === U)).toHaveLength(3);
        expect(program.requests.posts).toHaveLength(3);
    });

    it("E1114 with failing re-reads: never a random replacement id, nothing but the derived uid is posted", async () => {
        const program = programWith({ deletedUids: [U], searchFails: failFirstUidReads(2) });

        const result = await repositoryFor(program).getOrCreate(candidate()).runAsync();

        expect(createdEntityIds(program)).toEqual([U]);
        expect(program.requests.posts).toHaveLength(1);
        expect(result.error).toContain("could not be confirmed");
        expect(program.stored()).toHaveLength(0);
    });

    it("another entity holds the derived uid with another key: COULD_NOT_VERIFY, nothing overwritten, no random fallback", async () => {
        const program = programWith({}, [candidate({ id: U, period: "1999" })]);

        const result = await repositoryFor(program).getOrCreate(candidate()).runAsync();

        expect(result.error).toContain("could not be confirmed");
        expect(program.requests.posts).toHaveLength(1);
        expect(createdEntityIds(program)).toEqual([U]);
        expect(program.stored()).toHaveLength(1);
    });

    it("the derived uid was deleted earlier (E1114): no random-id fallback, COULD_NOT_VERIFY", async () => {
        const program = programWith({ deletedUids: [U] });

        const result = await repositoryFor(program).getOrCreate(candidate()).runAsync();

        expect(program.requests.posts).toHaveLength(1);
        expect(createdEntityIds(program)).toEqual([U]);
        expect(result.error).toContain("could not be confirmed");
        expect(program.stored()).toHaveLength(0);
    });

    it("the key is already held by an entity with another id (E1064 only): returns that stored entity, creates nothing more", async () => {
        const program = programWith({ createdByOtherTab: candidate({ id: "legacyRandomId" }) });

        const result = await repositoryFor(program).getOrCreate(candidate()).toPromise();

        expect(result.id).toBe("legacyRandomId");
        expect(program.requests.posts).toHaveLength(1);
        expect(program.stored().map(ds => ds.id)).toEqual(["legacyRandomId"]);
    });

    it("a definite refusal that is not about the id or key is NOT_SAVED and is not retried", async () => {
        const program = programWith({ refuseCreate: { codes: ["E5000"] } });

        const result = await repositoryFor(program).getOrCreate(candidate()).runAsync();

        expect(program.requests.posts).toHaveLength(1);
        expect(result.error).toContain("was not saved");
    });
});
