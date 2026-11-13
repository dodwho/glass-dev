import { TextDecoder } from "node:util";
import * as XLSX from "xlsx";
import { getFileLine, SpreadsheetXlsxDataSource } from "../SpreadsheetXlsxDefaultRepository";

// The jsdom environment has no TextDecoder; browsers and Node do.
Object.assign(global, { TextDecoder });

// XLSX.read auto-detects a Node Buffer reliably under the jsdom env, whereas a bare ArrayBuffer
// is not picked up there (a SheetJS environment-detection quirk; the real browser app passes a
// File.arrayBuffer() that works fine). readFromArrayBuffer forwards its argument straight to
// XLSX.read, so handing it a Buffer exercises the same code path.
function csvToArrayBuffer(csv: string): ArrayBuffer {
    return bytesToArrayBuffer(Buffer.from(csv, "utf8"));
}

function bytesToArrayBuffer(bytes: Buffer): ArrayBuffer {
    return bytes as unknown as ArrayBuffer;
}

async function readFirstRow(data: ArrayBuffer) {
    const spreadsheet = await new SpreadsheetXlsxDataSource().readFromArrayBuffer(data);
    return { headers: spreadsheet.sheets[0]?.headers, row: spreadsheet.sheets[0]?.rows[0] };
}

describe("SpreadsheetXlsxDataSource text encoding", () => {
    it("reads a UTF-8 CSV without garbling non-ASCII characters", async () => {
        const { row } = await readFirstRow(csvToArrayBuffer("DISKLOAD,PATHOGEN\n30µg,Café\n"));

        expect(row).toEqual({ DISKLOAD: "30µg", PATHOGEN: "Café" });
    });

    it("drops a UTF-8 byte order mark from the first header", async () => {
        const { headers, row } = await readFirstRow(csvToArrayBuffer("﻿DISKLOAD,X\n10µg,1\n"));

        expect(headers).toEqual(["DISKLOAD", "X"]);
        expect(row).toEqual({ DISKLOAD: "10µg", X: "1" });
    });

    // WP2-15: the browser used to read such a file as Latin-1 and the server stored replacement characters.
    describe("refuses text that is not valid UTF-8", () => {
        // "µ" is the single byte 0xB5 in Windows-1252, which is not valid UTF-8: one bad byte in the file.
        const withBadByte = (before: string, after: string) =>
            bytesToArrayBuffer(Buffer.concat([Buffer.from(before), Buffer.from([0xb5]), Buffer.from(after)]));

        it("names the file and says how to fix it", async () => {
            const read = new SpreadsheetXlsxDataSource().readFromArrayBuffer(
                withBadByte("DISKLOAD,X\n30", "g,1\n"),
                "ZMB_2024.csv"
            );

            await expect(read).rejects.toThrow(
                /^The file ZMB_2024\.csv could not be read \(it is not valid UTF-8 text/
            );
            await expect(read).rejects.toThrow(/Save the file as CSV UTF-8 and upload it again\)$/);
        });

        it("refuses the same file read through a File", async () => {
            const file = new File([Buffer.from("DISKLOAD,X\n30"), Buffer.from([0xb5]), Buffer.from("g,1\n")], "a.csv");
            Object.defineProperty(file, "arrayBuffer", {
                value: async () => withBadByte("DISKLOAD,X\n30", "g,1\n"),
            });

            await expect(new SpreadsheetXlsxDataSource().read(file)).rejects.toThrow(
                /could not be read \(it is not valid/
            );
        });

        it("refuses a multi-byte character cut off at the end of the file", async () => {
            const cut = bytesToArrayBuffer(Buffer.concat([Buffer.from("A,B\n1,"), Buffer.from([0xc2])]));

            await expect(new SpreadsheetXlsxDataSource().readFromArrayBuffer(cut)).rejects.toThrow(/not valid UTF-8/);
        });
    });

    it("still reads .xlsx workbooks from their bytes", async () => {
        const workbook = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(
            workbook,
            XLSX.utils.aoa_to_sheet([
                ["DISKLOAD", "X"],
                ["30µg", 1],
            ]),
            "Data"
        );
        const xlsx: Buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });

        const { row } = await readFirstRow(bytesToArrayBuffer(xlsx));

        expect(row).toEqual({ DISKLOAD: "30µg", X: 1 });
    });
});

