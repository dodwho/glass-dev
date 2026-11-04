import XlsxPopulate from "@eyeseetea/xlsx-populate";
import { ExcelPopulateDefaultRepository, normalizeCellText } from "../ExcelPopulateDefaultRepository";

describe("normalizeCellText", () => {
    it("decodes Excel's _xHHHH_ escapes and turns a line break into one space", () => {
        expect(normalizeCellText("Amoxicillin 500 mg_x000D_(capsule)")).toBe("Amoxicillin 500 mg (capsule)");
        expect(normalizeCellText("caf_x00E9_")).toBe("café");
    });

    it("keeps an escaped escape (_x005F_) as the literal text", () => {
        expect(normalizeCellText("A_x005F_x000D_B")).toBe("A_x000D_B");
    });

    it("turns every kind of line break, with the spaces around it, into one space", () => {
        expect(normalizeCellText("a\nb")).toBe("a b");
        expect(normalizeCellText("a \r\n\n  b")).toBe("a b");
        expect(normalizeCellText("a_x000D_\n\nb")).toBe("a b");
        expect(normalizeCellText("a\tb  c")).toBe("a\tb  c");
    });

    it("drops a line break at the start or end of the text", () => {
        expect(normalizeCellText("\r\nabc_x000D_")).toBe("abc");
        expect(normalizeCellText(" abc ")).toBe(" abc ");
    });

    it("leaves text without escapes or line breaks unchanged", () => {
        expect(normalizeCellText("Amoxicillin_500mg x000D")).toBe("Amoxicillin_500mg x000D");
    });
});

describe("ExcelPopulateDefaultRepository.readCell", () => {
    it("reads a cell holding Excel's carriage-return escape as one line with a space", async () => {
        const workbook = await XlsxPopulate.fromBlankAsync();
        const sheet = workbook.sheet(0);
        // xlsx-populate writes the text into the file unchanged, so the cell XML holds `_x000D_`
        // exactly as Excel writes a carriage return.
        sheet.cell("A1").value("Amoxicillin 500 mg_x000D_(capsule)");
        sheet.cell("A2").value("A_x005F_x000D_B");
        sheet.cell("A3").value("line one\nline two");
        sheet.cell("A4").value(250);
        const buffer = (await workbook.outputAsync()) as unknown as ArrayBuffer;

        const repository = new ExcelPopulateDefaultRepository();
        const id = await repository.loadTemplateFromArrayBuffer(buffer, "program").toPromise();
        const read = (ref: string) => repository.readCell(id, { type: "cell", sheet: sheet.name(), ref });

        expect(await read("A1")).toBe("Amoxicillin 500 mg (capsule)");
        expect(await read("A2")).toBe("A_x000D_B");
        expect(await read("A3")).toBe("line one line two");
        expect(await read("A4")).toBe(250);
    });
});
