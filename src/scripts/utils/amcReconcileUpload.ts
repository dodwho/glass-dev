import { GlassUploads } from "../../domain/entities/GlassUploads";
import { MODULE_NAMES } from "../../domain/entities/GlassModule";
import { Id } from "../../domain/entities/Ref";
import {
    AMC_CALCULATED_CONSUMPTION_DATA_PROGRAM_ID,
    AMC_PRODUCT_REGISTER_PROGRAM_ID,
    AMC_RAW_SUBSTANCE_CONSUMPTION_PROGRAM_ID,
} from "../../domain/entities/data-entry/amc/amcProgramIds";
import { Maybe } from "../../utils/ts-utils";
import { AmcDeleteReader, planAmcDeletion } from "./amcDeletePeriodOu";
import { buildOperatorPlan, OperatorGuardError, OperatorPlan, OperatorPolicy, OwnershipResult } from "./operatorGuard";

/*
 * amc_reconcile_upload: the way out for an AMC upload that is stuck at UPLOADED with a saved id list (an import that
 * failed or whose outcome is unknown, see classifyFileState "needs-review"). The operator delete scripts refuse such an
 * upload (operatorUploadDeleteGuard.ts) because deleting it would lose the only list of the records it may have saved.
 *
 * This tool deletes nothing. It reads DHIS2 and, only when no AMC record of the upload's country and year is left, marks
 * the upload's lists as "data deleted" (the same flags the app sets after deleting the records), so that the delete
 * scripts then accept the upload. If any record is left it refuses and says to delete the data first, through the app
 * or with amc_delete_data_for_period_ou.ts. Kept free of DHIS2 access: amcDeletePeriodOuD2.ts holds the reads.
 */

export const AMC_RECONCILE_OPERATION = "mark-amc-upload-data-deleted";

export type UploadFlag = "eventListDataDeleted" | "calculatedEventListDataDeleted";

/** One flag to set on one upload. The country, year and the count of AMC records found (0) are what made it safe. */
export type UploadFlagChange = { uploadId: Id; flag: UploadFlag; orgUnitCode: string; period: string };

/** The AMC programs whose records the check reads. All three must exist: a missing one would make "none left" untrue. */
const CORE_PROGRAM_IDS: Id[] = [
    AMC_PRODUCT_REGISTER_PROGRAM_ID,
    AMC_CALCULATED_CONSUMPTION_DATA_PROGRAM_ID,
    AMC_RAW_SUBSTANCE_CONSUMPTION_PROGRAM_ID,
];

/** The lists of the upload that are saved and not yet marked as deleted. */
export function getUnresolvedFlags(
    upload: Pick<
        GlassUploads,
        "eventListFileId" | "eventListDataDeleted" | "calculatedEventListFileId" | "calculatedEventListDataDeleted"
    >
): UploadFlag[] {
    const flags: UploadFlag[] = [];
    if (upload.eventListFileId && !upload.eventListDataDeleted) flags.push("eventListDataDeleted");
    if (upload.calculatedEventListFileId && !upload.calculatedEventListDataDeleted) {
        flags.push("calculatedEventListDataDeleted");
    }
    return flags;
}

/**
 * A tracker import runs as a DHIS2 job (waitForJob gives up after this long) and shows no record until it commits, so
 * an empty read is no proof while the job may still be queued or running.
 */
export const IMPORT_JOB_MAX_WAIT_MS = 3 * 60 * 60 * 1000;

/**
 * Whether the answer of /api/system/tasks/TRACKER_IMPORT_JOB shows a job that has not completed (an object keyed by job
 * id, each holding its notifications, newest first). An answer of any other shape counts as unfinished: unknown is not
 * "none".
 */
export function hasUnfinishedImportJob(response: unknown): boolean {
    if (!response || typeof response !== "object" || Array.isArray(response)) return true;
    return Object.values(response).some(notifications => {
        if (!Array.isArray(notifications) || notifications.length === 0) return true;
        const newest = notifications[0] as { completed?: boolean } | null;
        return newest?.completed !== true;
    });
}

/** Why this tool must not touch the upload, before DHIS2 is read. Pure. */
export function getReconcileRefusal(
    upload: GlassUploads,
    moduleName: Maybe<string>,
    now: Date = new Date()
): Maybe<string> {
    const label = `Upload ${upload.id}`;
    if (moduleName !== MODULE_NAMES.AMC) {
        return `${label} is not an AMC upload (module ${
            moduleName ?? upload.module
        }): this check reads the AMC programs only, so it cannot show that the records of another module are gone.`;
    }
    if (upload.status?.toUpperCase() !== "UPLOADED") {
        return `${label} has status ${upload.status}, not UPLOADED. This tool is only for an import that never reached IMPORTED: delete this upload in the app, which deletes its records and marks its lists as deleted.`;
    }
    if (getUnresolvedFlags(upload).length === 0) {
        return `${label} has no saved list that is still unresolved, so there is nothing to mark (already marked, or it never had a list): delete_file_by_uploadId.ts accepts it.`;
    }
    const uploadedAt = Date.parse(upload.uploadDate ?? "");
    if (Number.isNaN(uploadedAt) || now.getTime() - uploadedAt < IMPORT_JOB_MAX_WAIT_MS) {
        return `${label} was uploaded at ${
            upload.uploadDate || "an unknown time"
        }, less than 3 hours ago or at an unreadable time: its DHIS2 import job may still be queued or running and would save records after this check. Try again later.`;
    }
    if (!/^\d{4}$/.test(upload.period ?? "")) return `${label} has no 4-digit year as its period (${upload.period}).`;
    if (!upload.orgUnit) return `${label} has no org unit.`;
    return undefined;
}

