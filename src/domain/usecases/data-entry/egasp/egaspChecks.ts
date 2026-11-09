import moment from "moment";
import { EGASP_MIC_DATAELEMENTS } from "../../../entities/GlassMetadataReferences";
import { TrackerEvent } from "../../../entities/TrackedEntityInstance";
import { Check, CheckResults, runChecks } from "../../../entities/validation/Check";
import { deriveEgaspMicValues, EGASP_MIC_ALERT_BANDS, EGASP_MIC_NO_RESULT } from "./deriveEgaspMicValues";

/**
 * Every EGASP check GLASS runs on an uploaded file, replacing the browser copy of the 126 DHIS2 program rules of the
 * EGASP program (PROD, read 5 Nov 2026; those rules stay in DHIS2 for the Capture form only). One entry per rule or
 * group of identical rules; switched-off rules are listed with `enabled: false` so every rule is accounted for.
 * `yarn checks-list` prints this list as a table.
 *
 * Shared reading of the values (see EgaspRow): a missing number, a non-number and a MIC of 9999 (no result) never
 * satisfy a condition, so `x < 2` is false when x is empty (the rule engine reads an empty number as 0).
 */

/** Field code → data element id (PROD, 2-5 Nov 2026). The rule variable URET_GRAM reads `gram`. */
export const EGASP_FIELDS = {
    age: "G6wBZUQ78b6",
    antibiot: "qIkX2Qqw0pT",
    azm: "aO6iH8wdwjT",
    azm_1: "mcMe7fSUGjU",
    cfm: "ySkRx6VjqA8",
    cfm_1: "ayuEsg6IfJp",
    cro: "OyCc479B41Z",
    cro_1: "amwVwMwMq3b",
    gen: "iuUJQlv8w4t",
    gen_1: "GMGyUJWBBFo",
    cip: "eSwPLcrKlu1",
    retest: "C0wUmCTMQc5",
    specqual: "ycqUNkGZKKN",
    cult: "mmo88gpeRn5",
    specqual2: "KUIFtPNBDU3",
    gram: "CMcPtrOa5zA",
    diag: "u04gXzZ2LCt",
    diag_oth: "qkiSaFx0Wkm",
    sympoth: "aqiKW5nmWGX",
    symp_spc: "KsaqkI9Vj2x",
    sti: "KK4Rcd30PCo",
    chanc: "CAgHvbQSres",
    chla: "yyGiWE1HkkL",
    gwar: "y4iCIHRBmc3",
    hiv: "S8OCqE8BfKJ",
    hsv: "SoyC82KK8ow",
    lgv: "uw6sAw45Weh",
    stioth: "maGc58YqNJq",
    stioth_spc: "ikC6yvgRlMt",
    syph: "Hzq1tp1fZr5",
    trich: "Wsm2Iq6vS9f",
    part_n: "KwuafjH6v3F",
    sexwith: "e4e0RL6BJ5Q",
    fuvis: "qy4isUBDe3D",
    toc: "uGG2dQiZaKa",
    toc2: "FLyTqMoyP8P",
    toc_spc: "x4dpmjCvyY2",
    trmt1: "aGovfh7lPlY",
    trmt1_oth: "mSYTgZIRgwX",
    trmt2: "uWKsWdRiZhp",
    trmt2_oth: "eWa0aNmIBjD",
    date_r: "ymoHPvW6crt",
    date_gram: "qsyOgPxtC1E",
    date_cult: "Wy4KpqihL3X",
    date_ast: "yCQZ1zgbKa8",
    date_conf: "OIw1fWN68bA",
} as const;

export type EgaspField = keyof typeof EGASP_FIELDS;

const MIC_IDS = new Set<string>(Object.values(EGASP_MIC_DATAELEMENTS).flatMap(ids => [ids.first, ids.confirmation]));

/**
 * The option codes the checks below compare against, by field. `yarn release-preflight` verifies that every field
 * above is in the EGASP program and that these codes are still in its option sets, so a change on the server shows
 * before the release instead of as a silent change in what the checks do. Keep in step with the entries in the list.
 */
