import { getDuplicateUploadRule } from "../ModuleProperties";

describe("getDuplicateUploadRule", () => {
    it("allows one upload per country and year in AMC, for product and substance files alike", () => {
        expect(getDuplicateUploadRule("AMC", false)).toBe("one-per-period");
        expect(getDuplicateUploadRule("AMC", true)).toBe("one-per-period");
    });

    it("blocks only the same primary file in AMR Individual and AMR Fungal", () => {
        expect(getDuplicateUploadRule("AMR - Individual", false)).toBe("same-file");
        expect(getDuplicateUploadRule("AMR - Fungal", false)).toBe("same-file");
    });

    // The secondary file of AMR Individual is the SAMPLE file it shares with AMR aggregate: it is never checked.
    it("does not check the secondary file of AMR Individual", () => {
        expect(getDuplicateUploadRule("AMR - Individual", true)).toBeUndefined();
    });

    it("does not check the other modules", () => {
        expect(getDuplicateUploadRule("AMR", false)).toBeUndefined();
        expect(getDuplicateUploadRule("AMR", true)).toBeUndefined();
        expect(getDuplicateUploadRule("EGASP", false)).toBeUndefined();
    });
});
