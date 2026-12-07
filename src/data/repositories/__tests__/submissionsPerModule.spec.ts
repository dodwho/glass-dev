import { MODULE_NAMES } from "../../../domain/entities/GlassModule";
import { submissionNotPreparedMessage } from "../../../domain/entities/GlassDataSubmission";
import { GetSpecificDataSubmissionUseCase } from "../../../domain/usecases/GetSpecificDataSubmissionUseCase";
import { moduleProperties } from "../../../domain/utils/ModuleProperties";
import { getGlassDataSubmissionRepository } from "../GlassDataSubmissionSelectedRepository";
import { fakeStore } from "./fakeSubmissionsDataStore";
import { fakeProgram } from "./fakeSubmissionsProgram";
import { submission } from "./glassDataSubmissionsContract";

/**
 * Opening a module's data submission page, for every module that can create its own submission. Switch on "datastore":
 * the submission is created in the DataStore list, as before, and the program is not touched. Switch on "program"
 * (decision 7 Dec 2026): a page load never creates; a key nobody prepared is "not prepared", with zero POSTs, and a
 * stored submission is opened.
 */
const STORES = ["program", "datastore"] as const;
const moduleNames = [...moduleProperties.keys()];

function setup(store: typeof STORES[number], initial = [] as ReturnType<typeof submission>[]) {
    const dataStore = fakeStore(initial, [], { dataSubmissionsStore: store });
    const program = fakeProgram(initial);
    const repository = getGlassDataSubmissionRepository(program.api, dataStore.client);
    const open = (moduleName: string) =>
        new GetSpecificDataSubmissionUseCase(repository)
            .execute(`${moduleName}-id`, moduleName, "ou1", "2024", false)
            .runAsync();
    return { dataStore, program, open };
}

describe("every module with its own data submission", () => {
    it("covers the five modules that have properties (EAR has none)", () => {
        expect([...moduleNames].sort()).toEqual(
            [
                MODULE_NAMES.AMC,
                MODULE_NAMES.AMR,
                MODULE_NAMES.AMR_FUNGAL,
                MODULE_NAMES.AMR_INDIVIDUAL,
                MODULE_NAMES.EGASP,
            ].sort()
        );
        expect(moduleProperties.has(MODULE_NAMES.EAR)).toBe(false);
    });

    describe.each(moduleNames)("%s", moduleName => {
        it("program: a key nobody prepared is 'not prepared', with zero POSTs and nothing stored anywhere", async () => {
            const { open, program, dataStore } = setup("program");

            const { data, error } = await open(moduleName);

            expect(data).toBeUndefined();
            expect(error).toBe(submissionNotPreparedMessage());
            expect(program.requests.posts).toHaveLength(0);
            expect(program.writes()).toBe(0);
            expect(program.stored()).toEqual([]);
            expect(dataStore.writes()).toBe(0);
        });

        it("creates the submission in the DataStore list, and not in the program", async () => {
            const { open, program, dataStore } = setup("datastore");

            const { data, error } = await open(moduleName);

            expect(error).toBeUndefined();
            expect(dataStore.stored()).toEqual([data]);
            expect(dataStore.stored()[0]).toMatchObject({ module: `${moduleName}-id`, orgUnit: "ou1", period: "2024" });
            expect(program.writes()).toBe(0);
        });

        it("program: opens a prepared submission (keyed module|orgUnit|period) twice, with zero POSTs", async () => {
            const stored = submission(`${moduleName}-sub`, {
                module: `${moduleName}-id`,
                orgUnit: "ou1",
                period: "2024",
            });
            const { open, program, dataStore } = setup("program", [stored]);

            const first = await open(moduleName);
            const second = await open(moduleName);

            expect(first.error).toBeUndefined();
            expect(first.data?.id).toBe(stored.id);
            expect(second.data?.id).toBe(stored.id);
            expect(program.requests.posts).toHaveLength(0);
            expect(program.stored().map(item => item.id)).toEqual([stored.id]);
            expect(dataStore.writes()).toBe(0);
        });

        it("datastore: opens the stored submission again without a second one", async () => {
            const { open, dataStore } = setup("datastore");

            const first = await open(moduleName);
            const second = await open(moduleName);

            expect(second.data?.id).toBe(first.data?.id);
            expect(dataStore.stored().length).toBe(1);
        });
    });

    describe("EAR, which has no module properties and so creates none", () => {
        it.each(STORES)("reads a stored EAR submission (%s) and writes nothing", async store => {
            const stored = submission("ear1", { module: "EAR-id" });
            const { open, program, dataStore } = setup(store, [stored]);

            const { data, error } = await open("EAR");

            expect(error).toBeUndefined();
            expect(data?.id).toBe("ear1");
            expect(program.writes() + dataStore.writes()).toBe(0);
        });

        it.each(STORES)("does not create one when none is stored (%s)", async store => {
            const { open, program, dataStore } = setup(store);

            expect((await open("EAR")).error).toBe("Cannot find data submission");
            expect(program.writes() + dataStore.writes()).toBe(0);
        });
    });
});
