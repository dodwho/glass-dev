import { describe, expect, it } from "vitest";
import { EGASP_MIC_DATAELEMENTS, EGASP_PROGRAM_ID } from "../../../../entities/GlassMetadataReferences";
import { TrackerEvent } from "../../../../entities/TrackedEntityInstance";
import { EGASP_CHECKS, EGASP_FIELDS, EgaspField, runEgaspChecks } from "../egaspChecks";

const TODAY = "2026-11-05";
const EVENT_DATE = "2025-03-14T00:00";

type Values = Partial<Record<EgaspField, string>>;

function event(line: number, values: Values, occurredAt = EVENT_DATE): TrackerEvent {
    return {
        event: String(line),
        program: EGASP_PROGRAM_ID,
        programStage: "",
        orgUnit: "clinic-kla",
        occurredAt,
        status: "COMPLETED",
        dataValues: Object.entries(values).map(([code, value]) => ({
            dataElement: EGASP_FIELDS[code as EgaspField],
            value: value ?? "",
        })),
    };
}

const run = (values: Values, occurredAt?: string) => runEgaspChecks([event(2, values, occurredAt)], TODAY);
const blocking = (values: Values, occurredAt?: string) => run(values, occurredAt).blockingErrors.map(e => e.error);
const warnings = (values: Values, occurredAt?: string) => run(values, occurredAt).nonBlockingErrors.map(e => e.error);
const valueOf = (e: TrackerEvent, dataElement: string) =>
    e.dataValues.find(dv => dv.dataElement === dataElement)?.value;

describe("EGASP_CHECKS, the list", () => {
    it("stands for each of the 126 EGASP rules on PROD once", () => {
        const names = EGASP_CHECKS.flatMap(check => check.rules);
        expect(new Set(names).size).toBe(126);
        expect(names).toHaveLength(126);
    });

    it("lists the 12 switched-off rules and the 2 pre-form-only rules as entries that never run", () => {
        const switchedOff = EGASP_CHECKS.filter(check => !check.enabled).flatMap(check => check.rules);
        expect(switchedOff.sort()).toEqual(
            [
                "AMR_GLASS_EGASP_DET_STI DEACTIVATED_2",
                "AMR_GLASS_EGASP_DET_TOC 22 DEACTIVATED",
                "AMR_GLASS_EGASP_DET_TOC2 DEACTIVATED_2",
                "CRO_FINAL3_DEACTIVATED",
                "AMR_GLASS_EGASP_DET_ETHNIC22 - DEACTIVATED_1",
                "AZM_AL_FINAL4_2",
                "AZM_FINAL3_2",
                "CFM_AL_FINAL4_1",
                "CFM_FINAL3_1",
                "CRO_AL_FINAL4_2",
                "GEN_AL_FINAL4_1",
                "GEN_FINAL3_1",
                "AMR_GLASS_EGASP_DET_STIOTH_2",
                "AMR_GLASS_EGASP_DET_TOC_SPC_2",
            ].sort()
        );
        expect(EGASP_CHECKS.filter(check => !check.enabled).every(check => !("run" in check))).toBe(true);
    });

    it("gives every entry a description and a reason", () => {
        EGASP_CHECKS.forEach(check => {
            expect(check.description).not.toBe("");
            expect(check.reason).not.toBe("");
        });
    });
});

