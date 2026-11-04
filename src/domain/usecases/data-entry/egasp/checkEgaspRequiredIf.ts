import { ConsistencyError } from "../../../entities/data-entry/ImportSummary";
import { TrackerEvent } from "../../../entities/TrackedEntityInstance";
import { EGASP_MIC_NO_RESULT } from "./deriveEgaspMicValues";

/**
 * EGASP "required if" checks, moved from the SETMANDATORYFIELD program rules of the EGASP program on PROD (the
 * browser copy of the rules ignores that action; the server enforced it only until it changed): 16 rules requiring 20
 * fields. The STI rule that requires 8 fields ends in `&& 1 == 0`: it is switched off on PROD and not carried over.
 *
 * Deliberate differences from the rules:
 * - Rule `GEN_1_1` tests the CFM MIC (`CFM >= 32`) to require `gen_1`, a copy-paste slip: here it tests GEN.
 * - A MIC of "9999" (no result) counts as no value, as in deriveEgaspMicValues; the rules would read it as >= every threshold.
 * - A missing number never satisfies a condition (the rule engine reads a missing number as 0, which only differs for `<`).
 */
const DE = {
    azm: "aO6iH8wdwjT",
    azm_1: "mcMe7fSUGjU",
    cro: "OyCc479B41Z",
    cro_1: "amwVwMwMq3b",
    cfm: "ySkRx6VjqA8",
    gen: "iuUJQlv8w4t",
    gen_1: "GMGyUJWBBFo",
    retest: "C0wUmCTMQc5",
    cult: "mmo88gpeRn5",
    specqual: "ycqUNkGZKKN",
    specqual2: "KUIFtPNBDU3",
    diag: "u04gXzZ2LCt",
    diag_oth: "qkiSaFx0Wkm",
    fuvis: "qy4isUBDe3D",
    toc: "uGG2dQiZaKa",
    toc2: "FLyTqMoyP8P",
    toc_spc: "x4dpmjCvyY2",
    date_conf: "OIw1fWN68bA",
    date_ast: "yCQZ1zgbKa8",
    date_gram: "qsyOgPxtC1E",
    gram: "CMcPtrOa5zA",
    sympoth: "aqiKW5nmWGX",
    symp_spc: "KsaqkI9Vj2x",
    stioth: "maGc58YqNJq",
    stioth_spc: "ikC6yvgRlMt",
    trmt1: "aGovfh7lPlY",
    trmt1_oth: "mSYTgZIRgwX",
    trmt2: "uWKsWdRiZhp",
    trmt2_oth: "eWa0aNmIBjD",
} as const;

type Value = (dataElement: string) => number;

type RequiredIfRule = {
    /** Data elements that must have a value when `when` is true. */
    required: string[];
    when: (value: Value) => boolean;
    /** Plain-language reason shown to the user. */
    because: string;
};

const MIC_DATAELEMENTS: string[] = [DE.azm, DE.cro, DE.cfm, DE.gen];

export const EGASP_REQUIRED_IF_RULES: RequiredIfRule[] = [
    {
        required: [DE.azm_1],
        when: v => v(DE.azm) >= 2 && v(DE.retest) === 1,
        because: "AZM MIC is 2 or more and the test was repeated (retest = 1)",
    },
    {
        required: [DE.cro_1],
        when: v => v(DE.cro) >= 0.125 && v(DE.retest) === 1,
        because: "CRO MIC is 0.125 or more and the test was repeated (retest = 1)",
    },
    {
        required: [DE.gen_1],
        when: v => v(DE.gen) >= 32 && v(DE.retest) === 1,
        because: "GEN MIC is 32 or more and the test was repeated (retest = 1)",
    },
    {
        required: [DE.retest],
        when: v => v(DE.cfm) >= 0.25 || v(DE.cro) >= 0.125 || v(DE.azm) >= 2 || v(DE.gen) >= 32,
        because: "an MIC is at or above its alert level",
    },
    { required: [DE.date_conf], when: v => v(DE.retest) === 1, because: "the test was repeated (retest = 1)" },
    {
        required: [DE.cro, DE.cfm, DE.azm, DE.date_ast],
        when: v => v(DE.specqual2) === 1,
        because: "second specimen quality is 1",
    },
    { required: [DE.specqual2], when: v => v(DE.cult) === 1, because: "culture is 1" },
    { required: [DE.cult], when: v => v(DE.specqual) === 1, because: "specimen quality is 1" },
    { required: [DE.diag_oth], when: v => v(DE.diag) === 3, because: "diagnosis is 3 (other)" },
    { required: [DE.toc], when: v => v(DE.fuvis) === 1 || v(DE.fuvis) === 2, because: "follow-up visit is 1 or 2" },
    { required: [DE.toc2, DE.toc_spc], when: v => v(DE.toc) === 1, because: "test of cure is 1" },
    { required: [DE.symp_spc], when: v => v(DE.sympoth) === 1, because: "other symptoms is 1" },
    { required: [DE.stioth_spc], when: v => v(DE.stioth) === 1, because: "other STI is 1" },
    { required: [DE.trmt1_oth], when: v => v(DE.trmt1) === 8, because: "first treatment is 8 (other)" },
    { required: [DE.trmt2_oth], when: v => v(DE.trmt2) === 8, because: "second treatment is 8 (other)" },
    { required: [DE.date_gram], when: v => v(DE.gram) === 1 || v(DE.gram) === 2, because: "Gram stain is 1 or 2" },
];

const CODE_BY_ID: Record<string, string> = Object.fromEntries(Object.entries(DE).map(([code, id]) => [id, code]));

/** One error per (rule, missing field), listing the file lines, in the shape of the other EGASP checks. */
export function checkEgaspRequiredIf(events: TrackerEvent[]): ConsistencyError[] {
    const byMessage = new Map<string, number[]>();

    events.forEach(event => {
        const text = (dataElement: string) => event.dataValues.find(dv => dv.dataElement === dataElement)?.value;
        const has = (dataElement: string) => (text(dataElement) ?? "").trim() !== "";
        const value: Value = dataElement => {
            const raw = text(dataElement);
            if (raw === undefined || raw.trim() === "") return NaN;
            if (MIC_DATAELEMENTS.includes(dataElement) && raw === EGASP_MIC_NO_RESULT) return NaN;
            return Number(raw);
        };

        EGASP_REQUIRED_IF_RULES.forEach(rule => {
            if (!rule.when(value)) return;
            rule.required
                .filter(dataElement => !has(dataElement))
                .forEach(dataElement => {
                    const message = `${CODE_BY_ID[dataElement]} is required because ${rule.because}`;
                    byMessage.set(message, [...(byMessage.get(message) ?? []), parseInt(event.event)]);
                });
        });
    });

    return [...byMessage.entries()].map(([error, lines]) => ({ error, count: lines.length, lines }));
}