const EGASP_RELIED_FIELD_CODES: Partial<Record<EgaspField, string[]>> = {
    retest: ["1", "2", "9"],
    specqual: ["1", "2", "3", "4"],
    specqual2: ["1", "2", "3"], // the option set has no 4, although the DHIS2 rule (and the check below) also tests for it
    cult: ["1", "2"],
    gram: ["1", "2", "3"],
    diag: ["3"],
    sti: ["0", "1", "9"],
    stioth: ["0", "1", "9"],
    sympoth: ["0", "1"],
    fuvis: ["1", "2", "3"],
    toc: ["1"],
    trmt1: ["8"],
    trmt2: ["8"],
};

/** Data element id → option codes the EGASP checks and derived values rely on (fields, MIC "no result", alert labels). */
export function getEgaspReliedOptionCodes(): Record<string, string[]> {
    const fromFields = Object.entries(EGASP_RELIED_FIELD_CODES).map(([field, codes]) => [
        EGASP_FIELDS[field as EgaspField],
        codes,
    ]);
    const micIds = Object.values(EGASP_MIC_DATAELEMENTS);
    const fromMics = micIds.flatMap(ids => [
        ...[ids.first, ids.confirmation].map(id => [id, [EGASP_MIC_NO_RESULT]]),
        ...[ids.firstAlert, ids.confirmationAlert, ids.finalAlert].map(id => [id, ["N", "A", "HA"]]),
    ]);
    return Object.fromEntries([...fromFields, ...fromMics]);
}

/** One file row as the checks see it. Entries run in list order, so a field emptied by a clear entry reads empty after. */
export class EgaspRow {
    constructor(public event: TrackerEvent, private readonly lastAllowedDate: string) {}

    text(field: EgaspField): string {
        return this.event.dataValues.find(dv => dv.dataElement === EGASP_FIELDS[field])?.value?.trim() ?? "";
    }

    has(field: EgaspField): boolean {
        return this.text(field) !== "";
    }

    /** NaN when empty, not a number, or a MIC of 9999 (no result). */
    num(field: EgaspField): number {
        const text = this.text(field);
        if (text === "" || (MIC_IDS.has(EGASP_FIELDS[field]) && text === EGASP_MIC_NO_RESULT)) return NaN;
        return Number(text);
    }

    /** "YYYY-MM-DD", or undefined when the value is empty or not a date (DHIS2 refuses those on import). */
    date(field: EgaspField): string | undefined {
        return toDay(this.text(field));
    }

    /** The specimen collection date (the event date). */
    eventDate(): string | undefined {
        return toDay(this.event.occurredAt);
    }

    isFuture(day: string): boolean {
        return day > this.lastAllowedDate;
    }

    /** Removes the fields from the row and returns those that had a value. */
    clear(fields: EgaspField[]): EgaspField[] {
        const cleared = fields.filter(field => this.has(field));
        const ids = new Set<string>(fields.map(field => EGASP_FIELDS[field]));
        this.event = { ...this.event, dataValues: this.event.dataValues.filter(dv => !ids.has(dv.dataElement)) };
        return cleared;
    }
}

function toDay(value: string | undefined): string | undefined {
    return value && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : undefined;
}

type EgaspCheck = Check<EgaspRow>;

const P = "AMR_GLASS_EGASP_DET_";
const CLEAR_REASON =
    "The DHIS2 rule assigns an empty value; GLASS empties the field and says so (decision A, 5 Nov 2026)";
const REQUIRED_REASON =
    "SETMANDATORYFIELD in DHIS2, which the browser rule copy ignored; a gap blocks the upload (decided 4 Nov 2026)";

function clearIf(rule: string, when: (row: EgaspRow) => boolean, condition: string, fields: EgaspField[]): EgaspCheck {
    return {
        rules: [P + rule],
        kind: "clear",
        enabled: true,
        fields,
        description: `Empties ${fields.join(", ")} when ${condition}`,
        reason: CLEAR_REASON,
        run: row =>
            when(row)
                ? row.clear(fields).map(field => `${field} was not uploaded: it does not apply when ${condition}`)
                : [],
    };
}

function requiredIf(
    rules: string[],
    required: EgaspField[],
    when: (row: EgaspRow) => boolean,
    because: string,
    reason = REQUIRED_REASON
): EgaspCheck {
    return {
        rules: rules.map(rule => P + rule),
        kind: "required",
        enabled: true,
        fields: required,
        description: `${required.join(", ")} required when ${because}`,
        reason,
        run: row =>
            when(row)
                ? required.filter(field => !row.has(field)).map(field => `${field} is required because ${because}`)
                : [],
    };
}

