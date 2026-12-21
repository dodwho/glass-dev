import _ from "lodash";
import {
    COUNTRY_STATUSES,
    DATA_SUBMISSION_STATUSES,
    dataSubmissionsProgramIds,
    RESERVED_EAR_WHO_STAGE,
    whoStageByModule,
} from "../../data/repositories/utils/dataSubmissionsProgram";
import {
    AMC_MODULE_ID,
    AMR_FUNGAL_MODULE_ID,
    AMR_INDIVIDUAL_MODULE_ID,
    AMR_MODULE_ID,
    EGASP_MODULE_ID,
} from "../../domain/entities/GlassMetadataReferences";
import { GlassModule, MODULE_NAMES } from "../../domain/entities/GlassModule";
import { hasIds, WhoStageSharing, whoOperatorGroups, writesData } from "./repairSubmissionStatus";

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
    name: string;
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
            name: "countryStage",
            dataElements: [ids.countryStatus, ids.previousStatus, ids.originalChangedBy],
            codes: { [ids.countryStatus]: COUNTRY_STATUSES, [ids.previousStatus]: DATA_SUBMISSION_STATUSES },
        },
        // One WHO decision stage per module; the closed first stage (`legacyWhoStage`) is not relied on.
        ...[...whoStageByModule.entries()].map(([moduleId, stage]) => ({
            stage,
            name: `WHO decision stage of module ${moduleId}`,
            dataElements: [ids.whoDecision, ids.decidedKey, ids.previousStatus, ids.originalChangedBy],
            codes: { [ids.whoDecision]: whoDecisions, [ids.previousStatus]: DATA_SUBMISSION_STATUSES },
        })),
    ];
}

/**
 * Where a module's approver list and its WHO decision stage disagree, one text per difference. The server lets only the
 * groups with data write on the stage decide; the apps offer approval to the module's `approveAccess` groups. A group in
 * the list that cannot write the stage is a button that fails (PROD, 9 Dec 2026: the AMC list holds the country group
 * "AMR-AMC data capture"; the Individual list holds the AMR admin group, not the Individual one). A group that writes the
 * stage and is not listed can decide but is never offered the button. `sharing` is read per stage id; an entry that is
 * absent or unreadable is reported, never skipped.
 */
export function findApproverMappingProblems(
    modules: GlassModule[],
    sharingByStage: ReadonlyMap<string, WhoStageSharing | undefined>
): string[] {
    return [...whoStageByModule.entries()].flatMap(([moduleId, stage]) => {
        const glassModule = modules.find(item => item.id === moduleId);
        if (!glassModule) return [`module ${moduleId} is not in glass/modules`];
        const label = `${glassModule.name} (stage ${stage})`;
        const sharing = sharingByStage.get(stage);
        if (!sharing) return [`${label}: the stage sharing was not read`];
        const operators = whoOperatorGroups(sharing);
        if ("refusal" in operators) return [`${label}: ${operators.refusal}`];
        const approvers = new Map(glassModule.userGroups.approveAccess.map(group => [group.id, group.name]));
        const writers = new Set(operators.groups);
        return [
            ...[...approvers]
                .filter(([id]) => !writers.has(id))
                .map(
                    ([id, name]) =>
                        `${label}: approver ${name} (${id}) cannot write the stage: its approve button would fail`
                ),
            ...[...writers]
                .filter(id => !approvers.has(id))
                .map(id => `${label}: group ${id} can write the stage but is not in the module's approver list`),
        ];
    });
}

/**
 * What a stage's sharing says, as the preflight reads it. `userAccesses` (individual users) is part of it: a user entry with
 * data write is a writer too, and sharing that omits it cannot be called clean.
 */
export type StageSharing = WhoStageSharing & { userAccesses?: unknown };

/**
 * The only group that may hold data write on each module's WHO decision stage: that module's admin group (owner rule of 9 Dec
 * 2026, `GLASS-170-SIX-STAGE-AUTHORIZATION-IMPLEMENTATION` section 4). The ids are those of the 8 Dec PREPROD rehearsal
 * note and are NOT verified on DEV or PROD: on an instance where the groups have other ids the check fails, which is the safe
 * answer until this table is corrected from a read of that instance.
 */
