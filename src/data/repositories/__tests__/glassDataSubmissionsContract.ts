import {
    GlassDataSubmission,
    StatusChange,
    submissionNotPreparedMessage,
} from "../../../domain/entities/GlassDataSubmission";
import { AMC_MODULE_ID } from "../../../domain/entities/GlassMetadataReferences";
import { GlassModule } from "../../../domain/entities/GlassModule";
import { GlassDataSubmissionsRepository } from "../../../domain/repositories/GlassDataSubmissionRepository";

export const changedBy = { id: "userId12345", username: "some.user" };

export function submission(id: string, overrides: Partial<GlassDataSubmission> = {}): GlassDataSubmission {
    return {
        id,
        module: AMC_MODULE_ID,
        orgUnit: "ou1",
        period: "2024",
        status: "NOT_COMPLETED",
        statusHistory: [{ to: "NOT_COMPLETED", changedAt: "2024-01-01T00:00:00.000Z" }],
        ...overrides,
    };
}

/** A store holding `initial`, answering asynchronously as over HTTP, with a way to read back what it holds. */
export type ContractHarness = {
    repository: GlassDataSubmissionsRepository;
    stored: () => GlassDataSubmission[];
    /** Requests that changed the store (a read does not count). */
    writes: () => number;
    /** The id the store gives a submission it creates from this candidate, when it does not keep the candidate's own. */
    createdId?: (candidate: GlassDataSubmission) => string;
};

export type MakeHarness = (
    initial: GlassDataSubmission[],
    modules?: Pick<GlassModule, "id" | "name">[]
) => ContractHarness;

const createdId = (store: ContractHarness, candidate: GlassDataSubmission) =>
    store.createdId?.(candidate) ?? candidate.id;

export type ContractOptions = {
    /**
     * Whether `getOrCreate` and `saveMultiple` store a missing key (the DataStore adapter) or only read and fail with
     * the not-prepared text (the Tracker adapter, decision 7 Dec 2026: creation is the operator's explicit action).
     */
    pageLoadsCreate: boolean;
};

/**
 * What every store behind `GlassDataSubmissionsRepository` must do (roadmap SUB-2 behaviours, run against the DataStore
 * adapter and the program adapter): one submission per key, a status change only from an expected status, and no lost
 * change when calls run together.
 */
