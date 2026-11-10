import { Future } from "../../../domain/entities/Future";
import { GlassDataSubmission } from "../../../domain/entities/GlassDataSubmission";
import { GlassModule } from "../../../domain/entities/GlassModule";
import { DataStoreClient } from "../../data-store/DataStoreClient";
import { DataStoreKeys } from "../../data-store/DataStoreKeys";
import { GlassDataSubmissionsDefaultRepository } from "../GlassDataSubmissionDefaultRepository";
import { ContractHarness, describeDataSubmissionsContract, submission } from "./glassDataSubmissionsContract";

/** The data-submissions key, answered asynchronously (as over HTTP) and copied in and out (as JSON). */
function fakeStore(initial: GlassDataSubmission[], modules: Pick<GlassModule, "id" | "name">[] = []) {
    let stored: GlassDataSubmission[] = JSON.parse(JSON.stringify(initial));
    let writes = 0;
    const later = <T>(value: () => T) =>
        Future.fromPromise(new Promise<T>(resolve => setTimeout(() => resolve(value()), 5)));
    const read = () => later(() => JSON.parse(JSON.stringify(stored)) as GlassDataSubmission[]);
    const client = {
        listCollection: (key: string) => (key === DataStoreKeys.MODULES ? later(() => modules) : read()),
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

const makeHarness = (initial: GlassDataSubmission[], modules?: Pick<GlassModule, "id" | "name">[]): ContractHarness => {
    const store = fakeStore(initial, modules);
    return {
        repository: new GlassDataSubmissionsDefaultRepository(store.client),
        stored: store.stored,
        writes: store.writes,
    };
};

describeDataSubmissionsContract("DataStore adapter", makeHarness);

describe("GlassDataSubmissionsDefaultRepository.getOrCreate with duplicates stored by older app versions", () => {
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
});
