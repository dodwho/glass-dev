import { Blob as NodeBlob } from "node:buffer";
import _ from "lodash";
import Papa from "papaparse";
import {
    findFieldCountMismatches,
    getDateValue,
    getNumberValue,
    getRowCountAndSelectDistinctFromCsv,
    parseCsvBlobInChunks,
    toNumberOrUndefined,
} from "../CSVUtils";
import { Row } from "../../../../domain/repositories/SpreadsheetXlsxRepository";

describe("getNumberValue", () => {
    const cell = (value: unknown) => ({ RESISTANT: value } as unknown as Row<string>);

    it("reads numbers typed as text and numeric cells", () => {
        expect(getNumberValue(cell("174"), "RESISTANT")).toBe(174);
        expect(getNumberValue(cell(" 12 "), "RESISTANT")).toBe(12);
        expect(getNumberValue(cell(7038), "RESISTANT")).toBe(7038);
    });

    // Australia's 2024 RIS file has counts such as "1,567"; GLASS before 1.6.45 stored them as 1567.
    it("reads a whole number written with comma thousands separators", () => {
        expect(getNumberValue(cell("1,567"), "RESISTANT")).toBe(1567);
        expect(getNumberValue(cell(" 1,234,567 "), "RESISTANT")).toBe(1234567);
    });

    // Before 1.6.45 "1,5" was read as 15: anything that is not exactly in thousands groups stays invalid.
    it("does not guess at other uses of a comma", () => {
        for (const value of ["1,5", "12,34", "1,2345", ",123", "1,234.5"]) {
            expect(getNumberValue(cell(value), "RESISTANT")).toBeNaN();
        }
    });

    // Current behaviour, recorded on purpose: a blank cell is read as 0.
    it("reads a blank or missing cell as 0", () => {
        expect(getNumberValue(cell(""), "RESISTANT")).toBe(0);
        expect(getNumberValue({} as Row<string>, "RESISTANT")).toBe(0);
    });
});

