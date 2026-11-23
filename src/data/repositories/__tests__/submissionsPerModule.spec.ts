import { MODULE_NAMES } from "../../../domain/entities/GlassModule";
import { GetSpecificDataSubmissionUseCase } from "../../../domain/usecases/GetSpecificDataSubmissionUseCase";
import { moduleProperties } from "../../../domain/utils/ModuleProperties";
import { getGlassDataSubmissionRepository } from "../GlassDataSubmissionSelectedRepository";
import { dataSubmissionsProgramIds as ids } from "../utils/dataSubmissionsProgram";
import { fakeStore } from "./fakeSubmissionsDataStore";
import { fakeProgram } from "./fakeSubmissionsProgram";
import { submission } from "./glassDataSubmissionsContract";

/**
 * Opening a module's data submission page, for every module that can create its own submission, with the switch
 * `dataSubmissionsStore` on "program" and on "datastore": the submission is created in the store the switch names
 * (keyed `module|orgUnit|period` in the program) and the other store is not touched.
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
        it("creates the submission in the program, keyed module|orgUnit|period, and not in the DataStore", async () => {
            const { open, program, dataStore } = setup("program");

            const { data, error } = await open(moduleName);

            expect(error).toBeUndefined();
            expect(data).toMatchObject({
                module: `${moduleName}-id`,
                orgUnit: "ou1",
                period: "2024",
                status: "NOT_COMPLETED",
            });
            const created = program.requests.posts.flatMap(post => post.request.trackedEntities ?? []);
            expect(created).toHaveLength(1);
            expect(created[0].attributes).toEqual([
                { attribute: ids.keyAttribute, value: `${moduleName}-id|ou1|2024` },
            ]);
            expect(program.stored().map(ds => ds.id)).toEqual([data?.id]);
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

        it.each(STORES)("opens the stored submission again without a second one (%s)", async store => {
            const { open, program, dataStore } = setup(store);

            const first = await open(moduleName);
            const second = await open(moduleName);

            expect(second.data?.id).toBe(first.data?.id);
            expect((store === "program" ? program.stored() : dataStore.stored()).length).toBe(1);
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
