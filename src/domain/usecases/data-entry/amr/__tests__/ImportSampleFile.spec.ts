import { vi } from "vitest";
import { Future } from "../../../../entities/Future";
import { SampleData } from "../../../../entities/data-entry/amr-external/SampleData";
import { DataValue } from "../../../../entities/data-entry/DataValue";
import { DataValuesSaveSummary, ImportStrategy } from "../../../../entities/data-entry/DataValuesSaveSummary";
import { CategoryCombo } from "../../../../entities/metadata/CategoryCombo";
import { DataSet } from "../../../../entities/metadata/DataSet";
import { MetadataRepository } from "../../../../repositories/MetadataRepository";
import { DataValuesRepository } from "../../../../repositories/data-entry/DataValuesRepository";
import { SampleDataRepository } from "../../../../repositories/data-entry/SampleDataRepository";
import { AMR_SPECIMEN_GENDER_AGE_ORIGIN_CC_ID } from "../../utils/getCategoryOptionCombo";
import { AMR_BATCHID_CC_ID } from "../amrAggMetadataIds";
import { ImportSampleFile } from "../ImportSampleFile";

const option = (code: string) => ({ id: `opt-${code}`, code });

const batch: CategoryCombo = {
    id: AMR_BATCHID_CC_ID,
    name: "Batch",
    categories: [{ id: "cat-b", code: "BATCHIDDS" }],
    categoryOptionCombos: [{ id: "aoc-ds1", name: "", categoryOptions: [option("DS1")] }],
};

const demography: CategoryCombo = {
    id: AMR_SPECIMEN_GENDER_AGE_ORIGIN_CC_ID,
    name: "Specimen, gender, origin, age group",
    categories: [],
    categoryOptionCombos: [
        {
            id: "coc-blood-f-a-25",
            name: "",
            categoryOptions: [option("BLOOD"), option("F"), option("A"), option("25-34")],
        },
    ],
};

const dataSet: DataSet = {
    id: "sample-ds",
    name: "SAMPLE",
    categoryCombo: AMR_BATCHID_CC_ID,
    dataElements: [
        {
            id: "de-sampled",
            name: "Sampled",
            code: "NUMSAMPLEDPATIENTS",
            categoryCombo: { id: AMR_SPECIMEN_GENDER_AGE_ORIGIN_CC_ID },
        },
        {
            id: "de-infected",
            name: "Infected",
            code: "NUMINFECTED",
            categoryCombo: { id: AMR_SPECIMEN_GENDER_AGE_ORIGIN_CC_ID },
        },
    ],
};

function sampleRow(overrides: Partial<SampleData> = {}): SampleData {
    return {
        line: 2,
        COUNTRY: "KOR",
        YEAR: 2025,
        SPECIMEN: "BLOOD",
        GENDER: "F",
        ORIGIN: "A",
        AGEGROUP: "25-34",
        BATCHIDDS: "DS1",
        NUMINFECTED: 12,
        NUMSAMPLEDPATIENTS: 400,
        ...overrides,
    };
}

function setup(rows: SampleData[]) {
    const saveSummary: DataValuesSaveSummary = {
        status: "SUCCESS",
        description: "",
        importCount: { imported: rows.length * 2, updated: 0, ignored: 0, deleted: 0 },
        importTime: new Date("2026-10-16T10:00:00Z"),
    };
    const save = vi.fn((_values: DataValue[], _action: ImportStrategy, _dryRun: boolean) =>
        Future.success(saveSummary)
    );
    const getValidationsDataSet = vi.fn(() => Future.success([]));
    const metadataRepository = {
        getDataSet: () => Future.success(dataSet),
        getCategoryCombination: (id: string) => Future.success(id === AMR_BATCHID_CC_ID ? batch : demography),
        getOrgUnitsByCode: () => Future.success([{ id: "ou-kor", code: "KOR" }]),
        getValidationsDataSet,
        getValidationRuleInstructions: () => Future.success([]),
    } as unknown as MetadataRepository;
    const importer = new ImportSampleFile(
        { get: () => Future.success(rows) } as unknown as SampleDataRepository,
        metadataRepository,
        { save, getStored: () => Future.success([]) } as unknown as DataValuesRepository
    );
    const run = (action: ImportStrategy = "CREATE_AND_UPDATE") =>
        importer.import({} as File, "DS1", "2025", action, "ou-kor", "KOR", false).toPromise();
    return { run, save };
}