describe("clear: fields that do not apply are not uploaded, with a warning", () => {
    it.each<[string, Values, EgaspField[], string]>([
        [
            "SPECQUAL2_1",
            { specqual: "2" },
            ["cult", "date_cult"],
            "specqual (specimen quality before culture) is 2, 3 or 4",
        ],
        ["CULT2_2", { cult: "2" }, ["specqual2"], "cult (culture result) is 2"],
        [
            "SPECQUAL22_1",
            { specqual2: "3" },
            ["azm", "cfm", "cro", "gen", "cip", "date_ast"],
            "specqual2 (specimen quality before susceptibility testing) is 2, 3 or 4",
        ],
        ["RETEST2_1", { retest: "9" }, ["date_conf"], "retest is 2 or 9 (not retested)"],
        ["URET_GRAM2_2", { gram: "3" }, ["date_gram"], "gram (urethral Gram stain result) is 3"],
        ["DIAG2_2", { diag: "1" }, ["diag_oth"], "diag (diagnosis) is not 3 (other)"],
        [
            "STI2_2",
            { sti: "0" },
            ["chanc", "chla", "gwar", "hiv", "hsv", "lgv", "stioth", "syph", "trich"],
            "sti (other STIs) is 0 or 9",
        ],
        ["STIOTH2_2", { stioth: "9" }, ["stioth_spc"], "stioth (other laboratory-confirmed STI) is 0 or 9"],
        ["SYMPOTH2_2", { sympoth: "0" }, ["symp_spc"], "sympoth (other symptoms) is 0"],
        ["FUVIS2_2", { fuvis: "3" }, ["toc"], "fuvis (outcome of follow-up visit) is 3"],
        ["TRMT12_2", { trmt1: "1" }, ["trmt1_oth"], "trmt1 (first antibiotic) is not 8 (other)"],
        ["TRMT22_1", { trmt2: "1" }, ["trmt2_oth"], "trmt2 (second antibiotic) is not 8 (other)"],
    ])("%s", (_rule, condition, fields, because) => {
        const filled = Object.fromEntries(fields.map(field => [field, field.startsWith("date") ? "2025-03-20" : "1"]));
        const result = run({ ...condition, ...filled });

        const posted = result.events[0];
        expect(posted && fields.map(field => valueOf(posted, EGASP_FIELDS[field]))).toEqual(
            fields.map(() => undefined)
        );
        expect(result.nonBlockingErrors.map(e => e.error)).toEqual(
            expect.arrayContaining(fields.map(field => `${field} was not uploaded: it does not apply when ${because}`))
        );
    });

    it("leaves the fields when the condition does not hold, and says nothing about empty ones", () => {
        const result = run({ retest: "1", date_conf: "2025-03-20" });
        expect(result.events[0] && valueOf(result.events[0], EGASP_FIELDS.date_conf)).toBe("2025-03-20");
        expect(warnings({ retest: "2" }).some(w => w.startsWith("date_conf was not uploaded"))).toBe(false);
    });

    it("runs before the final MIC and alerts, so an emptied MIC gets none", () => {
        const posted = run({ specqual2: "2", azm: "4" }).events[0];
        expect(posted && valueOf(posted, EGASP_MIC_DATAELEMENTS.AZM.final)).toBeUndefined();
        expect(posted && valueOf(posted, EGASP_MIC_DATAELEMENTS.AZM.firstAlert)).toBeUndefined();
    });
});

describe("derived: final MIC and alerts", () => {
    it("computes them in GLASS", () => {
        const posted = run({ azm: "4" }).events[0];
        expect(posted && valueOf(posted, EGASP_MIC_DATAELEMENTS.AZM.final)).toBe("4");
        expect(posted && valueOf(posted, EGASP_MIC_DATAELEMENTS.AZM.firstAlert)).toBe("A");
    });
});

