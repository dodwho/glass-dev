import { Future } from "../../../domain/entities/Future";
import { GlassDataSubmission, StatusChange } from "../../../domain/entities/GlassDataSubmission";
import { DataStoreClient } from "../../data-store/DataStoreClient";
import { GlassDataSubmissionsDefaultRepository } from "../GlassDataSubmissionDefaultRepository";

const changedBy = { id: "userId12345", username: "some.user" };

function submission(id: string, overrides: Partial<GlassDataSubmission> = {}): GlassDataSubmission {
    return {
        id,
        module: "AMC",
        orgUnit: "ou1",
        period: "2024",
        status: "NOT_COMPLETED",
        statusHistory: [{ to: "NOT_COMPLETED", changedAt: "2024-01-01T00:00:00.000Z" }],
        ...overrides,
    };
}

/** The data-submissions key, answered asynchronously (as over HTTP) and copied in and out (as JSON). */
function fakeStore(initial: GlassDataSubmission[]) {
    let stored: GlassDataSubmission[] = JSON.parse(JSON.stringify(initial));
    let writes = 0;
    const later = <T>(value: () => T) =>
        Future.fromPromise(new Promise<T>(resolve => setTimeout(() => resolve(value()), 5)));
    const read = () => later(() => JSON.parse(JSON.stringify(stored)) as GlassDataSubmission[]);
    const client = {
        listCollection: read,
        getObjectsFilteredByProps: (_key: string, filters: Map<string, unknown>) =>
            read().map(list =>
                list.filter(ds =>
                    [...filters].every(([prop, value]) => ds[prop as keyof GlassDataSubmission] === value)
                )
            ),
        saveObject: (_key: string, value: GlassDataSubmission[]) =>
            later(() => {
                writes++;
                stored = JSON.parse(JSON.stringify(value));
            }),
    } as unknown as DataStoreClient;
    return { client, stored: () => stored, writes: () => writes };
}

describe("GlassDataSubmissionsDefaultRepository.getOrCreate", () => {
    it("stores the candidate when no submission exists for its key", async () => {
        const store = fakeStore([submission("other", { period: "2023" })]);
        const result = await new GlassDataSubmissionsDefaultRepository(store.client)
            .getOrCreate(submission("new"))
            .toPromise();

        expect(result.id).toBe("new");
        expect(store.stored().map(ds => ds.id)).toEqual(["other", "new"]);
    });

    it("returns the stored submission and writes nothing when one exists", async () => {
        const store = fakeStore([submission("existing", { status: "APPROVED" })]);
        const result = await new GlassDataSubmissionsDefaultRepository(store.client)
            .getOrCreate(submission("new"))
            .toPromise();

        expect(result.id).toBe("existing");
        expect(store.writes()).toBe(0);
    });

    it("picks the most used of several stored submissions, always the same one, and adds none", async () => {
        const used = submission("zUsed", {
            status: "COMPLETE",
            statusHistory: [
                { to: "NOT_COMPLETED", changedAt: "2024-01-01T00:00:00.000Z" },
                { from: "NOT_COMPLETED", to: "COMPLETE", changedAt: "2024-02-01T00:00:00.000Z" },
            ],
        });
        const store = fakeStore([submission("aEmpty"), used, submission("bEmpty")]);
        const repository = new GlassDataSubmissionsDefaultRepository(store.client);

        const first = await repository.getOrCreate(submission("new")).toPromise();
        const second = await repository.getOrCreate(submission("new2")).toPromise();

        expect([first.id, second.id]).toEqual(["zUsed", "zUsed"]);
        expect(store.stored()).toHaveLength(3);
    });

    it("creates one submission when two page parts ask for it at the same time", async () => {
        const store = fakeStore([]);
        const repository = new GlassDataSubmissionsDefaultRepository(store.client);

        const [a, b] = await Promise.all([
            repository.getOrCreate(submission("fromStatusHook")).toPromise(),
            repository.getOrCreate(submission("fromIdHook")).toPromise(),
        ]);

        expect(store.stored().map(ds => ds.id)).toEqual(["fromStatusHook"]);
        expect([a.id, b.id]).toEqual(["fromStatusHook", "fromStatusHook"]);
    });
});

describe("GlassDataSubmissionsDefaultRepository.changeStatus", () => {
    const submit: StatusChange = { from: ["COMPLETE", "UPDATE_REQUEST_ACCEPTED"], to: "PENDING_APPROVAL" };

    it("changes an allowed status and records who changed it", async () => {
        const store = fakeStore([submission("ds1", { status: "COMPLETE" })]);
        await new GlassDataSubmissionsDefaultRepository(store.client)
            .changeStatus("ds1", submit, changedBy)
            .toPromise();

        const saved = store.stored()[0];
        expect(saved?.status).toBe("PENDING_APPROVAL");
        expect(saved?.statusHistory.at(-1)).toEqual(
            expect.objectContaining({ from: "COMPLETE", to: "PENDING_APPROVAL", changedBy })
        );
    });

    it("refuses with a reload message when the stored status changed meanwhile, and writes nothing", async () => {
        const store = fakeStore([submission("ds1", { status: "APPROVED" })]);
        const result = await new GlassDataSubmissionsDefaultRepository(store.client)
            .changeStatus("ds1", submit, changedBy)
            .runAsync();

        expect(result.error).toBe(
            "The data submission is now APPROVED, so it cannot be changed to PENDING_APPROVAL. It may have been changed meanwhile: please reload the page."
        );
        expect(store.writes()).toBe(0);
        expect(store.stored()[0]?.status).toBe("APPROVED");
    });

    it("refuses the second of two identical changes", async () => {
        const store = fakeStore([submission("ds1", { status: "COMPLETE" })]);
        const repository = new GlassDataSubmissionsDefaultRepository(store.client);

        const [first, second] = await Promise.all([
            repository.changeStatus("ds1", submit, changedBy).runAsync(),
            repository.changeStatus("ds1", submit, changedBy).runAsync(),
        ]);

        expect(first.error).toBeUndefined();
        expect(second.error).toContain("is now PENDING_APPROVAL");
        expect(store.stored()[0]?.statusHistory).toHaveLength(2);
    });

    it("keeps both of two parallel changes to different submissions", async () => {
        const store = fakeStore([
            submission("ds1", { status: "COMPLETE" }),
            submission("ds2", { status: "COMPLETE", period: "2023" }),
        ]);
        const repository = new GlassDataSubmissionsDefaultRepository(store.client);

        await Promise.all([
            repository.changeStatus("ds1", submit, changedBy).toPromise(),
            repository.changeStatus("ds2", submit, changedBy).toPromise(),
        ]);

        expect(store.stored().map(ds => ds.status)).toEqual(["PENDING_APPROVAL", "PENDING_APPROVAL"]);
    });

    it("fails when the submission does not exist", async () => {
        const store = fakeStore([]);
        const result = await new GlassDataSubmissionsDefaultRepository(store.client)
            .changeStatus("missing", submit, changedBy)
            .runAsync();

        expect(result.error).toBe("Data Submission does not exist");
    });

    it("lets the next write run after a refused one", async () => {
        const store = fakeStore([submission("ds1", { status: "APPROVED" })]);
        const repository = new GlassDataSubmissionsDefaultRepository(store.client);

        await repository.changeStatus("ds1", submit, changedBy).runAsync();
        await repository
            .changeStatus("ds1", { from: ["APPROVED"], to: "PENDING_UPDATE_APPROVAL" }, changedBy)
            .toPromise();

        expect(store.stored()[0]?.status).toBe("PENDING_UPDATE_APPROVAL");
    });
});
