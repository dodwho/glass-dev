import { TextDecoder } from "node:util";
import { vi } from "vitest";
import * as XLSX from "xlsx";
import { Future } from "../../../../domain/entities/Future";
import { DataValue } from "../../../../domain/entities/data-entry/DataValue";
import { DataValuesSaveSummary, ImportStrategy } from "../../../../domain/entities/data-entry/DataValuesSaveSummary";
import { CategoryCombo } from "../../../../domain/entities/metadata/CategoryCombo";
import { DataSet } from "../../../../domain/entities/metadata/DataSet";
import { MetadataRepository } from "../../../../domain/repositories/MetadataRepository";
import { DataValuesRepository } from "../../../../domain/repositories/data-entry/DataValuesRepository";
import { AMR_BATCHID_CC_ID } from "../../../../domain/usecases/data-entry/amr/amrAggMetadataIds";
import { ImportSampleFile } from "../../../../domain/usecases/data-entry/amr/ImportSampleFile";
import { AMR_SPECIMEN_GENDER_AGE_ORIGIN_CC_ID } from "../../../../domain/usecases/data-entry/utils/getCategoryOptionCombo";
import { SampleDataCSVDeafultRepository } from "../SampleDataCSVDeafultRepository";

// The jsdom environment has no TextDecoder; browsers and Node do.
Object.assign(global, { TextDecoder });

// From the file bytes to the write: the real reader and the real import checks, with only DHIS2 replaced.
// NUMINFECTED and NUMSAMPLEDPATIENTS are mandatory whole numbers 0 or higher: 0 is a reported value, blank is not.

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
    dataElements: ["NUMSAMPLEDPATIENTS", "NUMINFECTED"].map(code => ({
        id: `de-${code}`,
        name: code,
        code,
        categoryCombo: { id: AMR_SPECIMEN_GENDER_AGE_ORIGIN_CC_ID },
    })),
};

const COLUMNS = [
    "COUNTRY",
    "YEAR",
    "SPECIMEN",
    "GENDER",
    "ORIGIN",
    "AGEGROUP",
    "NUMINFECTED",
    "NUMSAMPLEDPATIENTS",
    "BATCHID",
];
const fileRow = (infected: unknown, sampled: unknown) => [
    "KOR",
    2025,
    "BLOOD",
    "F",
    "A",
    "25-34",
    infected,
    sampled,
    "DS1",
];
const csv = (...rows: unknown[][]) =>
    Buffer.from([COLUMNS, ...rows].map(row => row.join(",")).join("\n") + "\n") as unknown as ArrayBuffer;
const xlsx = (columns: string[], ...rows: unknown[][]) => {
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([columns, ...rows]), "Data");
    return XLSX.write(workbook, { type: "buffer", bookType: "xlsx" }) as unknown as ArrayBuffer;
};
const withoutColumn = (column: string) => {
    const keep = COLUMNS.map(name => name !== column);
    const dropped = (row: unknown[]) => row.filter((_cell, index) => keep[index]);
    return xlsx(dropped(COLUMNS) as string[], dropped(fileRow(12, 400)));
};

async function importBytes(bytes: ArrayBuffer) {
    const rows = await new SampleDataCSVDeafultRepository().getFromArrayBuffer(bytes).toPromise();
    const saveSummary: DataValuesSaveSummary = {
        status: "SUCCESS",
        description: "",
        importCount: { imported: rows.length * 2, updated: 0, ignored: 0, deleted: 0 },
        importTime: new Date("2026-12-07T10:00:00Z"),
    };
    const save = vi.fn((_values: DataValue[], _action: ImportStrategy, _dryRun: boolean) =>
        Future.success(saveSummary)
    );
    const importer = new ImportSampleFile(
        new SampleDataCSVDeafultRepository(),
        {
            getDataSet: () => Future.success(dataSet),
            getCategoryCombination: (id: string) => Future.success(id === AMR_BATCHID_CC_ID ? batch : demography),
            getOrgUnitsByCode: () => Future.success([{ id: "ou-kor", code: "KOR" }]),
            getValidationsDataSet: () => Future.success([]),
            getValidationRuleInstructions: () => Future.success([]),
        } as unknown as MetadataRepository,
        { save, getStored: () => Future.success([]) } as unknown as DataValuesRepository
    );
    const summary = await importer
        .import(new File([bytes], "SAMPLE.csv"), "DS1", "2025", "CREATE_AND_UPDATE", "ou-kor", "KOR", false)
        .toPromise();
    return { summary, save, rows };
}

