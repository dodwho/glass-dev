import { CustomDataColumns } from "../../../../entities/data-entry/amr-individual-fungal-external/RISIndividualFungalData";
import { createDuplicateResultChecker } from "../checkDuplicateResults";

type Overrides = Partial<Record<string, string | undefined>>;

function result(overrides: Overrides = {}): CustomDataColumns {
    const values: Record<string, string | undefined> = {
        PATIENT_ID: "p1",
        AGE: "40",
        GENDER: "F",
        SPECIMEN: "BLOOD",
        PATHOGEN: "ESCCOL",
        ANTIBIOTIC: "AMP",
        ISOLATEID: "I1",
        SAMPLE_DATE: "2024-03-01",
        RESISTANCE: "R",
        ...overrides,
    };
    return Object.entries(values).map(([key, value]) => ({ key, type: "string", value }));
}

describe("createDuplicateResultChecker (WP2-31)", () => {
    it("gives no error when every result appears once", () => {
        const check = createDuplicateResultChecker();

        const rows = [
            result(),
            result({ ANTIBIOTIC: "CIP" }),
            result({ ISOLATEID: "I2" }),
            result({ PATIENT_ID: "p2" }),
        ];

        expect(check(rows, [2, 3, 4, 5])).toEqual([]);
    });

    it("blocks a repeated result and lists the repeating rows, not the first one", () => {
        const check = createDuplicateResultChecker();

        const errors = check([result(), result({ ISOLATEID: "I2" }), result(), result()], [2, 3, 5, 9]);

        expect(errors).toEqual([expect.objectContaining({ count: 2, lines: [5, 9] })]);
        expect(errors[0]?.error).toContain("repeat an earlier row");
    });

    // Countries number ISOLATEID again for each patient: the same isolate and antibiotic for two patients is no repeat.
    it("does not treat the same ISOLATEID and ANTIBIOTIC of different patients, dates or specimens as a repeat", () => {
        const check = createDuplicateResultChecker();

        const rows = [
            result(),
            result({ PATIENT_ID: "p2" }),
            result({ SAMPLE_DATE: "2024-04-01" }),
            result({ SPECIMEN: "URINE" }),
            result({ PATHOGEN: "KLEPNE" }),
            result({ AGE: "41" }),
            result({ GENDER: "M" }),
        ];

        expect(check(rows, [2, 3, 4, 5, 6, 7, 8])).toEqual([]);
    });

    it("counts a repeat even when the result column differs", () => {
        const check = createDuplicateResultChecker();

        const errors = check([result({ RESISTANCE: "R" }), result({ RESISTANCE: "S" })], [2, 3]);

        expect(errors).toEqual([expect.objectContaining({ count: 1, lines: [3] })]);
    });

    // The server validates 5,000 rows at a time: the file is one unit.
    it("finds a repeat in a later chunk of the same file", () => {
        const check = createDuplicateResultChecker();

        expect(check([result(), result({ ISOLATEID: "I2" })], [2, 3])).toEqual([]);
        expect(check([result({ ISOLATEID: "I3" }), result({ ISOLATEID: "I2" })], [4, 5])).toEqual([
            expect.objectContaining({ count: 1, lines: [5] }),
        ]);
    });

    it("keeps a separate memory for each file", () => {
        const first = createDuplicateResultChecker();
        const second = createDuplicateResultChecker();

        first([result()], [2]);

        expect(second([result()], [2])).toEqual([]);
    });

    // Fungal files can have no ISOLATEID on a row, and a row missing any value cannot be matched.
    it("leaves out rows with a blank or missing key value, and ignores spaces around values", () => {
        const check = createDuplicateResultChecker();

        const errors = check(
            [
                result({ ISOLATEID: "" }),
                result({ ISOLATEID: "" }),
                result({ ISOLATEID: undefined }),
                result({ AGE: "" }),
                result({ AGE: "" }),
                result({ ISOLATEID: " I2 " }),
                result({ ISOLATEID: "I2", ANTIBIOTIC: "AMP " }),
            ],
            [2, 3, 4, 5, 6, 7, 8]
        );

        expect(errors).toEqual([expect.objectContaining({ count: 1, lines: [8] })]);
    });
});
