import _ from "lodash";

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
