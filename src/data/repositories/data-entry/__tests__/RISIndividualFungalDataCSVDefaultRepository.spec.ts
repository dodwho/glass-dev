/**
 * @vitest-environment node
 */
import { Blob as NodeBlob } from "buffer";
import * as XLSX from "xlsx";
import {
    CustomDataColumns,
    FileRows,
} from "../../../../domain/entities/data-entry/amr-individual-fungal-external/RISIndividualFungalData";
import { Future } from "../../../../domain/entities/Future";
import { RISIndividualFungalDataCSVDefaultRepository } from "../RISIndividualFungalDataCSVDefaultRepository";

const dataColumns: CustomDataColumns = [
    { key: "ISOLATEID", type: "string" },
    { key: "SAMPLE_DATE", type: "string" },
    { key: "DISKLOAD", type: "string" },
    { key: "RESULTMICVALUE", type: "number" },
];

// Line 1 header, 2 row, 3 blank, 4 row with µ, 5 row with a quoted comma, 6 and 7 blank, 8 row with no MIC value.
const CSV =
    "ISOLATEID,SAMPLE_DATE,DISKLOAD,RESULTMICVALUE\n" +
    "a1,2024-01-02,10,0.5\n" +
    "\n" +
    "a2,2024-01-03,30µg,2\n" +
    'a3,2024-01-04,"x,y",4\n' +
    "\n" +
    "\n" +
    "a4,2024-01-05,z,\n";

const EXPECTED: FileRows = {
    rows: [
        ["a1", "2024-01-02", "10", 0.5],
        ["a2", "2024-01-03", "30µg", 2],
        ["a3", "2024-01-04", "x,y", 4],
        ["a4", "2024-01-05", "z", undefined],
    ].map(values => dataColumns.map((column, index) => ({ ...column, value: values[index] } as never))),
    lines: [2, 4, 5, 8],
};

const repository = new RISIndividualFungalDataCSVDefaultRepository();

function csvBlob(): Blob {
    return new NodeBlob([CSV], { type: "text/csv" }) as unknown as Blob;
}

async function readInChunks(blob: Blob, chunkSize: number): Promise<FileRows> {
    const result: FileRows = { rows: [], lines: [] };
    await repository
        .getFromBlobInChunks(dataColumns, blob, chunkSize, chunk => {
            result.rows.push(...chunk.rows);
            result.lines.push(...chunk.lines);
            return Future.success(true);
        })
        .toPromise();
    return result;
}

describe("RISIndividualFungalDataCSVDefaultRepository: same file, same rows and lines", () => {
    it("reads a CSV the same way through the SheetJS path (sync import) and the PapaParse path (async import)", async () => {
        const viaSheetJs = await repository.getFromBlob(dataColumns, csvBlob()).toPromise();
        const viaPapaParse = await readInChunks(csvBlob(), 3);

        expect(viaSheetJs).toEqual(EXPECTED);
        expect(viaPapaParse).toEqual(EXPECTED);
    });

    it("reads the same content saved as .xlsx with the same rows and lines", async () => {
        const sheet = XLSX.utils.aoa_to_sheet([
            ["ISOLATEID", "SAMPLE_DATE", "DISKLOAD", "RESULTMICVALUE"],
            ["a1", "2024-01-02", "10", 0.5],
            [],
            ["a2", "2024-01-03", "30µg", 2],
            ["a3", "2024-01-04", "x,y", 4],
            [],
            [],
            ["a4", "2024-01-05", "z"],
        ]);
        const workbook = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(workbook, sheet, "Sheet1");
        const bytes = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" }) as Buffer;
        const xlsx = new NodeBlob([bytes]) as unknown as Blob;

        const rows = await repository.getFromBlob(dataColumns, xlsx).toPromise();
        const chunked = await readInChunks(new NodeBlob([bytes]) as unknown as Blob, 3);

        expect(rows).toEqual(EXPECTED);
        expect(chunked).toEqual(EXPECTED);
    });
});
