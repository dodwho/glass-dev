import { describe, expect, it } from "vitest";
import { toDhis2Number } from "../toDhis2Number";

// DHIS2 accepts an optional minus sign, digits, and optionally a point with more digits. Nothing else (no exponent).
const DHIS2_NUMBER = /^-?\d+(\.\d+)?$/;

describe("toDhis2Number", () => {
    it.each([
        [0.0000004, "0.0000004"],
        [0.0000000001, "0.0000000001"],
        [-0.0000004, "-0.0000004"],
        [0, "0"],
        [-0, "0"],
        [0.123456789, "0.123456789"],
        [123456.789, "123456.789"],
        [1e21, "1000000000000000000000"],
        [1.5e22, "15000000000000000000000"],
        [-2.5e-9, "-0.0000000025"],
        [1.2345678901234567e-8, "0.000000012345678901234567"],
    ])("writes %s as plain decimal %s", (input, expected) => {
        expect(toDhis2Number(input)).toBe(expected);
    });

    it("writes the exact value DHIS2 refused for GBR 2020 without rounding it", () => {
        const refused = 4.0000000000000003e-7;
        expect(String(refused)).toBe("4.0000000000000003e-7");
        expect(toDhis2Number(refused)).toBe("0.00000040000000000000003");
    });

    it("never returns an exponent and never changes the number", () => {
        const samples = [
            4.0000000000000003e-7,
            5e-324,
            1.7976931348623157e308,
            3.3e-7,
            9.99e-7,
            1e-6,
            1.1e-6,
            2 / 3e9,
            7e-15,
            0.1 + 0.2,
            -1e-10,
            123456789.12345679,
            1e20,
            1e21,
            6.02e23,
            -3.4e-12,
        ];
        samples.forEach(sample => {
            const text = toDhis2Number(sample);
            expect(text).toMatch(DHIS2_NUMBER);
            expect(Number(text)).toBe(sample);
        });
    });

    it("leaves ordinary numbers exactly as String() writes them", () => {
        [1, 12.5, 0.000001, 0.5, 1234567.891, -42].forEach(n => expect(toDhis2Number(n)).toBe(String(n)));
    });

    it("matches the totals the AMC calculation adds up: a sum of tiny values stays valid and equal", () => {
        const total = [4.0000000000000003e-7, 1.2e-7, 3e-9].reduce((a, b) => a + b, 0);
        const text = toDhis2Number(total);
        expect(text).toMatch(DHIS2_NUMBER);
        expect(Number(text)).toBe(total);
    });
});
