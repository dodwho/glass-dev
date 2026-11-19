import { GlassDataSubmission } from "../../../domain/entities/GlassDataSubmission";
import { GlassModule } from "../../../domain/entities/GlassModule";
import { GlassDataSubmissionsDefaultRepository } from "../GlassDataSubmissionDefaultRepository";
import { fakeStore } from "./fakeSubmissionsDataStore";
import { ContractHarness, describeDataSubmissionsContract, submission } from "./glassDataSubmissionsContract";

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