describe("required if (blocks)", () => {
    it("reports nothing when no condition holds", () => {
        expect(blocking({ azm: "1", retest: "2" })).toEqual([]);
    });

    it("requires azm_1 when AZM >= 2 and retest = 1, and names the file line", () => {
        const base: Values = { azm: "2", retest: "1", date_conf: "2025-03-20" };
        const result = runEgaspChecks([event(5, base), event(6, { ...base, azm_1: "1" })], TODAY);
        expect(result.blockingErrors).toEqual([
            {
                error: "azm_1 is required because the AZM MIC is 2 or more and the test was repeated (retest = 1)",
                count: 1,
                lines: [5],
            },
        ]);
    });

    it("does not require azm_1 at AZM 1 (edge below) but does at 2 (edge)", () => {
        expect(blocking({ azm: "1", retest: "1", date_conf: "2025-03-20" })).toEqual([]);
        expect(blocking({ azm: "2", retest: "1", date_conf: "2025-03-20" })).toHaveLength(1);
    });

    it("requires cro_1 when CRO >= 0.125 and retest = 1", () => {
        expect(blocking({ cro: "0.125", retest: "1", date_conf: "2025-03-20" })).toEqual([
            "cro_1 is required because the CRO MIC is 0.125 or more and the test was repeated (retest = 1)",
        ]);
    });

    it("requires gen_1 from the GEN MIC, not the CFM MIC (rule GEN_1_1 slip)", () => {
        const base: Values = { retest: "1", date_conf: "2025-03-20" };
        expect(blocking({ ...base, cfm: "64", cfm_1: "64" })).toEqual([]);
        expect(blocking({ ...base, gen: "32" })).toEqual([
            "gen_1 is required because the GEN MIC is 32 or more and the test was repeated (retest = 1)",
        ]);
    });

    it("requires cfm_1 when CFM >= 0.25 and retest = 1, but not for CFM 9999 (rule CFM_1_1)", () => {
        expect(blocking({ cfm: "0.25", retest: "1", date_conf: "2025-03-20" })).toEqual([
            "cfm_1 is required because the CFM MIC is 0.25 or more and the test was repeated (retest = 1); enter 9999 if there is no result",
        ]);
        expect(blocking({ cfm: "9999", retest: "1", date_conf: "2025-03-20" })).toEqual([]);
    });

    it("requires retest when any MIC is at its alert level, and date_conf once retest = 1", () => {
        expect(blocking({ cfm: "0.25" })).toEqual(["retest is required because an MIC is at or above its alert level"]);
        expect(blocking({ cfm: "0.25", cfm_1: "0.25", retest: "1" })).toEqual([
            "date_conf is required because the test was repeated (retest = 1)",
        ]);
    });

    it("treats MIC 9999 (no result) as no value", () => {
        expect(blocking({ cfm: "9999", gen: "9999" })).toEqual([]);
    });

    it.each<[string, Values, EgaspField[]]>([
        ["SPECQUAL2_2", { specqual2: "1" }, ["cro", "cfm", "azm", "date_ast"]],
        ["CULT_1", { cult: "1" }, ["specqual2"]],
        ["SPECQUAL_2", { specqual: "1" }, ["cult"]],
        ["DIAG_1", { diag: "3" }, ["diag_oth"]],
        ["FUVIS_2", { fuvis: "2" }, ["toc"]],
        ["TOC_1", { toc: "1" }, ["toc2", "toc_spc"]],
        ["SYMPOTH_1", { sympoth: "1" }, ["symp_spc"]],
        ["TOC 2_2", { stioth: "1" }, ["stioth_spc"]],
        ["TRMT1_2", { trmt1: "8" }, ["trmt1_oth"]],
        ["TRMT2_1", { trmt2: "8" }, ["trmt2_oth"]],
        ["URET_GRAM_1", { gram: "1" }, ["date_gram"]],
    ])("%s", (_rule, condition, required) => {
        const missing = blocking(condition).map(error => error.split(" ")[0]);
        expect(missing).toEqual(expect.arrayContaining(required));
    });

    it.each(["chla", "gwar", "hiv", "hsv", "lgv", "stioth", "syph", "trich"] as const)(
        "requires %s when sti = 1 (STI error rules)",
        field => {
            expect(blocking({ sti: "1" })).toContain(`${field} is required because sti (other STIs) is 1`);
            expect(blocking({ sti: "1", [field]: "1" })).not.toContain(
                `${field} is required because sti (other STIs) is 1`
            );
        }
    );

    it("groups the same message over several lines", () => {
        const result = runEgaspChecks([event(2, { trmt1: "8" }), event(7, { trmt1: "8" })], TODAY);
        expect(result.blockingErrors).toEqual([
            { error: "trmt1_oth is required because trmt1 (first antibiotic) is 8 (other)", count: 2, lines: [2, 7] },
        ]);
    });

    it("counts whitespace-only as missing and any text as present", () => {
        expect(blocking({ trmt1: "8", trmt1_oth: "  " })).toHaveLength(1);
        expect(blocking({ trmt1: "8", trmt1_oth: "x" })).toEqual([]);
    });
});