const required = (column: string) =>
    `${column} is required and is blank or missing. Enter a whole number 0 or higher (0 if none)`;

describe("SAMPLE file with NUMINFECTED and NUMSAMPLEDPATIENTS, read and imported", () => {
    it.each([
        ["CSV blank NUMSAMPLEDPATIENTS", csv(fileRow(12, "")), "NUMSAMPLEDPATIENTS"],
        ["CSV whitespace-only NUMSAMPLEDPATIENTS", csv(fileRow(12, "   ")), "NUMSAMPLEDPATIENTS"],
        ["CSV blank NUMINFECTED", csv(fileRow("", 400)), "NUMINFECTED"],
        ["CSV whitespace-only NUMINFECTED", csv(fileRow("   ", 400)), "NUMINFECTED"],
        ["XLSX empty NUMSAMPLEDPATIENTS cell", xlsx(COLUMNS, fileRow(12, undefined)), "NUMSAMPLEDPATIENTS"],
        ["XLSX empty-text NUMSAMPLEDPATIENTS cell", xlsx(COLUMNS, fileRow(12, "")), "NUMSAMPLEDPATIENTS"],
        ["XLSX whitespace-only NUMSAMPLEDPATIENTS cell", xlsx(COLUMNS, fileRow(12, "   ")), "NUMSAMPLEDPATIENTS"],
        ["XLSX empty NUMINFECTED cell", xlsx(COLUMNS, fileRow(undefined, 400)), "NUMINFECTED"],
        ["XLSX empty-text NUMINFECTED cell", xlsx(COLUMNS, fileRow("", 400)), "NUMINFECTED"],
        ["XLSX whitespace-only NUMINFECTED cell", xlsx(COLUMNS, fileRow("   ", 400)), "NUMINFECTED"],
        ["XLSX without the NUMINFECTED column", withoutColumn("NUMINFECTED"), "NUMINFECTED"],
        ["XLSX without the NUMSAMPLEDPATIENTS column", withoutColumn("NUMSAMPLEDPATIENTS"), "NUMSAMPLEDPATIENTS"],
    ])("%s is refused as missing and nothing is written", async (_name, bytes, column) => {
        const { summary, save } = await importBytes(bytes);

        expect(save).not.toHaveBeenCalled();
        expect(summary.status).toBe("ERROR");
        expect(summary.blockingErrors.map(e => e.error)).toEqual([required(column)]);
    });

    it.each([
        ["CSV", csv(fileRow(0, 0))],
        ["XLSX numeric", xlsx(COLUMNS, fileRow(0, 0))],
        ["XLSX text", xlsx(COLUMNS, fileRow("0", "0"))],
    ])("%s zero for both counts is accepted and written as 0", async (_name, bytes) => {
        const { summary, save, rows } = await importBytes(bytes);

        expect(rows.map(({ NUMINFECTED, NUMSAMPLEDPATIENTS }) => [NUMINFECTED, NUMSAMPLEDPATIENTS])).toEqual([[0, 0]]);
        expect(summary.blockingErrors).toEqual([]);
        expect(save.mock.calls[0]?.[0].map(({ dataElement, value }) => [dataElement, value])).toEqual([
            ["de-NUMSAMPLEDPATIENTS", "0"],
            ["de-NUMINFECTED", "0"],
        ]);
    });

    it("writes positive whole numbers, with a thousands comma, unchanged", async () => {
        const { summary, save } = await importBytes(xlsx(COLUMNS, fileRow(12, "1,567")));

        expect(summary.blockingErrors).toEqual([]);
        expect(save.mock.calls[0]?.[0].map(({ dataElement, value }) => [dataElement, value])).toEqual([
            ["de-NUMSAMPLEDPATIENTS", "1567"],
            ["de-NUMINFECTED", "12"],
        ]);
    });

    it.each(["abc", "2.5", "-1"])("%s in NUMINFECTED is still refused as not a whole number", async value => {
        const { summary, save } = await importBytes(csv(fileRow(value, 400)));

        expect(save).not.toHaveBeenCalled();
        expect(summary.blockingErrors.map(e => e.error)).toEqual([
            "NUMINFECTED must be a whole number 0 or higher, such as 0, 25 or 1,234",
        ]);
    });
});
