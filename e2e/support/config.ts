/** Yearly modules open the previous calendar year by default, so the tests use that year. */
export const testYear = String(new Date().getFullYear() - 1);

/** Every test file name starts with this, so the tests only ever touch their own uploads. */
export const fileMarker = "E2E_TEST";

export const port = 8099;
export const dhis2Url = `http://localhost:${port}/dhis2`;

/* The submissions tests serve two more copies of the browser-test server: the Submission report (d2-reports build,
   E2E_REPORTS_BUILD_DIR) with the same admin login, and the GLASS build with a country account (E2E_COUNTRY_AUTH). */
export const reportsPort = 8100;
export const countryPort = 8101;
export const countryDhis2Url = `http://localhost:${countryPort}/dhis2`;

export type Country = { id: string; code: string };

/* Test countries on DEV, enrolled in the module and with no data for the test year. The Republic of Korea is
   enrolled in every module; EGASP data must be reported by clinics, and Korea has none, so EGASP uses Uganda. */
const korea: Country = { id: "IbGbsybdeou", code: "KOR" };
const uganda: Country = { id: "SnYHrnchKjL", code: "UGA" };

/* The submissions tests run as the DEV country account AMC_Test_France (France only, AMC capture and visualizer
   groups). France had no AMC data or submission for the test year on DEV when they were written (19 Nov 2026). */
export const france: Country = { id: "VnTycSnraEY", code: "FRA" };
export const otherCountry = korea;

/** The Tracker submissions program (AMR_GLASS_PROE_SUBMISSIONS) and the switch that selects it. */
export const submissionsProgram = {
    id: "tYrldPT7GdM",
    keyAttribute: "BnPCDGNd65z",
    countryStage: "cwfWfm0n6I3",
    /** The closed single WHO stage: nothing may be written to it any more. */
    legacyWhoStage: "jxQ1ORphos5",
    /** One WHO decision stage per module; the AMC one is where these tests decide. */
    whoStages: {
        AMC: "OHpvQmaluW3",
        AMR_INDIVIDUAL: "eI4Y89NtWt0",
        AMR: "lrkLriJmIow",
        AMR_FUNGAL: "A00E708ppHQ",
        EGASP: "GAXFLwDlJCc",
    },
    countryStatus: "VBr63uPhVGs",
    whoDecision: "YFEuB08kqGD",
} as const;

export const modules = {
    AMR: { id: "AVnpk4xiXGG", name: "AMR", country: korea },
    AMR_INDIVIDUAL: { id: "IVnpk5xiXGG", name: "AMR - Individual", country: korea, stage: "KCmWZD8qoAk" },
    AMR_FUNGAL: { id: "FVnpk6xiXGG", name: "AMR - Fungal", country: korea, stage: "ysGSonDq9Bc" },
    AMC: { id: "BVnik5xiXGJ", name: "AMC", country: korea },
    EGASP: { id: "CVVp44xiXGJ", name: "EGASP", country: uganda },
} as const;

export const moduleCountry = (module: ModuleKey): Country => modules[module].country;

export type ModuleKey = keyof typeof modules;
