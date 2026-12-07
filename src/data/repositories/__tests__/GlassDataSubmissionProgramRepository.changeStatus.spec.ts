import { Future } from "../../../domain/entities/Future";
import { DataStoreClient } from "../../data-store/DataStoreClient";
import { GlassDataSubmissionProgramRepository } from "../GlassDataSubmissionProgramRepository";
import { dataSubmissionsProgramIds as ids } from "../utils/dataSubmissionsProgram";
import { fakeProgram, FakeOptions } from "./fakeSubmissionsProgram";
import { changedBy, submission } from "./glassDataSubmissionsContract";

// A status change adds one event. When the answer is a 500, a timeout or a lost response, the submission's events are
// read back by its stored entity id and the intended event is looked for by its content (stage, status, org unit,
// enrolment): SAVED, NOT_SAVED (write again, same event uid, bounded) or COULD_NOT_VERIFY (stop, never write again).

const ID = "ds1";
const complete = () =>
    submission(ID, { status: "COMPLETE", statusHistory: [{ to: "COMPLETE", changedAt: "2024-01-01T00:00:00.000Z" }] });
const change = { from: ["COMPLETE" as const], to: "PENDING_APPROVAL" as const };

const noModules = { listCollection: () => Future.success([]) } as unknown as DataStoreClient;

/** Waits are zero in tests; the real defaults are 250 ms and then 750 ms. */
function repositoryFor(program: ReturnType<typeof fakeProgram>, writeBackoffMs = [0, 0], readBackoffMs = [0, 0]) {
    return new GlassDataSubmissionProgramRepository(program.api, noModules, writeBackoffMs, readBackoffMs);
}

const events = (program: ReturnType<typeof fakeProgram>) => program.entity(ID)?.enrollments[0]?.events ?? [];
const statusPosts = (program: ReturnType<typeof fakeProgram>) => program.requests.posts.map(post => post.request);
const readsOfEntity = (program: ReturnType<typeof fakeProgram>) =>
    program.requests.searches.filter(search => search.trackedEntity === ID).length;

/** The first read (before the write) works; every later read of the entity fails, like a connection that went away. */
function failReadsAfterTheWrite(getProgram: () => ReturnType<typeof fakeProgram>, failures = Infinity) {
    let failed = 0;
    return (params: Record<string, any>) =>
        params.trackedEntity === ID && getProgram().requests.posts.length > 0 && failed++ < failures;
}

function programWith(options: FakeOptions = {}) {
    return fakeProgram([complete()], options);
}

