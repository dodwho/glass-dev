import { TextDecoder } from "node:util";
import { vi } from "vitest";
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

describe("AMCProductDataDefaultRepository.getTrackedEntityProductIdsByOUAndPeriod", () => {
    it("reads every page of the register in a total order (creation time, then uid)", async () => {
        const get = vi.fn((params: { page: number; pageSize: number; order?: unknown }) => ({
            getData: async () => ({ page: params.page, pageSize: params.pageSize, total: 300, instances: [] }),
        }));
        const api = { tracker: { trackedEntities: { get } } } as unknown as D2Api;

        await new AMCProductDataDefaultRepository(api)
            .getTrackedEntityProductIdsByOUAndPeriod("UGA", "2024")
            .toPromise();

        expect(get.mock.calls.map(([params]) => params.page)).toEqual([1, 2]);
        for (const [params] of get.mock.calls) {
            expect(params.order).toEqual([
                { type: "field", field: "createdAt", direction: "asc" },
                { type: "field", field: "trackedEntity", direction: "asc" },
            ]);
        }
    });
});