export const whoAdminGroupByModule: ReadonlyMap<string, string> = new Map([
    [AMC_MODULE_ID, "sVbZXz6W0oQ"], // AMR-AMC admin
    [AMR_INDIVIDUAL_MODULE_ID, "JTS46zAZPvh"], // AMR-Individual admin
    [AMR_MODULE_ID, "oQFamWE16A1"], // AMR-AMR admin
    [AMR_FUNGAL_MODULE_ID, "yvf67QNjPtQ"], // AMR-AMR candida admin
    [EGASP_MODULE_ID, "txu7PyLyeld"], // AMR-EGASP admin
]);

/** The country data-capture groups: they must hold no write on any WHO decision stage, the closed first one included. */
export const countryCaptureGroups: ReadonlyMap<string, string> = new Map([
    ["XWwZ5a4ewX4", "AMR-AMC data capture"],
    ["gyYNOForkCz", "AMR-AMR candida data capture"],
    ["CCRMy5e6ONV", "AMR-AMR data capture"],
    ["DCnJpj0CSk1", "AMR-EAR data capture"],
    ["j1BTDP7JUJp", "AMR-EGASP data capture"],
    ["eqlVCJoHZQY", "AMR-Individual data capture"],
]);

/**
 * The sharing of a stage from either shape DHIS2 returns: the flat `publicAccess`, `userGroupAccesses`, `userAccesses`, or
 * the `sharing` object (`public`, `userGroups`, `users`). The flat fields win when both are there. A shape that is neither
 * stays unreadable: the checks below then report it, never skip it.
 */
export function toStageSharing(raw: unknown): StageSharing | undefined {
    if (!raw || typeof raw !== "object") return undefined;
    const stage = raw as StageSharing & {
        sharing?: { public?: unknown; userGroups?: Record<string, unknown>; users?: Record<string, unknown> };
    };
    const entries = (map: Record<string, unknown> | undefined) =>
        map && typeof map === "object"
            ? Object.values(map).map(item => ({
                  id: (item as { id?: string })?.id,
                  access: (item as { access?: string })?.access,
              }))
            : undefined;
    return {
        publicAccess: stage.publicAccess ?? stage.sharing?.public,
        userGroupAccesses: stage.userGroupAccesses ?? entries(stage.sharing?.userGroups),
        userAccesses: stage.userAccesses ?? entries(stage.sharing?.users),
    };
}

type StageWriters = { groups: string[]; users: string[] } | { unreadable: string };

/** Who holds data write on a stage: its user groups and its individual users, or why that cannot be said exactly. */
function stageWriters(sharing: StageSharing): StageWriters {
    const publicWrite = writesData(sharing.publicAccess);
    if (publicWrite === undefined) return { unreadable: "its public access could not be read" };
    if (publicWrite) return { unreadable: "it is writable by everyone (public data write)" };
    const kinds = [sharing.userGroupAccesses, sharing.userAccesses].map(list =>
        Array.isArray(list) &&
        hasIds(list) &&
        list.every(item => writesData((item as { access?: unknown }).access) !== undefined)
            ? (list as { id: string; access: string }[]).filter(item => writesData(item.access)).map(item => item.id)
            : undefined
    );
    const [groups, users] = kinds;
    if (!groups) return { unreadable: "its user group sharing could not be read exactly" };
    if (!users) return { unreadable: "its individual user sharing could not be read exactly" };
    return { groups, users };
}

/**
 * Who can write a WHO decision, per stage, against the owner rule: on a module's stage only that module's admin group, no
 * country capture group, no other group, no individual user; on the closed first stage (`legacyWhoStage`) nobody. Reads
 * sharing only, so it cannot be fooled by the approver lists: a country group that is in the module's list AND given write
 * passes `findApproverMappingProblems`, and fails here. An unread or unreadable sharing is a problem, never a pass.
 */
