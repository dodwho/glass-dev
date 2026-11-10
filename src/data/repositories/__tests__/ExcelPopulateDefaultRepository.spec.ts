import XlsxPopulate from "@eyeseetea/xlsx-populate";
import { ExcelPopulateDefaultRepository, normalizeCellText, toCellNumber } from "../ExcelPopulateDefaultRepository";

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

describe("toCellNumber", () => {
    it("turns plain decimal numbers into numbers", () => {
        expect(toCellNumber("12")).toBe(12);
        expect(toCellNumber("-3.5")).toBe(-3.5);
        expect(toCellNumber("0")).toBe(0);
        expect(toCellNumber("0.25")).toBe(0.25);
        expect(toCellNumber("123456789012345")).toBe(123456789012345);
        expect(toCellNumber(7)).toBe(7);
    });

    it("keeps as text whatever a number would change", () => {
        for (const text of [
            "00123",
            "007",
            "1e5",
            "0x1A",
            "Infinity",
            " ",
            "",
            "1,5",
            " 12",
            "12 ",
            "+5",
            "5.",
            ".5",
        ]) {
            expect(toCellNumber(text)).toBeUndefined();
        }
        // 16 digits and more do not survive as a number.
        expect(toCellNumber("1234567890123456")).toBeUndefined();
        expect(toCellNumber("123456789012345678")).toBeUndefined();
        expect(toCellNumber("0.1234567890123456")).toBeUndefined();
    });
});

describe("ExcelPopulateDefaultRepository.writeCell", () => {
    async function writeAndReload(values: Array<string | number | boolean>, definedNames: Record<string, string> = {}) {
        const workbook = await XlsxPopulate.fromBlankAsync();
        const sheet = workbook.sheet(0);
        sheet.cell("A1").value("lookup source");
        Object.entries(definedNames).forEach(([name, refersTo]) => workbook.definedName(name, refersTo));
        const repository = new ExcelPopulateDefaultRepository();
        const id = await repository
            .loadTemplateFromArrayBuffer((await workbook.outputAsync()) as unknown as ArrayBuffer, "program")
            .toPromise();

        for (const [index, value] of values.entries()) {
            await repository.writeCell(id, { type: "cell", sheet: sheet.name(), ref: `B${index + 1}` }, value);
        }

        const reloaded = await XlsxPopulate.fromDataAsync(await repository.toBuffer(id));
        return values.map((_value, index) => {
            const cell = reloaded.sheet(0).cell(`B${index + 1}`);
            return { value: cell.value(), formula: cell.formula() };
        });
    }

    // WP2-18: "=" text used to be saved as a live formula, so a country's text was evaluated by Excel.
    it("never saves text that starts with = as a formula", async () => {
        const [formula, hyperlink] = await writeAndReload(["=1+1", '=HYPERLINK("http://example.org","x")']);

        expect(formula).toEqual({ value: "=1+1", formula: undefined });
        expect(hyperlink?.formula).toBeUndefined();
        expect(hyperlink?.value).toBe('=HYPERLINK("http://example.org","x")');
    });

    it("keeps leading zeros and long ids as the text they are", async () => {
        const [zeros, longId, plain, decimal] = await writeAndReload(["00123", "123456789012345678", "42", "12.5"]);

        expect(zeros?.value).toBe("00123");
        expect(longId?.value).toBe("123456789012345678");
        expect(plain?.value).toBe(42);
        expect(decimal?.value).toBe(12.5);
    });

    it("keeps writing the template's own lookups of ids as formulas", async () => {
        const [lookup] = await writeAndReload(["_abcDEF12345"], { _abcDEF12345: "Sheet1!$A$1" });

        expect(lookup?.formula).toBe("=_abcDEF12345");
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
