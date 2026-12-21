import _ from "lodash";
import { D2Api } from "../../types/d2-api";
import { DataStoreClient, dataStoreNamespace } from "../../data/data-store/DataStoreClient";
import { DataStoreKeys } from "../../data/data-store/DataStoreKeys";
import { GlassModule } from "../../domain/entities/GlassModule";
import { GlassUploadsRepositoryReader } from "./submissionsReadinessTypes";
import {
    ENROLMENT_MODULE_ATTRIBUTE_ID,
    ENROLMENT_PROGRAM_ID,
    MODULE_ENROLMENT_CODES,
} from "../../domain/entities/CountryInformation";
import { GlassDataSubmissionProgramRepository } from "../../data/repositories/GlassDataSubmissionProgramRepository";
import { TRACKED_ENTITIES_PAGING_ORDER } from "../../data/repositories/utils/pagingOrder";
import { readAllPages, readWholeProgram } from "../../data/repositories/utils/wholeProgramRead";
import { apiToFuture } from "../../utils/futures";
import { ReadinessReaders } from "./submissionsReadinessRun";
import { LegacyRecord, legacyKeyAbsent } from "./submissionsReadiness";

const PAGE_SIZE = 500;

const LEGACY_FIELDS = ["id", "module", "orgUnit", "period"] as const;

/**
 * What the server's answer for `glass/data-submissions` says, judged on the answer itself and never on truthiness
 * (owner decision 4). `undefined` is the 404 of a key that does not exist (d2-api's DataStore `get`).
 * - a list: its records; `[]` is a CONFIRMED EMPTY legacy list, not a failed read;
 * - no key (404): no records, explicitly, because that is what the app's own DataStore reader means by it
 *   (`DataStoreClient.listCollection`: `data ?? []`); the list is marked LEGACY_KEY_ABSENT_404 (`legacyEvidenceOf`),
 *   so it is never reported as a confirmed empty list;
 * - anything else (null, an object, text), or a record without its four fields as text: malformed, so it throws.
 * A refused (401/403), failed (5xx) or lost read never gets here: the request rejects and the run records it.
 */
export function legacyRecordsOf(answer: unknown): LegacyRecord[] {
    if (answer === undefined) return legacyKeyAbsent();
    if (!Array.isArray(answer)) throw new Error("glass/data-submissions is not a list: the answer is malformed");
    return answer.map((item, index) => {
        if (!item || typeof item !== "object" || LEGACY_FIELDS.some(field => typeof item[field] !== "string"))
            throw new Error(`glass/data-submissions record ${index} has no id, module, orgUnit or period as text`);
        return { id: item.id, module: item.module, orgUnit: item.orgUnit, period: item.period };
    });
}

/** The DataStore list `glass/data-submissions`, read only (one GET): the records a legacy-only check compares with. */
export async function readLegacyRecords(api: D2Api): Promise<LegacyRecord[]> {
    return legacyRecordsOf(await api.dataStore(dataStoreNamespace).get(DataStoreKeys.DATA_SUBMISSIONS).getData());
}

/**
 * Every reader of `yarn submissions-readiness`, each one GET only: the Tracker repository's own read of the program,
 * the DataStore list, the uploads program, glass/modules and the enrolment program. The enrolment read reuses the
 * module codes of the enrolment script; a code that no module has is an error, never a skipped pair.
 */
export function buildReadinessReaders(
    api: D2Api,
    dataStoreClient: DataStoreClient,
    repository: GlassDataSubmissionProgramRepository,
    uploads: GlassUploadsRepositoryReader
): ReadinessReaders {
    const readModules = () => dataStoreClient.listCollection<GlassModule>(DataStoreKeys.MODULES).toPromise();

    return {
        readModules,
        readActivePairs: async () => {
            const modules = await readModules();
            const byEnrolmentCode = new Map(
                modules.flatMap(item => {
                    const code = (MODULE_ENROLMENT_CODES as Record<string, string | undefined>)[item.name];
                    return code ? [[code, item.id] as const] : [];
                })
            );
            const instances = await readWholeProgram(api, scope =>
                readAllPages(
                    page =>
                        apiToFuture(
                            api.tracker.trackedEntities.get({
                                program: ENROLMENT_PROGRAM_ID,
                                ...scope,
                                fields: {
                                    trackedEntity: true,
                                    orgUnit: true,
                                    attributes: { attribute: true, value: true },
                                    enrollments: { status: true, program: true, deleted: true },
                                },
                                order: TRACKED_ENTITIES_PAGING_ORDER,
                                page,
                                pageSize: PAGE_SIZE,
                            })
                        ).map(response => response.instances ?? []),
                    PAGE_SIZE
                )
            ).toPromise();
            const pairs: { orgUnit: string; module: string }[] = [];
            for (const instance of instances) {
                const active = (instance.enrollments ?? []).some(
                    enrollment =>
                        enrollment.program === ENROLMENT_PROGRAM_ID &&
                        enrollment.status === "ACTIVE" &&
                        !enrollment.deleted
                );
                if (!active) continue;
                const code = instance.attributes?.find(item => item.attribute === ENROLMENT_MODULE_ATTRIBUTE_ID)?.value;
                const module = code ? byEnrolmentCode.get(code) : undefined;
                if (!instance.orgUnit || !module)
                    throw new Error(
                        `The active enrolment ${
                            instance.trackedEntity ?? "(no id)"
                        } has no org unit or a module code ("${code ?? ""}") that glass/modules does not have`
                    );
                pairs.push({ orgUnit: instance.orgUnit, module });
            }
            return _.uniqBy(pairs, pair => `${pair.module}|${pair.orgUnit}`);
        },
        readSnapshot: () => repository.readSnapshot().toPromise(),
        readLegacy: () => readLegacyRecords(api),
        readUploads: async () =>
            (await uploads.getAllUploads().toPromise()).map(item => ({
                id: item.id,
                submissionId: item.dataSubmission,
                module: item.module,
                orgUnit: item.orgUnit,
                period: item.period,
            })),
    };
}