describe("parseCsvBlobInChunks", () => {
    it("keeps a multi-byte character intact across the 1 MB read boundary", async () => {
        // Node reads the blob in 1 MB (1,048,576-byte) slices. With a 73-byte header and 100-byte rows
        // ("µ" is two bytes in UTF-8, at offset 2 in each row), row 10485 starts at byte 1,048,573, so its
        // "µ" is split across the first two slices.
        const header = `DISKLOAD,FILL${"_".repeat(59)}\n`;
        const line = `30µg,${"x".repeat(93)}\n`;
        expect([Buffer.byteLength(header), Buffer.byteLength(line)]).toEqual([73, 100]);
        const rowCount = 10_600;
        // The jsdom Blob has no arrayBuffer(); Node's Blob does, like a browser File.
        const blob = new NodeBlob([header + line.repeat(rowCount)]) as unknown as Blob;
        const values: unknown[] = [];

        await parseCsvBlobInChunks<Array<{ value: unknown }>>(
            [{ key: "DISKLOAD", type: "string" }],
            blob,
            50_000,
            async chunk => {
                chunk.forEach(row => values.push(row[0]?.value));
                return true;
            }
        );

        expect(values).toHaveLength(rowCount);
        expect(values.filter(value => value !== "30µg")).toEqual([]);
    });

    describe("file lines", () => {
        const columns = [
            { key: "A", type: "string" as const },
            { key: "B", type: "string" as const },
        ];

        async function readAll(csv: string, chunkSize: number) {
            const blob = new NodeBlob([csv]) as unknown as Blob;
            const rows: string[] = [];
            const lines: number[] = [];
            const chunkLengths: number[] = [];
            await parseCsvBlobInChunks<Array<{ value: unknown }>>(
                columns,
                blob,
                chunkSize,
                async (chunk, chunkLines) => {
                    chunkLengths.push(chunk.length);
                    expect(chunkLines).toHaveLength(chunk.length);
                    rows.push(...chunk.map(row => `${row[0]?.value}|${row[1]?.value}`));
                    lines.push(...chunkLines);
                    return true;
                }
            );
            return { rows, lines, chunkLengths };
        }

        it("gives each row its real line: blank lines are not rows but are counted", async () => {
            // line 1 header, 2 row, 3 blank, 4 row, 5 only commas (a row of empty cells, kept as today),
            // 6 quoted comma, 7 blank, 8 blank, 9 row; the final newline adds no row. Three columns, as PapaParse
            // only detects the delimiter when the lines average about two fields or more (blank lines count as one).
            const csv = 'A,B,C\n1,x,c\n\n2,y,c\n,,\n3,"y,z",c\n\n\n4,µ,c\n';

            const { rows, lines } = await readAll(csv, 2);

            expect(rows).toEqual(["1|x", "2|y", "|", "3|y,z", "4|µ"]);
            expect(lines).toEqual([2, 4, 5, 6, 9]);
        });

        it.each([
            ["LF", "\n\nA,B,C\n1,x,c\n\n2,y,c\n"],
            ["CRLF", "\r\n\r\nA,B,C\r\n1,x,c\r\n\r\n2,y,c\r\n"],
            ["a byte order mark and LF", "\uFEFF\n\nA,B,C\n1,x,c\n\n2,y,c\n"],
        ])("takes the header after blank lines at the top of the file (%s), counting them", async (_name, csv) => {
            const { rows, lines } = await readAll(csv, 2);

            expect(rows).toEqual(["1|x", "2|y"]);
            expect(lines).toEqual([4, 6]);
        });

        it("keeps counting across chunks of rows and drops blank lines at the chunk edges", async () => {
            const csv = "A,B,C\n1,a,c\n2,b,c\n\n3,c,c\n4,d,c\n\n5,e,c\n";

            const { rows, lines, chunkLengths } = await readAll(csv, 2);

            expect(rows).toEqual(["1|a", "2|b", "3|c", "4|d", "5|e"]);
            expect(lines).toEqual([2, 3, 5, 6, 8]);
            expect(chunkLengths).toEqual([2, 2, 1]);
        });

        it("keeps counting across the 1 MB read boundary and returns the same rows as before", async () => {
            // 100-byte rows, a blank line after every 1,000 rows: 10,600 rows and 10 blank lines, so the last row
            // is on line 1 + 10,600 + 10 = 10,611, and the file is read in two 1 MB slices.
            const header = "A,B\n";
            const row = `1,${"x".repeat(97)}\n`;
            const rowCount = 10_600;
            const csv =
                header +
                Array.from(
                    { length: rowCount },
                    (_row, index) => (index > 0 && index % 1000 === 0 ? "\n" : "") + row
                ).join("");

            const { rows, lines } = await readAll(csv, 5000);

            expect(rows).toHaveLength(rowCount);
            expect(lines[0]).toBe(2);
            expect(lines[lines.length - 1]).toBe(rowCount + 10 + 1);
            expect(new Set(lines).size).toBe(rowCount);
            // Same row count the header/row-count check (skipEmptyLines: true) reports for this file.
            const blob = new NodeBlob([csv]) as unknown as Blob;
            expect((await getRowCountAndSelectDistinctFromCsv(blob, ["A"])).rows).toBe(rowCount);
        });
    });

    // WP2-14: an unquoted comma gives a row one value too many, and the values after it shift one column.
    describe("rows with the wrong number of values", () => {
        const columns = [
            { key: "A", type: "string" as const },
            { key: "B", type: "string" as const },
            { key: "C", type: "string" as const },
        ];

        async function readBatches(csv: string, chunkSize: number) {
            const blob = new NodeBlob([csv]) as unknown as Blob;
            const batches: Array<{ lines: number[]; malformedLines: number[] }> = [];
            await parseCsvBlobInChunks<Array<{ value: unknown }>>(
                columns,
                blob,
                chunkSize,
                async (_chunk, lines, malformedLines) => {
                    batches.push({ lines, malformedLines });
                    return true;
                }
            );
            return batches;
        }

        it("reports the line of a row with too few or too many values, not of a blank line", async () => {
            // line 2 ok, 3 short, 4 blank, 5 long (an unquoted comma in "Cote d'Ivoire, Rep."), 6 quoted comma ok
            const csv = 'A,B,C\n1,x,c\n2,y\n\n3,"Cote d\'Ivoire, Rep.",c,extra\n4,"y,z",c\n5,z,c\n';

            const batches = await readBatches(csv, 100);

            expect(batches).toEqual([{ lines: [2, 3, 5, 6, 7], malformedLines: [3, 5] }]);
        });

        it("gives each batch of rows the malformed lines that belong to it, with blank lines above the header", async () => {
            // Two blank lines, header on line 3; data on lines 4-9; lines 5 and 8 are short.
            const csv = "\n\nA,B,C\n1,a,c\n2,b\n3,c,c\n4,d,c\n5,e\n6,f,c\n";

            const batches = await readBatches(csv, 2);

            expect(batches).toEqual([
                { lines: [4, 5], malformedLines: [5] },
                { lines: [6, 7], malformedLines: [] },
                { lines: [8, 9], malformedLines: [8] },
            ]);
        });

        it("reports nothing for a well-formed file", async () => {
            const batches = await readBatches("A,B,C\n1,a,c\n,,\n3,c,c\n", 100);

            expect(batches).toEqual([{ lines: [2, 3, 4], malformedLines: [] }]);
        });
    });
});