export function describeDataSubmissionsContract(
    storeName: string,
    makeHarness: MakeHarness,
    options: ContractOptions = { pageLoadsCreate: true }
): void {
    describe(`${storeName}: reading`, () => {
        it("finds a submission by module, org unit and period", async () => {
            const { repository } = makeHarness([
                submission("a"),
                submission("b", { period: "2023" }),
                submission("c", { orgUnit: "ou2" }),
            ]);

            const found = await repository.getSpecificDataSubmission(AMC_MODULE_ID, "ou1", "2024").toPromise();

            expect(found.map(ds => ds.id)).toEqual(["a"]);
        });

        it("returns the history and the current status of what it finds", async () => {
            const history = [
                { to: "NOT_COMPLETED" as const, changedAt: "2024-01-01T00:00:00.000Z" },
                {
                    from: "NOT_COMPLETED" as const,
                    to: "COMPLETE" as const,
                    changedAt: "2024-02-01T00:00:00.000Z",
                    changedBy,
                },
            ];
            const { repository } = makeHarness([submission("a", { status: "COMPLETE", statusHistory: history })]);

            const [found] = await repository.getSpecificDataSubmission(AMC_MODULE_ID, "ou1", "2024").toPromise();

            expect(found?.status).toBe("COMPLETE");
            expect(found?.statusHistory).toEqual(history);
        });

        it("finds nothing for a key that is not stored", async () => {
            const { repository } = makeHarness([submission("a")]);

            expect(await repository.getSpecificDataSubmission(AMC_MODULE_ID, "ou1", "2020").toPromise()).toEqual([]);
        });

        it("lists the submissions of one module in one org unit", async () => {
            const { repository } = makeHarness([
                submission("a"),
                submission("b", { period: "2023" }),
                submission("c", { module: "AMR" }),
                submission("d", { orgUnit: "ou2" }),
            ]);

            const found = await repository.getDataSubmissionsByModuleAndOU(AMC_MODULE_ID, "ou1").toPromise();

            expect(found.submissions.map(ds => ds.id).sort()).toEqual(["a", "b"]);
            expect(found.blocked).toEqual([]);
        });

        it("lists the submissions of one period in one org unit, without the modules that have no open submissions", async () => {
            const { repository } = makeHarness(
                [
                    submission("a"),
                    submission("b", { module: "EGASP-ID" }),
                    submission("c", { period: "2023" }),
                    submission("d", { orgUnit: "ou2" }),
                ],
                [
                    { id: AMC_MODULE_ID, name: "AMC" },
                    { id: "EGASP-ID", name: "EGASP" },
                ]
            );

            const found = await repository.getOpenDataSubmissionsByOU("ou1", "2024").toPromise();

            expect(found.submissions.map(ds => ds.id)).toEqual(["a"]);
            expect(found.blocked).toEqual([]);
        });
    });

    describe(`${storeName}: getOrCreate`, () => {
        if (options.pageLoadsCreate) {
            it("stores the candidate when no submission exists for its key", async () => {
                const store = makeHarness([submission("other", { period: "2023" })]);
                const result = await store.repository.getOrCreate(submission("new")).toPromise();

                expect(result.id).toBe(createdId(store, submission("new")));
                expect(store.stored().map(ds => ds.id)).toEqual(["other", createdId(store, submission("new"))]);
            });
        } else {
            it("fails with the not-prepared text and writes nothing when no submission exists for its key", async () => {
                const store = makeHarness([submission("other", { period: "2023" })]);
                const result = await store.repository.getOrCreate(submission("new")).runAsync();

                expect(result.error).toBe(submissionNotPreparedMessage());
                expect(store.writes()).toBe(0);
                expect(store.stored().map(ds => ds.id)).toEqual(["other"]);
            });
        }

        it("returns the stored submission and writes nothing when one exists", async () => {
            const store = makeHarness([
                submission("existing", {
                    status: "APPROVED",
                    statusHistory: [{ to: "APPROVED", changedAt: "2024-01-01T00:00:00.000Z" }],
                }),
            ]);
            const result = await store.repository.getOrCreate(submission("new")).toPromise();

            expect(result.id).toBe("existing");
            expect(store.writes()).toBe(0);
        });

        if (options.pageLoadsCreate) {
            it("creates one submission when two page parts ask for it at the same time", async () => {
                const store = makeHarness([]);

                const [a, b] = await Promise.all([
                    store.repository.getOrCreate(submission("fromStatusHook")).toPromise(),
                    store.repository.getOrCreate(submission("fromIdHook")).toPromise(),
                ]);

                const id = createdId(store, submission("fromStatusHook"));
                expect(store.stored().map(ds => ds.id)).toEqual([id]);
                expect([a.id, b.id]).toEqual([id, id]);
            });
        } else {
            it("writes nothing when two page parts ask for a key that is not stored", async () => {
                const store = makeHarness([]);

                const results = await Promise.all([
                    store.repository.getOrCreate(submission("fromStatusHook")).runAsync(),
                    store.repository.getOrCreate(submission("fromIdHook")).runAsync(),
                ]);

                expect(results.map(result => result.error)).toEqual([
                    submissionNotPreparedMessage(),
                    submissionNotPreparedMessage(),
                ]);
                expect(store.writes()).toBe(0);
            });
        }
    });

    describe(`${storeName}: saveMultiple`, () => {
        if (options.pageLoadsCreate) {
            it("adds the submissions whose key is not stored and leaves the others as they are", async () => {
                const store = makeHarness([submission("existing")]);

                await store.repository
                    .saveMultiple([submission("duplicate"), submission("new", { period: "2023" })])
                    .toPromise();

                expect(store.stored().map(ds => ds.id)).toEqual([
                    "existing",
                    createdId(store, submission("new", { period: "2023" })),
                ]);
            });
        } else {
            it("fails with the not-prepared text for a key that is not stored, and writes nothing", async () => {
                const store = makeHarness([submission("existing")]);

                const result = await store.repository
                    .saveMultiple([submission("duplicate"), submission("new", { period: "2023" })])
                    .runAsync();

                expect(result.error).toBe(submissionNotPreparedMessage());
                expect(store.writes()).toBe(0);
                expect(store.stored().map(ds => ds.id)).toEqual(["existing"]);
            });
        }
    });

    describe(`${storeName}: changeStatus`, () => {
        const submit: StatusChange = { from: ["COMPLETE", "UPDATE_REQUEST_ACCEPTED"], to: "PENDING_APPROVAL" };
        const complete = (id: string, overrides: Partial<GlassDataSubmission> = {}) =>
            submission(id, {
                status: "COMPLETE",
                statusHistory: [{ to: "COMPLETE", changedAt: "2024-01-01T00:00:00.000Z" }],
                ...overrides,
            });

        it("changes an allowed status and records who changed it", async () => {
            const store = makeHarness([complete("ds1")]);
            await store.repository.changeStatus("ds1", submit, changedBy).toPromise();

            const saved = store.stored()[0];
            expect(saved?.status).toBe("PENDING_APPROVAL");
            expect(saved?.statusHistory.at(-1)).toEqual(
                expect.objectContaining({ from: "COMPLETE", to: "PENDING_APPROVAL", changedBy })
            );
        });

        it("refuses with a reload message when the stored status changed meanwhile, and writes nothing", async () => {
            const store = makeHarness([
                complete("ds1", {
                    status: "APPROVED",
                    statusHistory: [{ to: "APPROVED", changedAt: "2024-01-01T00:00:00.000Z" }],
                }),
            ]);
            const result = await store.repository.changeStatus("ds1", submit, changedBy).runAsync();

            expect(result.error).toBe(
                "The data submission is now APPROVED, so it cannot be changed to PENDING_APPROVAL. It may have been changed meanwhile: please reload the page."
            );
            expect(store.writes()).toBe(0);
            expect(store.stored()[0]?.status).toBe("APPROVED");
        });

        it("refuses the second of two identical changes", async () => {
            const store = makeHarness([complete("ds1")]);

            const [first, second] = await Promise.all([
                store.repository.changeStatus("ds1", submit, changedBy).runAsync(),
                store.repository.changeStatus("ds1", submit, changedBy).runAsync(),
            ]);

            expect(first.error).toBeUndefined();
            expect(second.error).toContain("is now PENDING_APPROVAL");
            expect(store.stored()[0]?.statusHistory).toHaveLength(2);
        });

        it("keeps both of two parallel changes to different submissions", async () => {
            const store = makeHarness([complete("ds1"), complete("ds2", { period: "2023" })]);

            await Promise.all([
                store.repository.changeStatus("ds1", submit, changedBy).toPromise(),
                store.repository.changeStatus("ds2", submit, changedBy).toPromise(),
            ]);

            expect(store.stored().map(ds => ds.status)).toEqual(["PENDING_APPROVAL", "PENDING_APPROVAL"]);
        });

        it("fails when the submission does not exist", async () => {
            const store = makeHarness([]);
            const result = await store.repository.changeStatus("missing", submit, changedBy).runAsync();

            expect(result.error).toBe("Data Submission does not exist");
        });

        it("lets the next write run after a refused one", async () => {
            const store = makeHarness([
                complete("ds1", {
                    status: "APPROVED",
                    statusHistory: [{ to: "APPROVED", changedAt: "2024-01-01T00:00:00.000Z" }],
                }),
            ]);

            await store.repository.changeStatus("ds1", submit, changedBy).runAsync();
            await store.repository
                .changeStatus("ds1", { from: ["APPROVED"], to: "PENDING_UPDATE_APPROVAL" }, changedBy)
                .toPromise();

            expect(store.stored()[0]?.status).toBe("PENDING_UPDATE_APPROVAL");
        });
    });
}