export function findStageWriterProblems(
    sharingByStage: ReadonlyMap<string, StageSharing | undefined>,
    legacySharing: StageSharing | undefined,
    /** The stage reserved for EAR, when it exists on the instance (absent: nothing to check). Nobody may write it yet. */
    reservedEarSharing?: StageSharing
): string[] {
    const named = (id: string) => {
        const country = countryCaptureGroups.get(id);
        return country ? `country capture group ${country} (${id})` : `group ${id}`;
    };
    const closed = (() => {
        const label = `closed first stage ${dataSubmissionsProgramIds.legacyWhoStage}`;
        if (!legacySharing) return [`${label}: the stage sharing was not read`];
        const writers = stageWriters(legacySharing);
        if ("unreadable" in writers) return [`${label}: ${writers.unreadable}, so it cannot be called closed`];
        return [
            ...writers.groups.map(id => `${label}: ${named(id)} can still write it`),
            ...writers.users.map(id => `${label}: user ${id} can still write it`),
        ];
    })();
    const perModule = [...whoStageByModule.entries()].flatMap(([moduleId, stage]) => {
        const label = `stage ${stage} (module ${moduleId})`;
        const sharing = sharingByStage.get(stage);
        if (!sharing) return [`${label}: the stage sharing was not read`];
        const writers = stageWriters(sharing);
        if ("unreadable" in writers) return [`${label}: ${writers.unreadable}`];
        const admin = whoAdminGroupByModule.get(moduleId);
        return [
            ...writers.groups
                .filter(id => id !== admin)
                .map(id => `${label}: ${named(id)} can write it; only the module's admin group (${admin}) may`),
            ...writers.users.map(id => `${label}: user ${id} can write it; no individual user may`),
            ...(admin && !writers.groups.includes(admin)
                ? [`${label}: the module's admin group ${admin} cannot write it`]
                : []),
        ];
    });
    const reserved = (() => {
        if (!reservedEarSharing) return [];
        const label = `stage ${RESERVED_EAR_WHO_STAGE} (reserved for EAR, no module maps to it)`;
        const writers = stageWriters(reservedEarSharing);
        if ("unreadable" in writers) return [`${label}: ${writers.unreadable}`];
        return [
            ...writers.groups.map(id => `${label}: ${named(id)} can write it; nobody may until EAR is mapped`),
            ...writers.users.map(id => `${label}: user ${id} can write it; nobody may until EAR is mapped`),
        ];
    })();
    return [...perModule, ...closed, ...reserved];
}

/**
 * Who can write each WHO decision stage, and each module's approver list against those writers. The stage sharing is read
 * FIRST and on its own: whether `glass/modules` can be read changes only the approver-list part (`mapping`), never the writer
 * part (`writers`), so an unreadable or malformed `glass/modules` cannot hide a writer problem, and a stage whose sharing
 * cannot be read is a writer problem whatever the store switch says. `readSharing` may throw; that is an unread stage.
 */
export async function checkApproverMapping(
    readModules: () => Promise<unknown>,
    readSharing: (stage: string) => Promise<StageSharing | undefined>
): Promise<{ writers: string[]; mapping: string[]; info?: string }> {
    const read = (stage: string) => readSharing(stage).catch(() => undefined);
    const sharing = new Map<string, StageSharing | undefined>();
    for (const stage of whoStageByModule.values()) sharing.set(stage, await read(stage));
    const legacy = await read(dataSubmissionsProgramIds.legacyWhoStage);
    const reservedEar = await read(RESERVED_EAR_WHO_STAGE);
    const writers = findStageWriterProblems(sharing, legacy, reservedEar);

    const modules = await readModules().then(
        value => ({ value }),
        error => ({ error: error instanceof Error ? error.message : String(error) })
    );
    if ("error" in modules) return { writers, mapping: [`the approver lists could not be checked: ${modules.error}`] };
    if (!Array.isArray(modules.value))
        return { writers, mapping: ["glass/modules is absent or not a list: the approver lists cannot be checked"] };
    const list = modules.value as GlassModule[];
    return { writers, mapping: findApproverMappingProblems(list, sharing), info: describeEarModule(list) };
}

/**
 * Which module `glass/modules` calls EAR, and whether the WHO stages know it. EAR has no WHO decision stage until its module
 * id is verified (d2-reports keeps EAR signals in the DataStore), so a line here is information, not a failure: it is what
 * decides whether the stage reserved for EAR is wired in. Exactly one module must be named EAR.
 */
export function describeEarModule(modules: GlassModule[]): string {
    const matching = modules.filter(item => item?.name === MODULE_NAMES.EAR);
    if (matching.length !== 1)
        return `${matching.length} modules in glass/modules are named ${MODULE_NAMES.EAR}: not exactly one`;
    const [ear] = matching;
    return whoStageByModule.has(ear?.id ?? "")
        ? `the ${MODULE_NAMES.EAR} module is ${ear?.id} and has a WHO decision stage`
        : `the ${MODULE_NAMES.EAR} module is ${ear?.id} and has no WHO decision stage: an EAR decision cannot be written or counted`;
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