describe("SpreadsheetXlsxDataSource read failures", () => {
    // A zip signature followed by junk: the bytes pass for an .xlsx and then fail to open.
    const corruptXlsx = bytesToArrayBuffer(Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(40, 7)]));

    it("fails with the file name when a workbook cannot be opened, instead of returning an empty spreadsheet", async () => {
        await expect(new SpreadsheetXlsxDataSource().readFromArrayBuffer(corruptXlsx, "ZMB_2024.xlsx")).rejects.toThrow(
            /^The file ZMB_2024\.xlsx could not be read \(.+\)$/
        );
    });

    it("fails when the bytes of a file cannot be read, and names the File it was given", async () => {
        const unreadable = new File(["x"], "broken.csv");
        Object.defineProperty(unreadable, "arrayBuffer", { value: () => Promise.reject(new Error("disk gone")) });

        await expect(new SpreadsheetXlsxDataSource().read(unreadable)).rejects.toThrow(
            "The file broken.csv could not be read (disk gone)"
        );
        await expect(new SpreadsheetXlsxDataSource().readFromBlob(unreadable)).rejects.toThrow(
            "The file broken.csv could not be read (disk gone)"
        );
    });
});

describe("SpreadsheetXlsxDataSource text files with rows of the wrong width (WP2-14)", () => {
    it("refuses a .txt whose row has more values than the header, naming the file and the row", async () => {
        const tsv = "COUNTRY\tYEAR\tSPECIMEN\nSLE\t2024\tURINE\nSLE\t2024\tURINE\tEXTRA\n";

        await expect(
            new SpreadsheetXlsxDataSource().readFromArrayBuffer(csvToArrayBuffer(tsv), "SLE-RIS.txt")
        ).rejects.toThrow(
            /^The file SLE-RIS\.txt could not be read \(1 rows have a different number of values.*on lines 3 of the file\)/
        );
    });

    it("reads a text file with CR CR LF line endings, as before", async () => {
        const tsv = "COUNTRY\tYEAR\tSPECIMEN\r\r\nSLE\t2024\tURINE\r\r\nSLE\t2024\tBLOOD\r\r\n";

        const { row } = await readFirstRow(csvToArrayBuffer(tsv));

        expect(row).toMatchObject({ COUNTRY: "SLE", YEAR: "2024" });
    });

    it("does not look at .xlsx workbooks", async () => {
        const workbook = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([["A", "B"], [1], [1, 2, 3]]), "Data");
        const xlsx: Buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });

        const spreadsheet = await new SpreadsheetXlsxDataSource().readFromArrayBuffer(bytesToArrayBuffer(xlsx));

        expect(spreadsheet.sheets[0]?.rows).toHaveLength(2);
    });
});

describe("getFileLine", () => {
    // Header on line 1, data on line 2, a blank line 3, data on line 4, a row of empty cells on line 5
    // (a spreadsheet cell can hold ""), data on line 6: the rows read are those on lines 2, 4 and 6.
    const csv = ["ID,X", "a,1", "", "b,2", ",", "c,3"].join("\n");

    async function readLines(data: ArrayBuffer) {
        const spreadsheet = await new SpreadsheetXlsxDataSource().readFromArrayBuffer(data);
        return spreadsheet.sheets[0]?.rows.map(row => ({ id: row["ID"], line: getFileLine(row) }));
    }

    it("gives the real file line of a CSV row, counting the header and the blank lines", async () => {
        expect(await readLines(csvToArrayBuffer(csv))).toEqual([
            { id: "a", line: 2 },
            { id: "b", line: 4 },
            { id: "c", line: 6 },
        ]);
    });

    it("gives the real sheet row of an xlsx row, counting the header and the blank rows", async () => {
        const workbook = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(
            workbook,
            XLSX.utils.aoa_to_sheet([["ID", "X"], ["a", 1], [], ["b", 2], [], ["c", 3]]),
            "Data"
        );
        const xlsx: Buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });

        expect(await readLines(bytesToArrayBuffer(xlsx))).toEqual([
            { id: "a", line: 2 },
            { id: "b", line: 4 },
            { id: "c", line: 6 },
        ]);
    });
});

describe("SpreadsheetXlsxDataSource date handling", () => {
    it("keeps ISO date cells as literal YYYY-MM-DD strings (no JS Date coercion)", async () => {
        const csv = ["SAMPLE_DATE,SPECIMEN", "2024-10-09,BLOOD"].join("\n");

        const spreadsheet = await new SpreadsheetXlsxDataSource().readFromArrayBuffer(csvToArrayBuffer(csv));
        const value: unknown = spreadsheet.sheets[0]?.rows[0]?.["SAMPLE_DATE"];

        // A literal string, not a coerced Date object (a Date would be typeof "object").
        expect(typeof value).toBe("string");
        expect(value).toBe("2024-10-09");
    });

    it("keeps non-ISO date cells as their literal text so format validation can flag them", async () => {
        const csv = ["SAMPLE_DATE,SPECIMEN", "8/5/2024,BLOOD"].join("\n");

        const spreadsheet = await new SpreadsheetXlsxDataSource().readFromArrayBuffer(csvToArrayBuffer(csv));
        const value: unknown = spreadsheet.sheets[0]?.rows[0]?.["SAMPLE_DATE"];

        // A literal string, not a coerced Date object (a Date would be typeof "object").
        expect(typeof value).toBe("string");
        expect(value).toBe("8/5/2024");
    });
});
