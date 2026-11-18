import _ from "lodash";
import {
    COUNTRY_STATUSES,
    DATA_SUBMISSION_STATUSES,
    dataSubmissionsProgramIds,
} from "../../data/repositories/utils/dataSubmissionsProgram";

const UID_PATTERN = /^[A-Za-z][A-Za-z0-9]{10}$/;

/** Metadata types the ids in GlassMetadataReferences belong to; each is queried once with id:in:[...]. */
export const REFERENCE_METADATA_TYPES = [
    "programs",
    "programStages",
    "dataElements",
    "dataSets",
    "categoryCombos",
    "trackedEntityTypes",
    "trackedEntityAttributes",
] as const;

export type NamedId = { name: string; id: string };

/**
 * References whose uid DHIS2 generates per instance, so it cannot be checked by id. The default category
 * combination is one: on the WHO instance its real id is JzvGfLYkX17, not the one in the code.
 */
const INSTANCE_SPECIFIC_NAMES = ["DEFAULT_CATEGORY_COMBO_ID"];

/**
 * Every DHIS2 uid exported by a references module, with the export name (nested objects as `NAME.key`).
 * Constants named *_MODULE_ID are GLASS module ids from the `glass/modules` DataStore key, not metadata,
 * so they are returned separately, as are the instance-specific ones (see INSTANCE_SPECIFIC_NAMES).
 */
export function collectReferenceIds(references: Record<string, unknown>): {
    metadataIds: NamedId[];
    moduleIds: NamedId[];
    instanceSpecificIds: NamedId[];
} {
    const all = _.flatMap(Object.entries(references), ([name, value]) => {
        if (typeof value === "string") return UID_PATTERN.test(value) ? [{ name, id: value }] : [];
        if (value && typeof value === "object")
            return Object.entries(value as Record<string, unknown>)
                .filter(
                    (entry): entry is [string, string] => typeof entry[1] === "string" && UID_PATTERN.test(entry[1])
                )
                .map(([key, id]) => ({ name: `${name}.${key}`, id }));
        return [];
    });
    const [instanceSpecificIds, rest] = _.partition(all, ({ name }) => INSTANCE_SPECIFIC_NAMES.includes(name));
    const [moduleIds, metadataIds] = _.partition(rest, ({ name }) => name.endsWith("_MODULE_ID"));
    return { metadataIds, moduleIds, instanceSpecificIds };
}

export type ProgramDataElement = { id: string; optionSet?: { options: { code: string }[] } };

/**
 * What the program lacks of what the code relies on: data elements not in the program, and option codes not in their
 * option set. `reliedCodes` maps a data element id to the codes the code compares against; `names` labels the ids.
 */
export function findOptionDrift(
    programDataElements: ProgramDataElement[],
    reliedIds: string[],
    reliedCodes: Record<string, string[]>,
    names: Record<string, string>
): string[] {
    const byId = new Map(programDataElements.map(element => [element.id, element]));
    const label = (id: string) => `${names[id] ?? id} (${id})`;
    const missingElements = reliedIds.filter(id => !byId.has(id)).map(id => `${label(id)} is not in the program`);
    const missingCodes = Object.entries(reliedCodes).flatMap(([id, codes]) => {
        const element = byId.get(id);
        if (!element) return [];
        const present = new Set(element.optionSet?.options.map(option => option.code));
        const lacking = codes.filter(code => !present.has(code));
        return lacking.length > 0 ? [`${label(id)} lacks option codes: ${lacking.join(", ")}`] : [];
    });
    return [...missingElements, ...missingCodes];
}

/** The entries whose id is not in `found`. */
export function findMissing(expected: NamedId[], found: Iterable<string>): NamedId[] {
    const foundIds = new Set(found);
    return expected.filter(({ id }) => !foundIds.has(id));
}

/**
 * What each stage of the submissions program must hold for the apps to read and write it: the data elements they write
 * (glass-dev `toStageEvent`, d2-reports `toWhoEvent`) and the option codes they store. Reopen is a WHO decision of
 * NOT_COMPLETED.
 */
export function submissionsStageReliance(): {
    stage: string;
    dataElements: string[];
    codes: Record<string, string[]>;
}[] {
    const ids = dataSubmissionsProgramIds;
    const whoDecisions = [
        ...DATA_SUBMISSION_STATUSES.filter(status => !COUNTRY_STATUSES.includes(status)),
        "NOT_COMPLETED",
    ];
    return [
        {
            stage: ids.countryStage,
            dataElements: [ids.countryStatus, ids.previousStatus, ids.originalChangedBy],
            codes: { [ids.countryStatus]: COUNTRY_STATUSES, [ids.previousStatus]: DATA_SUBMISSION_STATUSES },
        },
        {
            stage: ids.whoStage,
            dataElements: [ids.whoDecision, ids.decidedKey, ids.previousStatus, ids.originalChangedBy],
            codes: { [ids.whoDecision]: whoDecisions, [ids.previousStatus]: DATA_SUBMISSION_STATUSES },
        },
    ];
}

/**
 * The verdict on the submissions program, given the store switch (`dataSubmissionsStore` in `glass/general`) and what
 * the program lacks. A gap fails the preflight only when the app already reads the program; while it still uses the
 * DataStore, the gap blocks the cutover, not the install, and is a warning.
 */
export function submissionsProgramVerdict(store: unknown, problems: string[]): { ok: boolean; lines: string[] } {
    const setting = store ?? "datastore";
    const program = dataSubmissionsProgramIds.program;
    if (setting !== "datastore" && setting !== "program")
        return {
            ok: false,
            lines: [
                `FAIL  glass/general dataSubmissionsStore is "${String(
                    setting
                )}": the apps accept only "datastore" or "program"`,
            ],
        };
    if (problems.length === 0)
        return {
            ok: true,
            lines: [
                `OK    Submissions program ${program} has every id, stage field and option code the apps use (switch: ${setting})`,
            ],
        };

    const details = problems.map(problem => `        ${problem}`);
    return setting === "program"
        ? {
              ok: false,
              lines: [
                  `FAIL  Submissions program ${program}: ${problems.length} problems, and the apps read it now (switch: program)`,
                  ...details,
              ],
          }
        : {
              ok: true,
              lines: [
                  `WARN  Submissions program ${program}: ${problems.length} problems. The apps still use the DataStore, but the switch must not be set to "program" on this instance yet`,
                  ...details,
              ],
          };
}