const ANTIBIOTICS = Object.keys(EGASP_MIC_DATAELEMENTS) as (keyof typeof EGASP_MIC_DATAELEMENTS)[];

function confirmationNotExpected(rule: string, antibiotic: keyof typeof EGASP_MIC_DATAELEMENTS): EgaspCheck {
    const first = antibiotic.toLowerCase() as EgaspField;
    const confirmation = `${first}_1` as EgaspField;
    const { alert } = EGASP_MIC_ALERT_BANDS[antibiotic];
    return {
        rules: [P + rule],
        kind: "error",
        enabled: true,
        fields: [first, "retest", confirmation],
        description: `${confirmation} must be empty when ${first} is below ${alert} and retest is not 1`,
        reason:
            antibiotic === "CFM"
                ? "DHIS2 rule; its message says '< 2', the rule tests 0.25: GLASS gives the right value"
                : "DHIS2 rule (SHOWERROR)",
        run: row =>
            row.num(first) < alert && row.num("retest") !== 1 && row.has(confirmation)
                ? [
                      `${confirmation} is not expected: the ${antibiotic} MIC is below its alert level (${alert}) and the test was not repeated (retest is not 1)`,
                  ]
                : [],
    };
}

const EARLIEST_DATE = "2015-01-01";

function dateCheck(field: EgaspField, rules: string[], kind: "error" | "warning"): EgaspCheck {
    return {
        rules: rules.map(rule => P + rule),
        kind,
        enabled: true,
        fields: [field],
        description: `${field} must not be before 1 Jan 2015, before the specimen collection date, or in the future`,
        reason: "DHIS2 rules (before 2015, before the event date); their message says 'or in the future' but never tested it: GLASS does (decision C, 5 Nov 2026)",
        run: row => {
            const day = row.date(field);
            if (!day) return [];
            const eventDate = row.eventDate();
            return [
                day < EARLIEST_DATE ? `${field} is before 1 Jan 2015` : undefined,
                eventDate && day < eventDate ? `${field} is before the specimen collection date` : undefined,
                row.isFuture(day) ? `${field} is in the future` : undefined,
            ].filter((message): message is string => message !== undefined);
        },
    };
}

function warnIfEmpty(rule: string, field: EgaspField, unless?: (row: EgaspRow) => boolean): EgaspCheck {
    return {
        rules: [`EGASP Warning completion needed ${rule}`],
        kind: "warning",
        enabled: true,
        fields: [field],
        description: `Warns when ${field} is empty`,
        reason: "DHIS2 rule (SHOWWARNING)",
        run: row =>
            row.has(field) || unless?.(row) ? [] : [`${field} is empty: fill it in if the information is available`],
    };
}

const STI_FIELDS: EgaspField[] = ["chanc", "chla", "gwar", "hiv", "hsv", "lgv", "stioth", "syph", "trich"];

/** The derived final MIC and alerts: one ASSIGN rule per field and band, plus the always-on resets (`AL4`). */
const DERIVED_RULES = [
    "AZM_1_AL2_2 AZM_1_AL3_2 AZM_1_AL4_2 AZM_1_AL_2 AZM_AL2_1 AZM_AL3_2 AZM_AL4_2 AZM_AL_1",
    "AZM_AL_FINAL2_1 AZM_AL_FINAL3_1 AZM_AL_FINAL_2 AZM_FINAL2_2 AZM_FINAL_2",
    "CFM_1_AL2_1 CFM_1_AL3_2 CFM_1_AL4_2 CFM_1_AL_1 CFM_AL2_1 CFM_AL3_1 CFM_AL4_1 CFM_AL_1",
    "CFM_AL_FINAL2_2 CFM_AL_FINAL3_1 CFM_AL_FINAL_2 CFM_FINAL2_1 CFM_FINAL_2",
    "CRO_1_AL2_1 CRO_1_AL3_2 CRO_1_AL4_2 CRO_1_AL_1 CRO_AL2_1 CRO_AL3_1 CRO_AL4_1 CRO_AL_2",
    "CRO_AL_FINAL2_2 CRO_AL_FINAL3_1 CRO_AL_FINAL_1 CRO_FINAL2_2 CRO_FINAL_2",
    "GEN_1_AL2_1 GEN_1_AL3 GEN_1_AL4_2 GEN_1_AL_1 GEN_AL2_1 GEN_AL3 GEN_AL4_2 GEN_AL_2",
    "GEN_AL_FINAL2_2 GEN_AL_FINAL3 GEN_AL_FINAL_1 GEN_FINAL2_2 GEN_FINAL_1",
].flatMap(line => line.split(" "));

