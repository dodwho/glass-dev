import { ProgramGenerated04 } from "../../entities/data-entry/program-templates/ProgramGenerated.04";
import { TrackerProgramGenerated03 } from "../../entities/data-entry/program-templates/TrackerProgramGenerated.03";
import { CellRef, SheetRef } from "../../entities/Template";
import { ExcelRepository, ReadCellOptions } from "../../repositories/ExcelRepository";
import { InstanceRepository } from "../../repositories/InstanceRepository";
import { ExcelReader } from "../ExcelReader";

/** A "Data Entry" sheet of the event program template (v4): program in A4, data element ids in row 5, data from row 6. */
function fakeExcel(cells: Record<string, string>) {
    const column = (ref: string) => ref.replace(/\d+$/, "");
    const row = (ref: string) => ref.replace(/^[A-Z]+/, "");
    const repository = {
        getSheets: async () => [{ index: 0, name: "Data Entry", active: true }],
        getCellsInRange: async (_id: string, { rowStart, columnStart }: { rowStart: number; columnStart: string }) =>
            Object.keys(cells)
                .filter(ref => parseInt(row(ref)) >= rowStart && column(ref) >= columnStart)
                .map(ref => ({ type: "cell", sheet: "Data Entry", ref })),
        findRelativeCell: async (_id: string, location?: SheetRef, cell?: CellRef) => {
            if (!location || location.type === "range") return undefined;
            if (location.type === "cell") return location;
            const ref =
                location.type === "column"
                    ? `${location.ref}${row(cell?.ref ?? "")}`
                    : `${column(cell?.ref ?? "")}${location.ref}`;
            return { type: "cell", sheet: location.sheet, ref };
        },
        readCell: async (_id: string, ref?: CellRef | { type: "value"; id: string }, options?: ReadCellOptions) => {
            if (!ref) return undefined;
            if (ref.type === "value") return ref.id;
            return options?.formula ? undefined : cells[ref.ref];
        },
        listDefinedNames: async () => [],
        buildRowNumber: (ref: string) => parseInt(row(ref)),
    } as unknown as ExcelRepository;
    const instanceRepository = { getProgramAsync: async () => [{ id: "program" }] } as unknown as InstanceRepository;
    return new ExcelReader(repository, instanceRepository);
}

describe("ExcelReader, event program template", () => {
    it("keeps a row with data but no date (empty period) instead of dropping it, and skips rows with only empty cells", async () => {
        const reader = fakeExcel({
            A4: "program",
            G5: "dataElementA",
            H5: "dataElementB",
            B6: "clinic",
            F6: "2024-03-01",
            G6: "12",
            B7: "clinic",
            G7: "34",
            H8: " ",
        });

        const dataPackage = await reader.readTemplate(new ProgramGenerated04(), "program");

        expect(
            dataPackage?.dataEntries.map(entry => ({ period: entry.period, values: entry.dataValues.length }))
        ).toEqual([
            { period: "2024-03-01", values: 1 },
            { period: "", values: 1 },
        ]);
    });

    it("gives each row its own group, so a value repeated in column A (event id) cannot merge rows", async () => {
        const reader = fakeExcel({
            A4: "program",
            G5: "dataElementA",
            A6: "UGA",
            B6: "clinic",
            F6: "2023-03-01",
            G6: "12",
            A7: "UGA",
            B7: "clinic",
            F7: "2023-03-01",
            G7: "34",
        });

        const dataPackage = await reader.readTemplate(new ProgramGenerated04(), "program");

        expect(dataPackage?.dataEntries.map(entry => entry.group)).toEqual(["6", "7"]);
    });

    it("gives a row after blank rows its own line in the file, so error lines do not shift", async () => {
        const reader = fakeExcel({
            A4: "program",
            G5: "dataElementA",
            F6: "2023-03-01",
            G6: "12",
            G7: " ",
            H8: "",
            F9: "2023-03-01",
            G9: "34",
        });

        const dataPackage = await reader.readTemplate(new ProgramGenerated04(), "program");

        expect(dataPackage?.dataEntries.map(entry => entry.group)).toEqual(["6", "9"]);
    });
});

/** The AMC product template (tracker v3): sheets "TEI Instances" (attribute ids in row 5, products from row 6) and
 * "Stage 1" (stage in A1, data element ids in row 2, consumption from row 3). Keys are "Sheet!A1"; `formulas` stands
 * for what the drop-down lookup returns (the id behind a typed value). */