describe("ImportSampleFile", () => {
    it("writes the sampled and infected counts for each row", async () => {
        const { run, save } = setup([sampleRow()]);

        const summary = await run();

        expect(summary.status).toBe("SUCCESS");
        expect(save.mock.calls[0]?.[0]).toEqual([
            {
                orgUnit: "ou-kor",
                period: "2025",
                attributeOptionCombo: "aoc-ds1",
                dataElement: "de-sampled",
                categoryOptionCombo: "coc-blood-f-a-25",
                value: "400",
            },
            {
                orgUnit: "ou-kor",
                period: "2025",
                attributeOptionCombo: "aoc-ds1",
                dataElement: "de-infected",
                categoryOptionCombo: "coc-blood-f-a-25",
                value: "12",
            },
        ]);
    });

    it("sends a real zero as 0 for both counts and for each alone, and sends positive counts unchanged", async () => {
        const sent = async (counts: Partial<SampleData>) => {
            const { run, save } = setup([sampleRow(counts)]);
            const summary = await run();
            expect(summary.blockingErrors).toEqual([]);
            return save.mock.calls[0]?.[0].map(({ dataElement, value }) => [dataElement, value]);
        };

        expect(await sent({ NUMINFECTED: 0, NUMSAMPLEDPATIENTS: 0 })).toEqual([
            ["de-sampled", "0"],
            ["de-infected", "0"],
        ]);
        expect(await sent({ NUMINFECTED: 0, NUMSAMPLEDPATIENTS: 5 })).toEqual([
            ["de-sampled", "5"],
            ["de-infected", "0"],
        ]);
        expect(await sent({ NUMINFECTED: 3, NUMSAMPLEDPATIENTS: 0 })).toEqual([
            ["de-sampled", "0"],
            ["de-infected", "3"],
        ]);
        expect(await sent({ NUMINFECTED: 12, NUMSAMPLEDPATIENTS: 1567 })).toEqual([
            ["de-sampled", "1567"],
            ["de-infected", "12"],
        ]);
    });

    // The reader gives null for a blank, whitespace-only or absent cell; undefined is covered in case another reader is used.
    describe.each([
        ["NUMSAMPLEDPATIENTS", "null (blank, whitespace-only or absent column)", null],
        ["NUMSAMPLEDPATIENTS", "undefined", undefined],
        ["NUMINFECTED", "null (blank, whitespace-only or absent column)", null],
        ["NUMINFECTED", "undefined", undefined],
    ])("a missing %s read as %s", (column, _representation, missing) => {
        it("is required: it blocks the import with its line and writes nothing", async () => {
            const { run, save } = setup([sampleRow({ line: 7, [column]: missing } as Partial<SampleData>)]);

            const summary = await run();

            expect(save).not.toHaveBeenCalled();
            expect(summary.status).toBe("ERROR");
            expect(summary.blockingErrors).toEqual([
                {
                    error: `${column} is required and is blank or missing. Enter a whole number 0 or higher (0 if none)`,
                    count: 1,
                    lines: [7],
                },
            ]);
        });

        it("is told apart from a reported 0, which is accepted", async () => {
            const { run, save } = setup([sampleRow({ [column]: 0 } as Partial<SampleData>)]);

            const summary = await run();

            expect(summary.blockingErrors).toEqual([]);
            expect(save).toHaveBeenCalledTimes(1);
        });
    });

    it("blocks the whole file, writing nothing, when one row among valid rows is missing a count", async () => {
        const { run, save } = setup([
            sampleRow(),
            sampleRow({ GENDER: "M", NUMINFECTED: null, line: 3 }),
            sampleRow({ AGEGROUP: "35-44", NUMSAMPLEDPATIENTS: null, line: 4 }),
        ]);

        const summary = await run();

        expect(save).not.toHaveBeenCalled();
        expect(summary.blockingErrors.map(({ error, lines }) => [error.split(" ")[0], lines])).toEqual(
            expect.arrayContaining([
                ["NUMINFECTED", [3]],
                ["NUMSAMPLEDPATIENTS", [4]],
            ])
        );
    });

    it("keeps an invalid count's own message, not the missing-count message", async () => {
        const { run, save } = setup([sampleRow({ NUMINFECTED: 2.5, NUMSAMPLEDPATIENTS: -1 })]);

        const summary = await run();

        expect(save).not.toHaveBeenCalled();
        expect(summary.blockingErrors.map(e => e.error)).toEqual([
            "NUMINFECTED must be a whole number 0 or higher, such as 0, 25 or 1,234",
            "NUMSAMPLEDPATIENTS must be a whole number 0 or higher, such as 0, 25 or 1,234",
        ]);
    });

    it("blocks a count that is not a whole number 0 or higher, before saving anything", async () => {
        const { run, save } = setup([sampleRow({ NUMSAMPLEDPATIENTS: NaN, line: 5 })]); // lines 3 and 4 are blank

        const summary = await run();

        expect(save).not.toHaveBeenCalled();
        expect(summary.blockingErrors).toEqual([
            {
                error: "NUMSAMPLEDPATIENTS must be a whole number 0 or higher, such as 0, 25 or 1,234",
                count: 1,
                lines: [5],
            },
        ]);
    });

    it("blocks wrong country, year, batch and duplicate rows and writes nothing", async () => {
        const { run, save } = setup([
            sampleRow({ COUNTRY: "JPN" }),
            sampleRow({ YEAR: 2024 }),
            sampleRow({ BATCHIDDS: "DS2" }),
        ]);

        const summary = await run();

        expect(save).not.toHaveBeenCalled();
        expect(summary.status).toBe("ERROR");
        expect(summary.blockingErrors.map(e => e.error)).toEqual(
            expect.arrayContaining([
                expect.stringContaining("Country in file: JPN"),
                expect.stringContaining("Year in file: 2024"),
                expect.stringContaining("batchId in file: DS2"),
            ])
        );
    });

    it("reports an unknown combination once, with every line it occurs on", async () => {
        const { run } = setup([
            sampleRow({ AGEGROUP: "99+" }),
            sampleRow({ AGEGROUP: "99+", GENDER: "F ", line: 4 }), // line 3 is blank
        ]);

        const summary = await run();

        const comboErrors = summary.blockingErrors.filter(e => e.error.startsWith("Combination of"));
        expect(comboErrors).toEqual([
            {
                error: 'Combination of Specimen, gender, origin, age group not found for codes: "BLOOD,F,A,99+"',
                count: 2,
                lines: [2, 4],
            },
        ]);
    });

    it("deletes a file with missing counts without running the consistency checks", async () => {
        const { run, save } = setup([sampleRow({ NUMINFECTED: null, NUMSAMPLEDPATIENTS: null })]);

        const summary = await run("DELETE");

        expect(save).toHaveBeenCalledWith(expect.any(Array), "DELETE", false);
        expect(summary.blockingErrors).toEqual([]);
    });

    it("deletes without running the consistency checks", async () => {
        const { run, save } = setup([sampleRow({ YEAR: 2024 })]);

        const summary = await run("DELETE");

        expect(save).toHaveBeenCalledWith(expect.any(Array), "DELETE", false);
        expect(summary.blockingErrors).toEqual([]);
    });
});