function checkOwnership(change: UploadFlagChange): OwnershipResult {
    if (change.flag !== "eventListDataDeleted" && change.flag !== "calculatedEventListDataDeleted") {
        return { owned: false, reason: `${change.uploadId}: ${change.flag} is not a data-deleted flag` };
    }
    return { owned: true };
}

/**
 * Reads DHIS2 (reads only) and builds the plan to mark the upload's lists as deleted. Throws OperatorGuardError, with
 * what the operator must do next, when the upload is not eligible or when any AMC record of its country and year is
 * still in DHIS2. Records of another upload of the same country and year also stop it: that is deliberate, because the
 * check cannot tell whose they are.
 */
export async function planUploadReconcile(params: {
    upload: GlassUploads;
    /** The name of the upload's module, from the module list; undefined when the list has no such module. */
    moduleName: Maybe<string>;
    reader: AmcDeleteReader;
    /** The answer of /api/system/tasks/TRACKER_IMPORT_JOB, read before the records are. */
    readImportJobs: () => Promise<unknown>;
    now?: Date;
    warn?: (line: string) => void;
}): Promise<OperatorPlan<UploadFlagChange>> {
    const { upload, moduleName, reader, readImportJobs, warn } = params;
    const refusal = getReconcileRefusal(upload, moduleName, params.now);
    if (refusal) throw new OperatorGuardError(refusal);

    if (hasUnfinishedImportJob(await readImportJobs())) {
        throw new OperatorGuardError(
            `A tracker import job is not finished on this instance (or its state cannot be read): it may be the import of upload ${upload.id}, which would save records after this check. Nothing was changed. Try again when no import is running.`
        );
    }

    const programs = await reader.resolvePrograms(CORE_PROGRAM_IDS);
    const missing = CORE_PROGRAM_IDS.filter(id => !programs.some(program => program.id === id));
    if (missing.length > 0) {
        throw new OperatorGuardError(
            `AMC program(s) ${missing.join(
                ", "
            )} do not exist on this instance, so "no record is left" cannot be shown. Nothing was changed.`
        );
    }

    const orgUnitIds = await reader.orgUnitIdsByCode();
    const orgUnitCode = Object.keys(orgUnitIds).find(code => orgUnitIds[code] === upload.orgUnit);
    if (!orgUnitCode) {
        throw new OperatorGuardError(
            `The org unit ${upload.orgUnit} of upload ${upload.id} is not a country on this instance. Nothing was changed.`
        );
    }

    const found = await planAmcDeletion(reader, { orgUnitCodes: [orgUnitCode], periods: [upload.period] }, warn);
    if (found.items.length > 0) {
        const kinds = found.items.map(planned => planned.item.kind);
        throw new OperatorGuardError(
            `${found.items.length} AMC record(s) of ${orgUnitCode} ${upload.period} are still in DHIS2 (${
                kinds.filter(kind => kind === "trackedEntities").length
            } tracked entities, ${kinds.filter(kind => kind === "events").length} events), so upload ${
                upload.id
            } was NOT marked. Delete them first: delete the upload in the app, or run amc_delete_data_for_period_ou.ts (dry run, then --execute) for ${orgUnitCode} ${
                upload.period
            }; then run this tool again.`
        );
    }

    const changes = getUnresolvedFlags(upload).map(flag => ({
        uploadId: upload.id,
        flag,
        orgUnitCode,
        period: upload.period,
    }));
    return buildOperatorPlan({
        operation: AMC_RECONCILE_OPERATION,
        objectType: "upload data-deleted flag",
        ownershipBasis:
            "flags on the GLASS upload record of an AMC upload at status UPLOADED with a saved id list, set only after " +
            "a read of the AMC programs found no tracked entity or event of the upload's country and year",
        scope: {
            uploadId: upload.id,
            orgUnit: orgUnitCode,
            period: upload.period,
            amcRecordsFound: 0,
            flags: changes.length,
        },
        items: changes,
        describe: change => `upload ${change.uploadId}: set ${change.flag} (${change.orgUnitCode} ${change.period})`,
        checkOwnership,
        concurrency: 1,
    });
}

/** At most the two lists of one upload; --execute needs the count the dry run showed. */
export function reconcilePolicy(params: { expectedCount?: number }): OperatorPolicy {
    return {
        maxObjects: 2,
        expectedCount: params.expectedCount,
        requireExpectedCount: true,
        maxConcurrency: 1,
        requiredScope: ["uploadId", "orgUnit", "period", "amcRecordsFound", "flags"],
    };
}

/** The read-back after the writes: every planned flag is now set on the upload as read again. */
export async function checkFlagsSet(
    readUpload: (id: Id) => Promise<GlassUploads>,
    plan: OperatorPlan<UploadFlagChange>
): Promise<Maybe<string>> {
    const first = plan.items[0]?.item;
    if (!first) return undefined;
    const upload = await readUpload(first.uploadId);
    const notSet = plan.items.filter(planned => upload[planned.item.flag] !== true).map(planned => planned.item.flag);
    return notSet.length === 0 ? undefined : `upload ${first.uploadId} still has ${notSet.join(", ")} unset`;
}
