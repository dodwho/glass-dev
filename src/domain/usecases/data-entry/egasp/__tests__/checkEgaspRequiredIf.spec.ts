import { describe, expect, it } from "vitest";
import { EGASP_PROGRAM_ID } from "../../../../entities/GlassMetadataReferences";
import { TrackerEvent } from "../../../../entities/TrackedEntityInstance";
import { EGASP_REQUIRED_IF_RULES, checkEgaspRequiredIf } from "../checkEgaspRequiredIf";

const ID = {
    azm: "aO6iH8wdwjT",
    azm_1: "mcMe7fSUGjU",
    gen: "iuUJQlv8w4t",
    gen_1: "GMGyUJWBBFo",
    cfm: "ySkRx6VjqA8",
    retest: "C0wUmCTMQc5",
    date_conf: "OIw1fWN68bA",
    trmt1: "aGovfh7lPlY",
    trmt1_oth: "mSYTgZIRgwX",
    gram: "CMcPtrOa5zA",
    date_gram: "qsyOgPxtC1E",
};

function event(line: number, values: Record<string, string>): TrackerEvent {
    return {
        event: String(line),
        program: EGASP_PROGRAM_ID,
        programStage: "",
        orgUnit: "clinic-kla",
        occurredAt: "2025-03-14",
        status: "COMPLETED",
        dataValues: Object.entries(values).map(([dataElement, value]) => ({ dataElement, value })),
    };
}

const errorsOf = (events: TrackerEvent[]) => checkEgaspRequiredIf(events).map(e => [e.error, e.lines]);

describe("checkEgaspRequiredIf", () => {
    it("has the 16 active rules", () => {
        expect(EGASP_REQUIRED_IF_RULES).toHaveLength(16);
    });

    it("reports nothing when no condition holds", () => {
        expect(checkEgaspRequiredIf([event(2, { [ID.azm]: "1", [ID.retest]: "2" })])).toEqual([]);
    });

    it("requires azm_1 when AZM >= 2 and retest = 1, and names the file line", () => {
        const missing = event(5, { [ID.azm]: "2", [ID.retest]: "1", [ID.date_conf]: "2025-03-01" });
        const filled = event(6, { [ID.azm]: "2", [ID.retest]: "1", [ID.date_conf]: "2025-03-01", [ID.azm_1]: "1" });
        expect(errorsOf([missing, filled])).toEqual([
            ["azm_1 is required because AZM MIC is 2 or more and the test was repeated (retest = 1)", [5]],
        ]);
    });

    it("does not require azm_1 at AZM 1 (edge below) but does at 2 (edge)", () => {
        expect(checkEgaspRequiredIf([event(2, { [ID.azm]: "1", [ID.retest]: "1", [ID.date_conf]: "d" })])).toEqual([]);
        expect(checkEgaspRequiredIf([event(2, { [ID.azm]: "2", [ID.retest]: "1", [ID.date_conf]: "d" })])).toHaveLength(
            1
        );
    });

    it("requires gen_1 from the GEN MIC, not the CFM MIC (rule GEN_1_1 slip)", () => {
        const base = { [ID.retest]: "1", [ID.date_conf]: "d" };
        expect(errorsOf([event(2, { ...base, [ID.cfm]: "64" })]).some(([e]) => String(e).startsWith("gen_1"))).toBe(
            false
        );
        expect(errorsOf([event(3, { ...base, [ID.gen]: "32" })]).map(([e]) => e)).toEqual([
            "gen_1 is required because GEN MIC is 32 or more and the test was repeated (retest = 1)",
        ]);
    });

    it("requires retest when any MIC is at its alert level, and date_conf once retest = 1", () => {
        expect(errorsOf([event(4, { [ID.cfm]: "0.25" })])).toEqual([
            ["retest is required because an MIC is at or above its alert level", [4]],
        ]);
        expect(errorsOf([event(5, { [ID.cfm]: "0.25", [ID.retest]: "1" })])).toEqual([
            ["date_conf is required because the test was repeated (retest = 1)", [5]],
        ]);
    });

    it("treats MIC 9999 (no result) as no value", () => {
        expect(checkEgaspRequiredIf([event(2, { [ID.cfm]: "9999", [ID.gen]: "9999" })])).toEqual([]);
    });

    it("groups the same message over several lines", () => {
        const e = (line: number) => event(line, { [ID.trmt1]: "8" });
        expect(checkEgaspRequiredIf([e(2), e(7), e(9)])).toEqual([
            { error: "trmt1_oth is required because first treatment is 8 (other)", count: 3, lines: [2, 7, 9] },
        ]);
    });

    it("counts whitespace-only as missing and any text as present", () => {
        expect(checkEgaspRequiredIf([event(2, { [ID.trmt1]: "8", [ID.trmt1_oth]: "  " })])).toHaveLength(1);
        expect(checkEgaspRequiredIf([event(3, { [ID.trmt1]: "8", [ID.trmt1_oth]: "x" })])).toEqual([]);
    });

    it("requires date_gram when Gram stain is 1 or 2 only", () => {
        expect(checkEgaspRequiredIf([event(2, { [ID.gram]: "1" })])).toHaveLength(1);
        expect(checkEgaspRequiredIf([event(3, { [ID.gram]: "2" })])).toHaveLength(1);
        expect(checkEgaspRequiredIf([event(4, { [ID.gram]: "3" })])).toEqual([]);
    });
});
