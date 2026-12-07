import { vi } from "vitest";
import { Future } from "../../../domain/entities/Future";
import { DataSubmissionsRead, GlassDataSubmission } from "../../../domain/entities/GlassDataSubmission";
import { GlassGeneralInfo } from "../../../domain/entities/GlassGeneralInfo";
import { DataStoreClient } from "../../data-store/DataStoreClient";
import { GlassDataSubmissionSelectedRepository } from "../GlassDataSubmissionSelectedRepository";

const noSubmissions = () => Future.success<GlassDataSubmission[], string>([]);
const emptyRead = () => Future.success<DataSubmissionsRead, string>({ submissions: [], blocked: [] });
const done = () => Future.success<void, string>(undefined);

function stubRepository() {
    return {
        getSpecificDataSubmission: vi.fn(noSubmissions),
        getDataSubmissionsByModuleAndOU: vi.fn(emptyRead),
        getOpenDataSubmissionsByOU: vi.fn(emptyRead),
        getOrCreate: vi.fn(),
        saveMultiple: vi.fn(done),
        changeStatus: vi.fn(done),
    };
}

function setup(general: Partial<GlassGeneralInfo> | undefined) {
    const settings = { general };
    const dataStoreClient = { getObject: () => Future.success(settings.general) } as unknown as DataStoreClient;
    const dataStore = stubRepository();
    const program = stubRepository();
    const repository = new GlassDataSubmissionSelectedRepository(dataStoreClient, dataStore, program);
    return { repository, dataStore, program, settings };
}

describe("GlassDataSubmissionSelectedRepository", () => {
    it("uses the DataStore when the setting is missing", async () => {
        const { repository, dataStore, program } = setup({ countryLevel: 3 });

        await repository.getSpecificDataSubmission("AMC", "ou1", "2024").toPromise();

        expect(dataStore.getSpecificDataSubmission).toHaveBeenCalledWith("AMC", "ou1", "2024");
        expect(program.getSpecificDataSubmission).not.toHaveBeenCalled();
    });

    it("uses the DataStore when the general settings do not exist at all", async () => {
        const { repository, dataStore } = setup(undefined);

        await repository
            .changeStatus("id1", { from: ["COMPLETE"], to: "PENDING_APPROVAL" }, { id: "u", username: "n" })
            .toPromise();

        expect(dataStore.changeStatus).toHaveBeenCalledTimes(1);
    });

    it("uses the program when the setting says program, for reads and for writes", async () => {
        const { repository, dataStore, program } = setup({ dataSubmissionsStore: "program" });

        await repository.getDataSubmissionsByModuleAndOU("AMC", "ou1").toPromise();
        await repository.saveMultiple([]).toPromise();

        expect(program.getDataSubmissionsByModuleAndOU).toHaveBeenCalledTimes(1);
        expect(program.saveMultiple).toHaveBeenCalledTimes(1);
        expect(dataStore.getDataSubmissionsByModuleAndOU).not.toHaveBeenCalled();
        expect(dataStore.saveMultiple).not.toHaveBeenCalled();
    });

    it("follows the setting on every call, so a page opened before the cutover does not keep writing to the old store", async () => {
        const { repository, dataStore, program, settings } = setup({ dataSubmissionsStore: "datastore" });

        await repository.getOpenDataSubmissionsByOU("ou1", "2024").toPromise();
        settings.general = { dataSubmissionsStore: "program" };
        await repository.getOpenDataSubmissionsByOU("ou1", "2024").toPromise();

        expect(dataStore.getOpenDataSubmissionsByOU).toHaveBeenCalledTimes(1);
        expect(program.getOpenDataSubmissionsByOU).toHaveBeenCalledTimes(1);
    });

    it("goes back to the DataStore on the next call when the setting is switched back", async () => {
        const { repository, dataStore, program, settings } = setup({ dataSubmissionsStore: "program" });
        const changedBy = { id: "u", username: "n" };
        const change = { from: ["COMPLETE" as const], to: "PENDING_APPROVAL" as const };

        await repository.changeStatus("id1", change, changedBy).toPromise();
        settings.general = { dataSubmissionsStore: "datastore" };
        await repository.changeStatus("id1", change, changedBy).toPromise();
        settings.general = {};
        await repository.changeStatus("id1", change, changedBy).toPromise();

        expect(program.changeStatus).toHaveBeenCalledTimes(1);
        expect(dataStore.changeStatus).toHaveBeenCalledTimes(2);
    });

    it("fails when the general settings cannot be read, and uses neither store", async () => {
        const dataStoreClient = {
            getObject: () => Future.error("Request failed with status code 403"),
        } as unknown as DataStoreClient;
        const dataStore = stubRepository();
        const program = stubRepository();
        const repository = new GlassDataSubmissionSelectedRepository(dataStoreClient, dataStore, program);

        const result = await repository.getDataSubmissionsByModuleAndOU("AMC", "ou1").runAsync();

        expect(result.error).toBe("Request failed with status code 403");
        expect(dataStore.getDataSubmissionsByModuleAndOU).not.toHaveBeenCalled();
        expect(program.getDataSubmissionsByModuleAndOU).not.toHaveBeenCalled();
    });

    it("fails on an unknown value and uses neither store", async () => {
        const { repository, dataStore, program } = setup({ dataSubmissionsStore: "Program" as "program" });

        const result = await repository.getSpecificDataSubmission("AMC", "ou1", "2024").runAsync();

        expect(result.error).toBe('Unknown dataSubmissionsStore "Program" in the general settings');
        expect(dataStore.getSpecificDataSubmission).not.toHaveBeenCalled();
        expect(program.getSpecificDataSubmission).not.toHaveBeenCalled();
    });
});
