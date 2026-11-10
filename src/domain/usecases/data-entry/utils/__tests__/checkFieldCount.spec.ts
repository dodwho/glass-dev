import { checkFieldCount } from "../checkFieldCount";

describe("checkFieldCount", () => {
    it("gives no error when every row has the header's number of values", () => {
        expect(checkFieldCount([])).toEqual([]);
        expect(checkFieldCount()).toEqual([]);
    });

    it("gives one blocking error with every malformed line and their count", () => {
        const [error, ...others] = checkFieldCount([3, 9, 12]);

        expect(others).toEqual([]);
        expect(error).toEqual({
            error: expect.stringContaining("different number of values"),
            count: 3,
            lines: [3, 9, 12],
        });
        expect(error?.error).toContain("comma inside a value that is not in quotes");
    });
});
