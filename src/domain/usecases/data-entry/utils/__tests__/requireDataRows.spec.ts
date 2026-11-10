import { noDataRowsError, noDataRowsMessage, requireDataRows } from "../requireDataRows";

describe("requireDataRows", () => {
    it("lets a valid file with data through unchanged", async () => {
        const validation = { isValid: true, rows: 3, specimens: ["BLOOD"] };

        expect(await requireDataRows(validation).toPromise()).toBe(validation);
    });

    it("refuses a valid file with no data rows, with a message for the person uploading", async () => {
        await expect(requireDataRows({ isValid: true, rows: 0 }).toPromise()).rejects.toBe(noDataRowsMessage());
        expect(noDataRowsMessage()).toContain("no data rows");
    });

    // EGASP and AMC count rows as "rows in the sheet minus the header rows": a template with only its headers is 0.
    it("refuses a negative row count too", async () => {
        await expect(requireDataRows({ isValid: true, rows: -1 }).toPromise()).rejects.toBe(noDataRowsMessage());
    });

    it("leaves a file with the wrong columns to the existing 'Incorrect File Format' message", async () => {
        const validation = { isValid: false, rows: 0 };

        expect(await requireDataRows(validation).toPromise()).toBe(validation);
    });

    it("gives the same refusal as a blocking error", () => {
        expect(noDataRowsError()).toEqual({ error: noDataRowsMessage(), count: 1 });
    });
});
