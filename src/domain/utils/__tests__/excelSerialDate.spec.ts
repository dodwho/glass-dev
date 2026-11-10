import XlsxPopulate from "@eyeseetea/xlsx-populate";
import * as XLSX from "xlsx";
import { excelSerialToDate, excelSerialToIsoDate } from "../excelSerialDate";

// These two functions replace library calls so the libraries can load on demand (SERIAL_DATE_NOTE): they must give
// exactly what the libraries give.
describe("excelSerialDate", () => {
    const serials = [
        ...Array.from({ length: 100_001 }, (_, serial) => serial),
        ...Array.from({ length: 3_000 }, (_, i) => 100_000 + i * 997),
        2958465,
        2958466,
        -1,
        -0.5,
        59.9,
        60.5,
        45000.75,
        NaN,
        Infinity,
    ];

    it("gives the ISO day SheetJS gives, for every serial up to 100,000 and a sample to 9999-12-31 and beyond", () => {
        const different = serials.filter(serial => excelSerialToIsoDate(serial) !== XLSX.SSF.format("yyyy-mm-dd", serial));
        expect(different).toEqual([]);
    });

    it("gives the Date xlsx-populate gives, with fractions of a day", () => {
        const withFractions = serials.filter(serial => Number.isFinite(serial) && serial >= 0 && serial < 100_000);
        const different = withFractions.flatMap(serial =>
            [serial, serial + 0.25, serial + 0.999].filter(
                value => excelSerialToDate(value).getTime() !== XlsxPopulate.numberToDate(value).getTime()
            )
        );
        expect(different).toEqual([]);
    });

    it("keeps the known dates", () => {
        expect(excelSerialToIsoDate(45000)).toBe("2023-03-15");
        expect(excelSerialToIsoDate(60)).toBe("1900-02-29");
        expect(excelSerialToIsoDate(61)).toBe("1900-03-01");
        expect(excelSerialToIsoDate(2958466)).toBe("");
    });
});