export const EGASP_CHECKS: EgaspCheck[] = [
    // Fields that do not apply. Before the derived values, so an emptied MIC gets no final MIC or alert.
    clearIf(
        "SPECQUAL2_1",
        row => [2, 3, 4].includes(row.num("specqual")),
        "specqual (specimen quality before culture) is 2, 3 or 4",
        ["cult", "date_cult"]
    ),
    clearIf("CULT2_2", row => row.num("cult") === 2, "cult (culture result) is 2", ["specqual2"]),
    clearIf(
        "SPECQUAL22_1",
        row => [2, 3, 4].includes(row.num("specqual2")),
        "specqual2 (specimen quality before susceptibility testing) is 2, 3 or 4",
        ["azm", "cfm", "cro", "gen", "cip", "date_ast"]
    ),
    clearIf("RETEST2_1", row => [2, 9].includes(row.num("retest")), "retest is 2 or 9 (not retested)", ["date_conf"]),
    clearIf("URET_GRAM2_2", row => row.num("gram") === 3, "gram (urethral Gram stain result) is 3", ["date_gram"]),
    clearIf("DIAG2_2", row => row.num("diag") !== 3, "diag (diagnosis) is not 3 (other)", ["diag_oth"]),
    clearIf("STI2_2", row => [0, 9].includes(row.num("sti")), "sti (other STIs) is 0 or 9", STI_FIELDS),
    clearIf(
        "STIOTH2_2",
        row => [0, 9].includes(row.num("stioth")),
        "stioth (other laboratory-confirmed STI) is 0 or 9",
        ["stioth_spc"]
    ),
    clearIf("SYMPOTH2_2", row => row.num("sympoth") === 0, "sympoth (other symptoms) is 0", ["symp_spc"]),
    clearIf("FUVIS2_2", row => row.num("fuvis") === 3, "fuvis (outcome of follow-up visit) is 3", ["toc"]),
    clearIf("TRMT12_2", row => row.num("trmt1") !== 8, "trmt1 (first antibiotic) is not 8 (other)", ["trmt1_oth"]),
    clearIf("TRMT22_1", row => row.num("trmt2") !== 8, "trmt2 (second antibiotic) is not 8 (other)", ["trmt2_oth"]),

    {
        rules: DERIVED_RULES,
        kind: "derived",
        enabled: true,
        fields: ANTIBIOTICS.flatMap(ab => {
            const code = ab.toLowerCase();
            return [`${code}_final`, `${code}_al`, `${code}_1_al`, `${code}_final_al`];
        }),
        description:
            "Computes the final MIC (the confirmation MIC if it has a result, else the first) and the N / A / HA alert of the first, confirmation and final MIC of AZM, CFM, CRO and GEN; a value in the file is replaced",
        reason: "The DHIS2 rules clash (an always-on reset next to the band rules) and three thresholds are wrong; thresholds in EGASP_MIC_ALERT_BANDS, to be confirmed by the EGASP owner",
        run: row => {
            row.event = deriveEgaspMicValues(row.event);
            return [];
        },
    },

    // Required if. A MIC of 9999 is no result, so it never makes a field required.
    requiredIf(
        ["AZM_1_1"],
        ["azm_1"],
        row => row.num("azm") >= 2 && row.num("retest") === 1,
        "the AZM MIC is 2 or more and the test was repeated (retest = 1)"
    ),
    requiredIf(
        ["CRO_1_2"],
        ["cro_1"],
        row => row.num("cro") >= 0.125 && row.num("retest") === 1,
        "the CRO MIC is 0.125 or more and the test was repeated (retest = 1)"
    ),
    requiredIf(
        ["GEN_1_1"],
        ["gen_1"],
        row => row.num("gen") >= 32 && row.num("retest") === 1,
        "the GEN MIC is 32 or more and the test was repeated (retest = 1)",
        "The DHIS2 rule tests the CFM MIC (a copy-paste slip): GLASS tests GEN. " + REQUIRED_REASON
    ),
    requiredIf(
        ["CFM_1_1"],
        ["cfm_1"],
        row => row.num("cfm") >= 0.25 && row.num("retest") === 1,
        "the CFM MIC is 0.25 or more and the test was repeated (retest = 1); enter 9999 if there is no result",
        "DHIS2 rule (SHOWERROR, not SETMANDATORYFIELD)"
    ),
    requiredIf(
        ["RETEST3_2"],
        ["retest"],
        row => ANTIBIOTICS.some(ab => row.num(ab.toLowerCase() as EgaspField) >= EGASP_MIC_ALERT_BANDS[ab].alert),
        "an MIC is at or above its alert level"
    ),
    requiredIf(["RETEST_1"], ["date_conf"], row => row.num("retest") === 1, "the test was repeated (retest = 1)"),
    requiredIf(
        ["SPECQUAL2_2"],
        ["cro", "cfm", "azm", "date_ast"],
        row => row.num("specqual2") === 1,
        "specqual2 (specimen quality before susceptibility testing) is 1"
    ),
    requiredIf(["CULT_1"], ["specqual2"], row => row.num("cult") === 1, "cult (culture result) is 1"),
    requiredIf(
        ["SPECQUAL_2"],
        ["cult"],
        row => row.num("specqual") === 1,
        "specqual (specimen quality before culture) is 1"
    ),
    requiredIf(["DIAG_1"], ["diag_oth"], row => row.num("diag") === 3, "diag (diagnosis) is 3 (other)"),
    requiredIf(
        ["FUVIS_2"],
        ["toc"],
        row => [1, 2].includes(row.num("fuvis")),
        "fuvis (outcome of follow-up visit) is 1 or 2"
    ),
    requiredIf(["TOC_1"], ["toc2", "toc_spc"], row => row.num("toc") === 1, "toc (first test of cure) is 1"),
    requiredIf(["SYMPOTH_1"], ["symp_spc"], row => row.num("sympoth") === 1, "sympoth (other symptoms) is 1"),
    requiredIf(
        ["TOC 2_2"],
        ["stioth_spc"],
        row => row.num("stioth") === 1,
        "stioth (other laboratory-confirmed STI) is 1"
    ),
    requiredIf(["TRMT1_2"], ["trmt1_oth"], row => row.num("trmt1") === 8, "trmt1 (first antibiotic) is 8 (other)"),
    requiredIf(["TRMT2_1"], ["trmt2_oth"], row => row.num("trmt2") === 8, "trmt2 (second antibiotic) is 8 (other)"),
    requiredIf(
        ["URET_GRAM_1"],
        ["date_gram"],
        row => [1, 2].includes(row.num("gram")),
        "gram (urethral Gram stain result) is 1 or 2"
    ),
    ...(
        [
            ["STI5_1", "chla"],
            ["STI9_1", "gwar"],
            ["STI10_1", "hiv"],
            ["STI4_1", "hsv"],
            ["STI7_1", "lgv"],
            ["STI3_1", "stioth"],
            ["STI6_2", "syph"],
            ["STI8_2", "trich"],
        ] as const
    ).map(([rule, field]) =>
        requiredIf([rule], [field], row => row.num("sti") === 1, "sti (other STIs) is 1", "DHIS2 rule (SHOWERROR)")
    ),

    // Errors.
    {
        rules: [P + "AGE_2"],
        kind: "error",
        enabled: true,
        fields: ["age"],
        description: "age must be 0 to 100, or 999 when not known",
        reason: "DHIS2 rule (SHOWERROR)",
        run: row => {
            const age = row.num("age");
            return (age > 100 && age !== 999) || age < 0 ? ["age must be between 0 and 100, or 999 if not known"] : [];
        },
    },
    confirmationNotExpected("AZM_12_2", "AZM"),
    confirmationNotExpected("CFM_12_2", "CFM"),
    confirmationNotExpected("CRO_12_1", "CRO"),
    confirmationNotExpected("GEN_12_1", "GEN"),
    dateCheck("date_r", ["DATE_R_1", "DATE_R2_2"], "error"),
    dateCheck("date_gram", ["DATE_GRAM_1", "DATE_GRAM2_2"], "error"),
    dateCheck("date_ast", ["DATE_AST_1", "DATE_AST2_1"], "error"),
    dateCheck("date_conf", ["DATE_CONF_1", "DATE_CONF2_1"], "error"),

    // Warnings.
    dateCheck("date_cult", ["DATE_CULT_2", "DATE_CULT2_2"], "warning"),
    warnIfEmpty("ANTIBIOT_1", "antibiot"),
    warnIfEmpty("DIAG_1", "diag"),
    warnIfEmpty("PART_N_1", "part_n"),
    warnIfEmpty("SEXWITH_2", "sexwith"),
    warnIfEmpty("SPECQUAL_1", "specqual"),
    warnIfEmpty("URET_GRAM_2", "gram"),
    // Not where gram = 3: the clear entry above empties date_gram there.
    warnIfEmpty("DATE_GRAM_2", "date_gram", row => row.num("gram") === 3),
    warnIfEmpty("DATE_R_2", "date_r"),

    // Switched off in DHIS2: listed, never run. They stay in DHIS2 (decided 4-5 Nov 2026).
    {
        rules: [P + "STI DEACTIVATED_2"],
        kind: "required",
        enabled: false,
        fields: ["chla", "gwar", "hiv", "hsv", "lgv", "stioth", "syph", "trich"],
        description: "The 8 STI fields required when sti = 1",
        reason: "Switched off in DHIS2 (`&& 1 == 0`); the same 8 fields are required by the sti entries above",
    },
    {
        rules: [P + "TOC 22 DEACTIVATED"],
        kind: "clear",
        enabled: false,
        fields: ["toc2"],
        description: "Empties toc2 when stioth is 0 or 9",
        reason: "Switched off in DHIS2 (`&& 1 == 0`)",
    },
    {
        rules: [P + "TOC2 DEACTIVATED_2"],
        kind: "clear",
        enabled: false,
        fields: ["toc_spc"],
        description: "Empties toc_spc when toc is 2, 3 or 9",
        reason: "Switched off in DHIS2 (`&& 1 == 0`)",
    },
    {
        rules: ["CRO_FINAL3_DEACTIVATED"],
        kind: "warning",
        enabled: false,
        fields: [],
        description: "A display text on the CRO final MIC",
        reason: "Switched off in DHIS2 (`1==0`); a form text, not a check",
    },
    {
        rules: [P + "ETHNIC22 - DEACTIVATED_1"],
        kind: "warning",
        enabled: false,
        fields: ["toc_spc"],
        description: "Warns when the country of residence of sexual partners is 'outside' or 'both'",
        reason: "Switched off in DHIS2 (`&& 1 == 0`)",
    },
    {
        rules: [
            "AZM_AL_FINAL4_2",
            "AZM_FINAL3_2",
            "CFM_AL_FINAL4_1",
            "CFM_FINAL3_1",
            "CRO_AL_FINAL4_2",
            "GEN_AL_FINAL4_1",
            "GEN_FINAL3_1",
        ],
        kind: "derived",
        enabled: false,
        fields: ["azm_final", "azm_final_al", "cfm_final", "cfm_final_al", "cro_final_al", "gen_final", "gen_final_al"],
        description: "Resets of the final MIC and final alert to empty",
        reason: "Switched off in DHIS2 (`1 == 0`); GLASS computes these fields in the derived entry",
    },

    // Pre-form only: prompts in the Capture form, not file checks (decision B, 5 Nov 2026).
    {
        rules: [P + "STIOTH_2"],
        kind: "warning",
        enabled: false,
        fields: ["stioth_spc"],
        description: "Prompts for the other STI when stioth is 1, whether or not it is filled",
        reason: "Pre-form only (decision B); the required entry for stioth_spc covers the file",
    },
    {
        rules: [P + "TOC_SPC_2"],
        kind: "warning",
        enabled: false,
        fields: ["toc_spc"],
        description: "Prompts for the TOC specification when toc or toc2 is 1, whether or not it is filled",
        reason: "Pre-form only (decision B); the required entry for toc_spc covers the file",
    },
];

/** Runs the EGASP list on the file's events; returns the events as they will be posted (cleared and derived fields). */
export function runEgaspChecks(events: TrackerEvent[], today: string): CheckResults & { events: TrackerEvent[] } {
    // One day of slack: a date that is today for a country east of the server is tomorrow here.
    const lastAllowedDate = moment(today).add(1, "day").format("YYYY-MM-DD");
    const rows = events.map(event => new EgaspRow(event, lastAllowedDate));
    const results = runChecks(rows, EGASP_CHECKS, row => parseInt(row.event.event));
    return { ...results, events: rows.map(row => row.event) };
}
