import { mask, summarise } from "../egaspReplaySummary";

const errors = [
    { error: "Row 117: date_r 2024-04-26 is after 2024-04-29", count: 0, lines: [117, 240] },
    { error: "Option code 9001 not allowed", count: 3 },
];

describe("EGASP replay summary", () => {
    it("masks runs of 3 or more digits and keeps shorter ones", () => {
        expect(mask("lab 12 id 3456 on 2024-04-26")).toBe("lab 12 id # on #-04-26");
    });

    it("without lines: masks the text, counts the lines, and leaves the line numbers out", () => {
        expect(summarise(errors, false)).toEqual([
            { error: "Row #: date_r #-04-26 is after #-04-29", count: 2 },
            { error: "Option code # not allowed", count: 3 },
        ]);
    });

    it("with lines: keeps the text whole and lists the file lines", () => {
        expect(summarise(errors, true)).toEqual([
            { error: errors[0]?.error, count: 2, lines: [117, 240] },
            { error: "Option code 9001 not allowed", count: 3, lines: undefined },
        ]);
    });

    it("uses the error's count when its line list is empty", () => {
        expect(summarise([{ error: "x", count: 5, lines: [] }], false)).toEqual([{ error: "x", count: 5 }]);
    });
});