// WP2-15: the server used to store U+FFFD for a byte that is not valid UTF-8, and the browser scan read it as Latin-1.
describe("CSV files that are not valid UTF-8", () => {
    // A 1.5 MB file whose only bad byte (0xB5, "µ" in Windows-1252) is in the second 1 MB slice.
    const row = `1,${"x".repeat(97)}\n`;
    const goodRows = row.repeat(15_000);
    const csv = new NodeBlob(["A,B\n", goodRows, "30", Buffer.from([0xb5]), `g,y\n`]) as unknown as Blob;

    it("is refused before any row is handed on, naming the file", async () => {
        const file = Object.assign(csv, { name: "COL_2024.csv" });
        const onChunk = vi.fn(async () => true);

        await expect(parseCsvBlobInChunks([{ key: "A", type: "string" }], file, 5000, onChunk)).rejects.toThrow(
            /^The file COL_2024\.csv could not be read \(it is not valid UTF-8 text/
        );
        expect(onChunk).not.toHaveBeenCalled();
    });

    it("is refused by the upload-time scan too", async () => {
        await expect(getRowCountAndSelectDistinctFromCsv(csv, ["A"])).rejects.toThrow(/not valid UTF-8/);
    });

    it("is not confused by a character split across the 1 MB slices, or by a byte order mark", async () => {
        // The 9 bytes before the padding (BOM, "A,B\n", "1,") plus the padding fill the first 1 MiB slice up to one byte
        // short, so the first byte of "é" (two bytes) ends that slice and its second byte starts the next.
        const padding = "x".repeat(1024 * 1024 - 10);
        const valid = new NodeBlob(["﻿A,B\n", "1,", padding, "é\n"]) as unknown as Blob;

        const result = await getRowCountAndSelectDistinctFromCsv(valid, ["A"]);

        expect(result.rows).toBe(1);
        expect([...(result.distinct.get("A") ?? [])]).toEqual(["1"]);
    });
});

// WP2-14 on text files the spreadsheet reader reads whole (.txt, .tsv: 328 of the 405 AMR uploads of 2024 and 2025).
describe("findFieldCountMismatches", () => {
    it("counts rows of a tab-delimited text with the wrong number of values, naming the first rows", () => {
        // file lines: 1 header, 2 ok, 3 short, 4 ok, 5 blank, 6 long
        const text = "A\tB\tC\n1\ta\tc\n2\tb\n3\tc\tc\n\n4\td\tc\textra\n";

        expect(findFieldCountMismatches(text)).toEqual({ total: 2, firstRows: [3, 6] });
    });

    it("counts blank lines above the header as file lines", () => {
        expect(findFieldCountMismatches(["", "", "A,B", "1,a", "2", ""].join("\n"))).toEqual({
            total: 1,
            firstRows: [5],
        });
    });

    it("accepts a trailing delimiter on every row (only blank extra values)", () => {
        const lines = (...rows: string[]) => [...rows, ""].join("\n");
        expect(findFieldCountMismatches(lines("A,B,C", "KOR,2024,DS1,", "KOR,2025,DS1,"))).toEqual({
            total: 0,
            firstRows: [],
        });
        expect(findFieldCountMismatches(lines("A,B,C", "KOR,2024,DS1,x"))).toEqual({ total: 1, firstRows: [2] });
    });

    it("finds nothing in a well-formed text, in any of the line endings", () => {
        for (const eol of ["\n", "\r\n"]) {
            const text = ["A,B,C", '1,"x,y",c', ",,", "3,z,c"].join(eol) + eol;
            expect(findFieldCountMismatches(text)).toEqual({ total: 0, firstRows: [] });
        }
    });

    // Sierra Leone's 2024 RIS file ends every line with CR CR LF; the last "line" is a lone CR. It is no row.
    it("does not take the lone carriage return of a CR CR LF line ending, or a line of spaces, for a row", () => {
        const text = "A\tB\tC\r\r\n1\ta\tc\r\r\n2\tb\tc\r\r\n   \r\n";

        expect(findFieldCountMismatches(text)).toEqual({ total: 0, firstRows: [] });
    });

    // Tanzania's 2022 RIS file (PROD) ends every line with CR LF except one with a bare LF. The spreadsheet reader
    // splits on both; a guessed CR LF ending joined that line with the next and refused the file (and its delete).
    it("splits lines as the spreadsheet reader does when CR LF and LF endings are mixed", () => {
        const text = "A\tB\tC\r\n1\ta\tc\r\n2\tb\tc\n3\tc\tc\r\n4\td\tx,y\r\n";

        expect(findFieldCountMismatches(text)).toEqual({ total: 0, firstRows: [] });
        expect(findFieldCountMismatches("A,B\r\n1,a\n2,b,c\r\n")).toEqual({ total: 1, firstRows: [3] });
    });
});

describe("blank-like lines in CSV files", () => {
    const columns = [{ key: "A", type: "string" as const }];

    it("are not reported as rows with the wrong number of values by the chunked read or the upload-time scan", async () => {
        const csv = "A,B,C\r\r\n1,a,c\r\r\n2,b,c\r\r\n";
        const blob = new NodeBlob([csv]) as unknown as Blob;
        const reported: number[][] = [];

        await parseCsvBlobInChunks(columns, blob, 100, async (_chunk, _lines, malformedLines) => {
            reported.push(malformedLines);
            return true;
        });
        const scan = await getRowCountAndSelectDistinctFromCsv(blob, ["A"]);

        expect(reported.flat()).toEqual([]);
        expect(scan.rows).toBeGreaterThanOrEqual(2);
    });
});

describe("getRowCountAndSelectDistinctFromCsv (upload-time check)", () => {
    const toBlob = (csv: string) => new NodeBlob([csv]) as unknown as Blob;

    it("refuses a CSV with rows of the wrong width, counting them and naming the first rows", async () => {
        // File lines: 3 is short, 4 is blank, 6 is long.
        const csv = "A,B,C\n1,a,c\n2,b\n\n3,c,c\n4,d,c,extra\n";

        await expect(getRowCountAndSelectDistinctFromCsv(toBlob(csv), ["A"])).rejects.toThrow(
            /^2 rows have a different number of values than the header row \(the first ones are on lines 3, 6 of the file\)/
        );
    });

    it("still reads a well-formed CSV", async () => {
        const result = await getRowCountAndSelectDistinctFromCsv(toBlob("A,B,C\n1,a,c\n\n2,b,c\n"), ["A"]);

        expect(result.rows).toBe(2);
        expect([...(result.distinct.get("A") ?? [])]).toEqual(["1", "2"]);
    });
});

function row(value: unknown): Row<string> {
    return { SAMPLE_DATE: value } as unknown as Row<string>;
}

// Node has no Web Worker, so PapaParse ignores `worker: true` here; in the browser the same call posts its options to a
// worker. These tests copy PapaParse 5.5.3's hand-off (papaparse.js 204-224, 1848-1856): step, chunk, complete and error
// stay on the page, every other option is cloned into the worker (a function cannot be), and pause/resume throw.
describe("CSV reads as the browser runs them", () => {
    const pageCallbacks = ["step", "chunk", "complete", "error"] as const;

    type LocalConfig = Papa.ParseLocalConfig<unknown, Papa.LocalFile>;

    function emulatePapaWorker() {
        const parse = Papa.parse.bind(Papa) as (input: unknown, config: LocalConfig) => unknown;
        return vi.spyOn(Papa, "parse").mockImplementation(((input: unknown, config: LocalConfig) => {
            if (!config?.worker) return parse(input, config);
            const posted = _.omit(config, ["worker", ...pageCallbacks]);
            structuredClone(posted); // the browser's postMessage: throws DataCloneError on a function
            const notImplemented = () => {
                throw new Error("Not implemented.");
            };
            const userChunk = config.chunk;
            return parse(input, {
                ...config,
                chunk:
                    userChunk &&
                    ((results, parser) => {
                        // The worker's handle: abort works, pause and resume do not.
                        parser.pause = notImplemented;
                        parser.resume = notImplemented;
                        userChunk(results, parser);
                    }),
            });
        }) as typeof Papa.parse);
    }

    afterEach(() => vi.restoreAllMocks());

    // Blank lines above the header and more rows than one batch: the 19 Nov DEV run failed on both.
    const csv =
        "\n\nA,B\n" +
        _.range(1, 8)
            .map(n => `${n},x`)
            .join("\n") +
        "\n";
    const toBlob = (text: string) => new NodeBlob([text]) as unknown as Blob;

    it("scans a file at upload time", async () => {
        emulatePapaWorker();

        const result = await getRowCountAndSelectDistinctFromCsv(toBlob(csv), ["A"]);

        expect(result.rows).toBe(7);
    });

    it("reads a file in batches of rows, with their real file lines", async () => {
        emulatePapaWorker();
        const lines: number[] = [];

        await parseCsvBlobInChunks([{ key: "A", type: "string" }], toBlob(csv), 2, async (_rows, chunkLines) => {
            lines.push(...chunkLines);
            return true;
        });

        expect(lines).toEqual(_.range(4, 11));
    });
});

describe("getDateValue", () => {
    it("converts an Excel date serial (from a .xlsx date cell) to ISO YYYY-MM-DD", () => {
        // 45574 is 2024-10-09 in Excel's 1900 date system.
        expect(getDateValue(row(45574), "SAMPLE_DATE")).toBe("2024-10-09");
    });

    it("drops the time part of a fractional serial", () => {
        expect(getDateValue(row(45574.5), "SAMPLE_DATE")).toBe("2024-10-09");
    });

    it("passes literal CSV date strings through unchanged (so format validation can judge them)", () => {
        expect(getDateValue(row("2024-10-09"), "SAMPLE_DATE")).toBe("2024-10-09");
        expect(getDateValue(row("8/5/2024"), "SAMPLE_DATE")).toBe("8/5/2024");
    });

    it("returns an empty string when the value is missing", () => {
        expect(getDateValue({} as Row<string>, "SAMPLE_DATE")).toBe("");
    });
});

describe("toNumberOrUndefined", () => {
    it("parses numeric cells, including zero and negative values", () => {
        expect(toNumberOrUndefined("12")).toBe(12);
        expect(toNumberOrUndefined(" 12.5 ")).toBe(12.5);
        expect(toNumberOrUndefined(0)).toBe(0);
        expect(toNumberOrUndefined("-3")).toBe(-3);
    });

    // A blank mandatory cell must stay blank so validation can block the file, rather than becoming
    // a fabricated 0 that would silently import as real data.
    it("returns undefined for blank, missing and non-numeric cells", () => {
        expect(toNumberOrUndefined("")).toBeUndefined();
        expect(toNumberOrUndefined("   ")).toBeUndefined();
        expect(toNumberOrUndefined(undefined)).toBeUndefined();
        expect(toNumberOrUndefined(null)).toBeUndefined();
        expect(toNumberOrUndefined("N/A")).toBeUndefined();
        expect(toNumberOrUndefined("1,234")).toBeUndefined();
    });
});
