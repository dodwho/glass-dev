import { TextDecoder } from "node:util";
import * as XLSX from "xlsx";
import { SampleDataCSVDeafultRepository } from "../SampleDataCSVDeafultRepository";

// The jsdom environment has no TextDecoder; browsers and Node do.
Object.assign(global, { TextDecoder });

const HEADER = "COUNTRY,YEAR,SPECIMEN,GENDER,ORIGIN,AGEGROUP,NUMINFECTED,NUMSAMPLEDPATIENTS,BATCHID";

describe("SampleDataCSVDeafultRepository", () => {
    it("gives each row its line in the file, counting the header and the blank lines", async () => {
        const row = (gender: string) => `KOR,2025,BLOOD,${gender},A,25-34,12,400,DS1`;
        // A Node Buffer goes through the same XLSX.read path as the browser's File.arrayBuffer().
        const data = Buffer.from([HEADER, row("F"), "", "", row("M")].join("\n") + "\n") as unknown as ArrayBuffer;

        const rows = await new SampleDataCSVDeafultRepository().getFromArrayBuffer(data).toPromise();

        expect(rows.map(({ GENDER, line }) => [GENDER, line])).toEqual([
            ["F", 2],
            ["M", 5],
        ]);
    });

    describe("NUMINFECTED and NUMSAMPLEDPATIENTS", () => {
        const read = (header: string, ...lines: string[]) => {
            const data = Buffer.from([header, ...lines].join("\n") + "\n") as unknown as ArrayBuffer;
            return new SampleDataCSVDeafultRepository().getFromArrayBuffer(data).toPromise();
        };
        const counts = (rows: Array<{ NUMINFECTED: unknown; NUMSAMPLEDPATIENTS: unknown }>) =>
            rows.map(({ NUMINFECTED, NUMSAMPLEDPATIENTS }) => [NUMINFECTED, NUMSAMPLEDPATIENTS]);

        it("keeps a zero the country supplied as the number 0", async () => {
            expect(counts(await read(HEADER, "KOR,2025,BLOOD,F,A,25-34,0,0,DS1"))).toEqual([[0, 0]]);
        });

        it("reads a blank or whitespace count as missing, not as 0", async () => {
            const rows = await read(HEADER, "KOR,2025,BLOOD,F,A,25-34,,400,DS1", "KOR,2025,BLOOD,M,A,25-34,12,   ,DS1");
            expect(counts(rows)).toEqual([
                [null, 400],
                [12, null],
            ]);
        });

        it("reads a column that is absent from the file as missing, not as 0", async () => {
            const header = "COUNTRY,YEAR,SPECIMEN,GENDER,ORIGIN,AGEGROUP,NUMSAMPLEDPATIENTS,BATCHID";
            expect(counts(await read(header, "KOR,2025,BLOOD,F,A,25-34,400,DS1"))).toEqual([[null, 400]]);
        });

        it("leaves a positive whole number, with or without thousands commas, unchanged", async () => {
            const rows = await read(HEADER, 'KOR,2025,BLOOD,F,A,25-34,12,"1,567",DS1');
            expect(counts(rows)).toEqual([[12, 1567]]);
        });

        it("still reads text that is not a number as NaN, for the whole-number check to refuse", async () => {
            const rows = await read(HEADER, "KOR,2025,BLOOD,F,A,25-34,abc,2.5,DS1");
            expect(counts(rows)).toEqual([[NaN, 2.5]]);
        });
    });

    // A real .xlsx file, read through the same SheetJS path as the browser and the servers. An empty cell is not
    // written to the sheet at all, so it arrives as undefined; a text cell can be "" or spaces; a number cell is a number.
    describe("NUMINFECTED and NUMSAMPLEDPATIENTS in an .xlsx file", () => {
        const XLSX_HEADER = [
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
        const readXlsx = (header: string[], ...rows: unknown[][]) => {
            const workbook = XLSX.utils.book_new();
            XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([header, ...rows]), "Data");
            const bytes: Buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
            return new SampleDataCSVDeafultRepository().getFromArrayBuffer(bytes as unknown as ArrayBuffer).toPromise();
        };
        const xlsxRow = (infected: unknown, sampled: unknown) => [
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
        const counts = (rows: Array<{ NUMINFECTED: unknown; NUMSAMPLEDPATIENTS: unknown }>) =>
            rows.map(({ NUMINFECTED, NUMSAMPLEDPATIENTS }) => [NUMINFECTED, NUMSAMPLEDPATIENTS]);

        it("keeps a numeric 0 as 0 and positive numbers unchanged", async () => {
            const rows = await readXlsx(XLSX_HEADER, xlsxRow(0, 0), xlsxRow(12, 400), xlsxRow("1,567", "25"));
            expect(counts(rows)).toEqual([
                [0, 0],
                [12, 400],
                [1567, 25],
            ]);
        });

        it("reads a text cell of 0 as 0", async () => {
            expect(counts(await readXlsx(XLSX_HEADER, xlsxRow("0", "0")))).toEqual([[0, 0]]);
        });

        it("reads an empty cell (no cell in the sheet) as missing, not as 0", async () => {
            const rows = await readXlsx(XLSX_HEADER, xlsxRow(undefined, 400), xlsxRow(12, undefined));
            expect(counts(rows)).toEqual([
                [null, 400],
                [12, null],
            ]);
        });

        it("reads an empty-text cell and a whitespace-only cell as missing, not as 0", async () => {
            const rows = await readXlsx(XLSX_HEADER, xlsxRow("", 400), xlsxRow(12, "   "), xlsxRow(" ", ""));
            expect(counts(rows)).toEqual([
                [null, 400],
                [12, null],
                [null, null],
            ]);
        });

        it("reads a column that is absent from the sheet as missing, not as 0", async () => {
            const header = XLSX_HEADER.filter(column => column !== "NUMINFECTED");
            const row = ["KOR", 2025, "BLOOD", "F", "A", "25-34", 400, "DS1"];
            expect(counts(await readXlsx(header, row))).toEqual([[null, 400]]);
        });

        it("still reads text that is not a number as NaN, and a decimal as a decimal, for the whole-number check", async () => {
            expect(counts(await readXlsx(XLSX_HEADER, xlsxRow("abc", 2.5)))).toEqual([[NaN, 2.5]]);
        });
    });
});