describe("GlassDataSubmissionProgramRepository.changeStatus: ambiguous answers are settled by re-reading", () => {
    it("a normal 200: one post, one new event, success", async () => {
        const program = programWith();

        await repositoryFor(program).changeStatus(ID, change, changedBy).toPromise();

        expect(program.requests.posts).toHaveLength(1);
        expect(events(program)).toHaveLength(2);
        expect(program.stored()[0]?.status).toBe("PENDING_APPROVAL");
    });

    it.each(["lose-response", "http-500"] as const)(
        "%s after the event was stored: reported as saved, and not posted twice",
        async mode => {
            const program = programWith({ ambiguousPost: { mode, persisted: true } });

            await repositoryFor(program).changeStatus(ID, change, changedBy).toPromise();

            expect(program.requests.posts).toHaveLength(1);
            expect(events(program)).toHaveLength(2);
            expect(program.stored()[0]?.status).toBe("PENDING_APPROVAL");
        }
    );

    it("HTTP 500 with nothing stored: the same event is posted again, once stored it is saved exactly once", async () => {
        const program = programWith({ ambiguousPost: { mode: "http-500", persisted: false } });

        await repositoryFor(program).changeStatus(ID, change, changedBy).toPromise();

        const posted = statusPosts(program);
        expect(posted).toHaveLength(2);
        expect(posted[1].events[0].event).toBe(posted[0].events[0].event);
        expect(events(program)).toHaveLength(2);
    });

    it("HTTP 500 every time with nothing stored: three posts at most, then an error that says it was not saved", async () => {
        const program = programWith({ ambiguousPost: { mode: "http-500", persisted: false, times: 10 } });

        const error = await repositoryFor(program)
            .changeStatus(ID, change, changedBy)
            .toPromise()
            .then(
                () => undefined,
                (e: unknown) => String(e)
            );

        expect(error).toMatch(/was not saved/);
        expect(program.requests.posts).toHaveLength(3);
        expect(events(program)).toHaveLength(1);
    });

    it("a refusal (409) with nothing stored is final: one post, not saved, no retry", async () => {
        const program = fakeProgram(
            [
                submission(ID, {
                    status: "PENDING_APPROVAL",
                    statusHistory: [{ to: "PENDING_APPROVAL", changedAt: "2024-01-01T00:00:00.000Z" }],
                }),
            ],
            { noWhoStageAccess: true }
        );

        const error = await repositoryFor(program)
            .changeStatus(ID, { from: ["PENDING_APPROVAL"], to: "APPROVED" }, changedBy)
            .toPromise()
            .then(
                () => undefined,
                (e: unknown) => String(e)
            );

        expect(error).toMatch(/was not saved/);
        expect(error).toMatch(/E1095/);
        expect(program.requests.posts).toHaveLength(1);
        expect(events(program)).toHaveLength(1);
    });

    it("three failed reads after the write: could not be verified, one post, exactly three reads, no second write", async () => {
        const program: ReturnType<typeof fakeProgram> = programWith({
            ambiguousPost: { mode: "lose-response", persisted: true },
            searchFails: params => failing(params),
        });
        const failing = failReadsAfterTheWrite(() => program);

        const error = await repositoryFor(program)
            .changeStatus(ID, change, changedBy)
            .toPromise()
            .then(
                () => undefined,
                (e: unknown) => String(e)
            );

        expect(error).toMatch(/could not be confirmed/);
        expect(error).toMatch(/do not repeat/);
        expect(program.requests.posts).toHaveLength(1);
        expect(readsOfEntity(program)).toBe(1 + 3);
    });

    it("the first read after the write fails, the second answers: the stored event is found, saved, one post", async () => {
        const fail = (() => {
            let failed = 0;
            return (params: Record<string, any>) =>
                params.trackedEntity === ID && program.requests.posts.length > 0 && failed++ < 1;
        })();
        const program: ReturnType<typeof fakeProgram> = programWith({
            ambiguousPost: { mode: "http-500", persisted: true },
            searchFails: fail,
        });

        await repositoryFor(program).changeStatus(ID, change, changedBy).toPromise();

        expect(program.requests.posts).toHaveLength(1);
        expect(events(program)).toHaveLength(2);
    });

    describe("a stored event that is not the intended one is never accepted, and nothing is written again", () => {
        const corrupt: Record<string, (event: any) => void> = {
            "another status value": event => {
                event.dataValues.find((v: any) => v.dataElement === ids.countryStatus).value = "APPROVED";
            },
            "another stage": event => {
                event.programStage = ids.whoStage;
            },
            "another organisation unit": event => {
                event.orgUnit = "ouElsewhere";
            },
        };

        it.each(Object.keys(corrupt))("%s", async name => {
            let changed = false;
            const program: ReturnType<typeof fakeProgram> = programWith({
                ambiguousPost: { mode: "lose-response", persisted: true },
                searchFails: () => {
                    if (!changed && program.requests.posts.length > 0) {
                        changed = true;
                        corrupt[name]?.(events(program)[1]);
                    }
                    return false;
                },
            });

            const error = await repositoryFor(program)
                .changeStatus(ID, change, changedBy)
                .toPromise()
                .then(
                    () => undefined,
                    (e: unknown) => String(e)
                );

            expect(error).toMatch(/could not be confirmed/);
            expect(program.requests.posts).toHaveLength(1);
        });
    });

    it("another writer's different new event appears and ours is not stored: could not be verified, no second write", async () => {
        let added = false;
        const program: ReturnType<typeof fakeProgram> = programWith({
            ambiguousPost: { mode: "http-500", persisted: false },
            searchFails: () => {
                if (!added && program.requests.posts.length > 0) {
                    added = true;
                    events(program).push({
                        event: "otherWriterEv",
                        program: ids.program,
                        programStage: ids.countryStage,
                        orgUnit: "ou1",
                        occurredAt: "2024-02-01T00:00:00.000",
                        status: "COMPLETED",
                        dataValues: [{ dataElement: ids.countryStatus, value: "UPDATE_REQUEST_ACCEPTED" }],
                    });
                }
                return false;
            },
        });

        const error = await repositoryFor(program)
            .changeStatus(ID, change, changedBy)
            .toPromise()
            .then(
                () => undefined,
                (e: unknown) => String(e)
            );

        expect(error).toMatch(/could not be confirmed/);
        expect(program.requests.posts).toHaveLength(1);
    });
});
