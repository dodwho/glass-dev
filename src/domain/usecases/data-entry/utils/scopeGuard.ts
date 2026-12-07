import { Future, FutureData } from "../../../entities/Future";
import { DataValue } from "../../../entities/data-entry/DataValue";
import { ImportSummary } from "../../../entities/data-entry/ImportSummary";
import { GlassUploads } from "../../../entities/GlassUploads";
import { Id } from "../../../entities/Ref";
import { GlassDocumentsRepository } from "../../../repositories/GlassDocumentsRepository";
import { MetadataRepository } from "../../../repositories/MetadataRepository";
import { TrackerRepository } from "../../../repositories/TrackerRepository";
import { Maybe } from "../../../../utils/ts-utils";
import consoleLogger from "../../../../utils/consoleLogger";
import { getStringFromFileBlob } from "./fileToString";
import { parseSavedIdList } from "./savedIdList";

/**
 * The scope checks of a deletion that follows an id list. The list is a Document that the upload record points to and
 * the deletion server's account may reach more than the upload's country, so nothing is deleted unless every record
 * that DHIS2 returns was asked for and belongs to the upload. The reasons name counts only: ids are patient-level.
 */

export type FoundRecord = { id: Id; orgUnit: Maybe<Id>; program?: Id };
/** `orgUnits`: the org units the records may be in (the upload's org unit and those below it, see getUploadOrgUnitTree). */
export type Scope = { orgUnits: Id[]; program?: Id };

export type OrgUnitTree = { orgUnits: Id[]; refusal?: undefined } | { orgUnits?: undefined; refusal: string };

/**
 * The upload's org unit and every org unit below it, where a deletion's records may be: EGASP events sit at sites below
 * the country. Read once per job. A failed or empty answer refuses the job: it is never read as "anywhere".
 */
export function getUploadOrgUnitTree(
    upload: GlassUploads,
    metadataRepository: MetadataRepository
): FutureData<OrgUnitTree> {
    return metadataRepository
        .getOrgUnitAndDescendantIds(upload.orgUnit)
        .map(
            (orgUnits): OrgUnitTree =>
                orgUnits.includes(upload.orgUnit) ? { orgUnits } : { refusal: "its org unit was not found" }
        )
        .flatMapError(error => {
            consoleLogger.error(`Org unit tree of upload ${upload.id} could not be read: ${error}`);
            return Future.success<OrgUnitTree, string>({ refusal: "its org unit tree could not be read" });
        });
}

/**
 * Why the job must be refused, or undefined when every found record was requested and is in one of the scope's org
 * units, and of its program when the scope names one. A missing field counts as a breach.
 */
export function getOutOfScopeRefusal(requested: Id[], found: FoundRecord[], scope: Scope): Maybe<string> {
    const requestedIds = new Set(requested);
    const orgUnits = new Set(scope.orgUnits);
    const reasons = [
        {
            count: found.filter(({ id }) => !requestedIds.has(id)).length,
            text: "were returned by DHIS2 although not requested",
        },
        {
            count: found.filter(record => record.orgUnit === undefined || !orgUnits.has(record.orgUnit)).length,
            text: "are in another org unit",
        },
        {
            count: scope.program === undefined ? 0 : found.filter(record => record.program !== scope.program).length,
            text: "are not in the upload's program",
        },
    ].filter(({ count }) => count > 0);

    return reasons.length === 0
        ? undefined
        : reasons
              .map(({ count, text }) => `${count} of the ${found.length} listed records that exist ${text}`)
              .join("; ");
}

/**
 * The values of an upload's file that its deletion may remove: those of the upload's country and year. The file is
 * named by the upload record, and a file may hold rows of another country or year (files of uploads never imported,
 * files imported before March 2023): their values are left in DHIS2 and only their count is logged.
 */
export function getValuesOfUploadScope(values: DataValue[], upload: GlassUploads): DataValue[] {
    const ofUpload = values.filter(({ orgUnit, period }) => orgUnit === upload.orgUnit && period === upload.period);
    const left = values.length - ofUpload.length;
    if (left > 0) {
        consoleLogger.warn(
            `Deletion of upload ${upload.id}: ${left} of the ${values.length} values of its file are of another country or year and are left in DHIS2.`
        );
    }
    return ofUpload;
}