function fakeTrackerExcel(cells: Record<string, string>, formulas: Record<string, string>) {
    const column = (ref: string) => ref.replace(/\d+$/, "");
    const row = (ref: string) => ref.replace(/^[A-Z]+/, "");
    const key = (ref: CellRef) => `${ref.sheet}!${ref.ref}`;
    const repository = {
        getSheets: async () =>
            ["Validation", "TEI Instances", "Stage 1"].map((name, index) => ({ index, name, active: index === 1 })),
        getCellsInRange: async (
            _id: string,
            range: { sheet: string; rowStart: number; rowEnd?: number; columnStart: string }
        ) =>
            Object.keys(cells)
                .map(k => k.split("!") as [string, string])
                .filter(([sheet, ref]) => sheet === range.sheet && column(ref) >= range.columnStart)
                .filter(
                    ([, ref]) => parseInt(row(ref)) >= range.rowStart && parseInt(row(ref)) <= (range.rowEnd ?? 1e6)
                )
                .map(([sheet, ref]) => ({ type: "cell", sheet, ref })),
        findRelativeCell: async (_id: string, location?: SheetRef, cell?: CellRef) => {
            if (!location || location.type === "range") return undefined;
            if (location.type === "cell") return location;
            const ref =
                location.type === "column"
                    ? `${location.ref}${row(cell?.ref ?? "")}`
                    : `${column(cell?.ref ?? "")}${location.ref}`;
            return { type: "cell", sheet: location.sheet, ref };
        },
        readCell: async (_id: string, ref?: CellRef | { type: "value"; id: string }, options?: ReadCellOptions) => {
            if (!ref) return undefined;
            if (ref.type === "value") return ref.id;
            return options?.formula ? formulas[key(ref)] : cells[key(ref)];
        },
        listDefinedNames: async () => [],
        buildRowNumber: (ref: string) => parseInt(row(ref)),
    } as unknown as ExcelRepository;
    const dataForm = { id: "program", dataElements: [{ id: "quantity" }], trackedEntityType: { featureType: "none" } };
    const instanceRepository = { getProgramAsync: async () => [dataForm] } as unknown as InstanceRepository;
    return new ExcelReader(repository, instanceRepository);
}

describe("ExcelReader, AMC product (tracker) template", () => {
    it("keeps a product whose org unit is not in the drop-down list (with its text) and a consumption row without a date", async () => {
        const reader = fakeTrackerExcel(
            {
                "TEI Instances!A6": "tei1",
                "TEI Instances!B6": "Armenia",
                "TEI Instances!D6": "2020-01-01",
                "TEI Instances!F6": "P1",
                "TEI Instances!A7": "tei2",
                "TEI Instances!B7": " ARN ",
                "TEI Instances!D7": "2020-01-01",
                "TEI Instances!F7": "P2",
                "TEI Instances!F8": "",
                "Stage 1!E2": "Quantity",
                "Stage 1!B3": "tei1",
                "Stage 1!D3": "2020-03-01",
                "Stage 1!E3": "10",
                "Stage 1!B4": "tei2",
                "Stage 1!E4": "20",
            },
            {
                "Validation!A1": "program",
                "TEI Instances!B6": "ouARM",
                "TEI Instances!F5": "productId",
                "Stage 1!A1": "stage",
                "Stage 1!E2": "quantity",
            }
        );

        const dataPackage = await reader.readTemplate(new TrackerProgramGenerated03(), "program");
        if (dataPackage?.type !== "trackerPrograms") throw new Error("Expected a tracker data package");

        expect(dataPackage.trackedEntityInstances.map(tei => [tei.id, tei.orgUnit.id])).toEqual([
            ["tei1", "ouARM"],
            ["tei2", "ARN"],
        ]);
        expect(dataPackage.dataEntries.map(entry => [entry.trackedEntityInstance, entry.period])).toEqual([
            ["tei1", "2020-03-01"],
            ["tei2", ""],
        ]);
    });

    it("gives each product its line in the file, also after a row of empty cells", async () => {
        const reader = fakeTrackerExcel(
            {
                "TEI Instances!A6": "tei1",
                "TEI Instances!F6": "P1",
                "TEI Instances!A7": "tei2",
                "TEI Instances!F7": "P2",
                "TEI Instances!F8": "",
                "TEI Instances!A9": "tei3",
                "TEI Instances!F9": "P3",
            },
            { "Validation!A1": "program", "TEI Instances!F5": "productId" }
        );

        const dataPackage = await reader.readTemplate(new TrackerProgramGenerated03(), "program");
        if (dataPackage?.type !== "trackerPrograms") throw new Error("Expected a tracker data package");

        expect(dataPackage.trackedEntityInstances.map(tei => [tei.id, tei.line])).toEqual([
            ["tei1", 6],
            ["tei2", 7],
            ["tei3", 9],
        ]);
    });
});
