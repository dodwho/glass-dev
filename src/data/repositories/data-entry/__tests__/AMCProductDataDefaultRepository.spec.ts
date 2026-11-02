import { TextDecoder } from "node:util";
import * as XLSX from "xlsx";
import { D2Api } from "@eyeseetea/d2-api/2.41";
import { AMCProductDataDefaultRepository } from "../AMCProductDataDefaultRepository";

// The jsdom environment has no TextDecoder; browsers and Node do.
Object.assign(global, { TextDecoder });

/** An xlsx with the two tabs of the AMC product template; [] is an empty row. Row 1 holds the column keys. */
function productFile(teiTab: string[][], consumptionTab: string[][]): ArrayBuffer {
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(teiTab), "TEI Instances");
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(consumptionTab), "Raw Product Consumption");
    // A Node Buffer: see SpreadsheetXlsxDefaultRepository.spec for why not a bare ArrayBuffer under jsdom.
    return XLSX.write(workbook, { type: "buffer", bookType: "xlsx" }) as ArrayBuffer;
}

describe("AMCProductDataDefaultRepository.checkTeiIdIntegrityFromArrayBuffer", () => {
    it("reports each problem row by its line in its tab, also after an empty row", async () => {
        const file = productFile(
            [["key1", "key2"], ["TEIid", "Country"], ["t1", "ARM"], [], ["", "ARM"]],
            [
                ["key1", "key2"],
                ["TEIId", "Quantity"],
                ["t1", "10"],
                ["zz", "5"],
            ]
        );

        const errors = await new AMCProductDataDefaultRepository({} as D2Api)
            .checkTeiIdIntegrityFromArrayBuffer(file)
            .toPromise();

        expect(errors.map(error => [error.error.split(" — ")[0], error.lines])).toEqual([
            ["TEI Instances tab", [5]],
            ["Raw Product Consumption tab", [4]],
        ]);
    });
});