/**
 * Why an AMR aggregate deletion must be refused when the upload's period is not a year, or undefined. The values are
 * kept by country and year, so with no valid year none would match: the job would succeed, the record and file would
 * go and every value would stay (an orphan). The period is never converted or guessed: exactly four ASCII digits, as
 * the import writes it (`YEAR.toString()`).
 */
export function getInvalidPeriodRefusal(upload: GlassUploads): Maybe<string> {
    return typeof upload.period === "string" && /^\d{4}$/.test(upload.period)
        ? undefined
        : "its period is not a four-digit year";
}

/** The result of a deletion that had nothing to remove from DHIS2. */
export function nothingToDelete(): ImportSummary {
    return {
        status: "SUCCESS",
        importCount: { ignored: 0, imported: 0, deleted: 0, updated: 0, total: 0 },
        nonBlockingErrors: [],
        blockingErrors: [],
    };
}

/** The confirm-after-delete lookup must not answer with records that were not asked about. */
export function onlyRequestedIds(requested: Id[], returned: Id[]): FutureData<Id[]> {
    const requestedIds = new Set(requested);
    const unrequested = returned.filter(id => !requestedIds.has(id)).length;
    return unrequested === 0
        ? Future.success(returned)
        : Future.error(`DHIS2 returned ${unrequested} records that were not requested`);
}

/** The result of a refused deletion: an ERROR summary, nothing deleted, no deleted flag set. */
export function refuseDeletion(uploadId: Id, reason: string): FutureData<ImportSummary> {
    consoleLogger.error(`Deletion of upload ${uploadId} refused, nothing deleted: ${reason}`);
    return Future.success({
        status: "ERROR",
        importCount: { ignored: 0, imported: 0, deleted: 0, updated: 0, total: 0 },
        nonBlockingErrors: [],
        blockingErrors: [{ error: `Nothing was deleted: ${reason}.`, count: 1 }],
    });
}

/**
 * `needsReview`: the saved list is unusable, or empty where an empty list is not proof of "nothing to delete" (see
 * savedIdList.ts). The caller turns it into the needs-review summary. `refusal`: a scope breach.
 */
export type CheckedEventIds =
    | { ids: Id[]; refusal?: undefined; needsReview?: undefined }
    | { ids?: undefined; refusal: string; needsReview?: undefined }
    | { ids?: undefined; refusal?: undefined; needsReview: string };

/**
 * The ids of an upload's event list that exist, once checked: the list is a list of ids, and every event DHIS2 returns
 * was asked for and is in one of `orgUnits` (the upload's tree) and of the given program. An unreadable answer is an
 * error, never "none exist". An unusable list, and an empty one when `emptyListNeedsReview`, need review (owner decision
 * M3). Nothing is deleted here: the caller deletes the returned ids only, after all its lists are checked.
 */
export function getCheckedEventIds(
    listFileId: Id,
    programId: Id,
    orgUnits: Id[],
    repositories: { glassDocumentsRepository: GlassDocumentsRepository; trackerRepository: TrackerRepository },
    emptyListNeedsReview: boolean
): FutureData<CheckedEventIds> {
    return repositories.glassDocumentsRepository
        .download(listFileId)
        .flatMap(blob => getStringFromFileBlob(blob))
        .flatMap((text): FutureData<CheckedEventIds> => {
            const savedList = parseSavedIdList(text);
            if (savedList.kind === "unusable") return Future.success({ needsReview: savedList.reason });
            if (savedList.kind === "empty") {
                return Future.success(emptyListNeedsReview ? { needsReview: "the saved list is empty" } : { ids: [] });
            }
            const requested = savedList.ids;

            return repositories.trackerRepository.getExistingEvents(requested, programId).map(found => {
                const refusal = getOutOfScopeRefusal(
                    requested,
                    found.map(({ event, orgUnit, program }) => ({ id: event, orgUnit, program })),
                    { orgUnits, program: programId }
                );
                return refusal ? { refusal } : { ids: found.map(({ event }) => event) };
            });
        });
}