describe("errors (block)", () => {
    it.each([
        ["101", true],
        ["-1", true],
        ["100", false],
        ["0", false],
        ["999", false],
        ["", false],
    ])("age %s: blocks %s (rule AGE_2)", (age, blocks) => {
        expect(blocking({ age }).includes("age must be between 0 and 100, or 999 if not known")).toBe(blocks);
    });

    it.each([
        ["AZM", "azm", "1", "2"],
        ["CFM", "cfm", "0.125", "0.25"],
        ["CRO", "cro", "0.064", "0.125"],
        ["GEN", "gen", "16", "32"],
    ] as const)("%s confirmation MIC not expected below the alert level without a retest", (ab, code, below, alert) => {
        const message = `${code}_1 is not expected: the ${ab} MIC is below its alert level (${alert}) and the test was not repeated (retest is not 1)`;
        expect(blocking({ [code]: below, [`${code}_1`]: below, retest: "2" })).toContain(message);
        expect(blocking({ [code]: below, retest: "2" })).not.toContain(message);
        expect(blocking({ [code]: below, [`${code}_1`]: below, retest: "1", date_conf: "2025-03-20" })).not.toContain(
            message
        );
    });

    it.each(["date_r", "date_gram", "date_ast", "date_conf"] as const)(
        "%s: not before 2015, the specimen collection date or after tomorrow",
        field => {
            expect(blocking({ [field]: "2014-12-31T00:00" }, "2014-12-31T00:00")).toEqual([
                `${field} is before 1 Jan 2015`,
            ]);
            expect(blocking({ [field]: "2025-03-13T00:00" })).toContain(
                `${field} is before the specimen collection date`
            );
            expect(blocking({ [field]: "2026-11-07T00:00" })).toContain(`${field} is in the future`);
            // Same day as the specimen, and tomorrow (a country east of the server): accepted.
            expect(blocking({ [field]: "2025-03-14T00:00" }).filter(e => e.startsWith(field))).toEqual([]);
            expect(blocking({ [field]: "2026-11-06" }).filter(e => e.startsWith(field))).toEqual([]);
        }
    );

    it("leaves an unreadable date to the import (DHIS2 refuses it there)", () => {
        expect(blocking({ date_r: "14/03/2025" })).toEqual([]);
    });
});

describe("warnings (do not block)", () => {
    it("date_cult: warns, does not block, for the same three date problems", () => {
        const values: Values = { date_cult: "2025-03-13T00:00" };
        expect(warnings(values)).toContain("date_cult is before the specimen collection date");
        expect(blocking(values)).toEqual([]);
        expect(warnings({ date_cult: "2014-06-01" }, "2014-06-01")).toContain("date_cult is before 1 Jan 2015");
        expect(warnings({ date_cult: "2027-01-01" })).toContain("date_cult is in the future");
    });

    it.each(["antibiot", "diag", "part_n", "sexwith", "specqual", "gram", "date_gram", "date_r"] as const)(
        "warns when %s is empty",
        field => {
            const message = `${field} is empty: fill it in if the information is available`;
            expect(warnings({})).toContain(message);
            expect(warnings({ [field]: field.startsWith("date") ? "2025-03-20" : "1" })).not.toContain(message);
        }
    );

    it("does not ask for date_gram when the Gram stain is 3 (the clear entry empties it)", () => {
        expect(warnings({ gram: "3", date_gram: "2025-03-20" })).not.toContain(
            "date_gram is empty: fill it in if the information is available"
        );
    });

    it("never blocks for an empty row", () => {
        expect(blocking({})).toEqual([]);
    });
});
