import _ from "lodash";
import { AsyncUploadProgress } from "../../../entities/AsyncUploadProgress";
import { Future, FutureData } from "../../../entities/Future";
import { Id } from "../../../entities/Ref";
import { AsyncUploadProgressRepository } from "../../../repositories/AsyncUploadProgressRepository";
import { GlassUploadsRepository } from "../../../repositories/GlassUploadsRepository";
import { GlassUploads } from "../../../entities/GlassUploads";
import {
    AMR_FUNGAL_MODULE_ID,
    AMR_GLASS_AMR_TET_PATIENT,
    AMR_INDIVIDUAL_MODULE_ID,
} from "../../../entities/GlassMetadataReferences";
import { TrackerRepository } from "../../../repositories/TrackerRepository";
import consoleLogger from "../../../../utils/consoleLogger";
import { deleteTrackedEntities } from "./deleteTrackerData";

/**
 * Removes every tracked entity a failed or interrupted async upload may have created, then its progress
 * record. Only ids the upload recorded before sending them are considered, and only those that exist in the
 * upload's org unit are deleted. If a recorded id exists anywhere else nothing is deleted and the record is
 * kept, since that can only mean something unexpected happened and must be looked at by a person.
 * Safe to run again after a partial failure: each id list is re-read from DHIS2 before deleting.
 *
 * Any logged-in user may be able to write a progress record, so country and tracked entity type come from the
 * upload record, never from the progress record: a record that disagrees with its upload, or whose upload does not
 * exist or is of a module that creates no tracked entities, deletes nothing.
 */
export function undoAsyncUploadImport(
    progress: AsyncUploadProgress,
    repositories: {
        asyncUploadProgressRepository: AsyncUploadProgressRepository;
        trackerRepository: TrackerRepository;
        glassUploadsRepository: GlassUploadsRepository;
    }
): FutureData<void> {
    const { asyncUploadProgressRepository, glassUploadsRepository } = repositories;
    const stopped = <D>(reason: string) =>
        Future.error<string, D>(`Undo of upload ${progress.uploadId} stopped without deleting: ${reason}`);
    consoleLogger.debug(`Undoing import of upload ${progress.uploadId} (${progress.savedIdChunks} id lists)`);

    return glassUploadsRepository
        .getById(progress.uploadId)
        .flatMapError(error => stopped<GlassUploads>(`its upload record could not be read (${error})`))
        .flatMap(upload => {
            const refusal = getRefusal(progress, upload);
            return refusal ? stopped<Target>(refusal) : Future.success<Target, string>(getTarget(upload));
        })
        .flatMap(target =>
            Future.sequential(
                _.range(progress.savedIdChunks).map(chunkIndex =>
                    asyncUploadProgressRepository
                        .getTrackedEntityIds(progress.uploadId, chunkIndex)
                        .flatMap(ids =>
                            deleteRecordedTrackedEntities(
                                progress.uploadId,
                                target,
                                ids,
                                repositories.trackerRepository
                            )
                        )
                        .flatMap(() =>
                            asyncUploadProgressRepository.save({ ...progress, heartbeatAt: new Date().toISOString() })
                        )
                )
            )
        )
        .flatMap(() => asyncUploadProgressRepository.remove(progress))
        .map(() => consoleLogger.debug(`Undo of upload ${progress.uploadId} complete: no records left`));
}

type Target = { orgUnit: Id; trackedEntityType: Id };

/** Modules whose async upload creates tracked entities, all of the patient type. */
const MODULES_WITH_ASYNC_TRACKED_ENTITIES = [AMR_INDIVIDUAL_MODULE_ID, AMR_FUNGAL_MODULE_ID];

function getRefusal(progress: AsyncUploadProgress, upload: GlassUploads): string | undefined {
    if (!MODULES_WITH_ASYNC_TRACKED_ENTITIES.includes(upload.module)) {
        return `its upload is of module ${upload.module}, which creates no tracked entities`;
    } else if (progress.orgUnit !== upload.orgUnit) {
        return `the progress record names org unit ${progress.orgUnit}, its upload ${upload.orgUnit}`;
    } else if (progress.trackedEntityType !== AMR_GLASS_AMR_TET_PATIENT) {
        return `the progress record names tracked entity type ${progress.trackedEntityType}`;
    }
}

function getTarget(upload: GlassUploads): Target {
    return { orgUnit: upload.orgUnit, trackedEntityType: AMR_GLASS_AMR_TET_PATIENT };
}

function deleteRecordedTrackedEntities(
    uploadId: Id,
    target: Target,
    recordedIds: Id[],
    trackerRepository: TrackerRepository
): FutureData<void> {
    const recorded = new Set(recordedIds);
    const { orgUnit, trackedEntityType } = target;

    return trackerRepository.getExistingTrackedEntities(recordedIds, trackedEntityType).flatMap(existing => {
        const foreign = existing.filter(
            ({ trackedEntity, orgUnit: foundOrgUnit }) => !recorded.has(trackedEntity) || foundOrgUnit !== orgUnit
        );
        if (foreign.length > 0) {
            return Future.error<string, void>(
                `Undo of upload ${uploadId} stopped without deleting: ${foreign.length} recorded tracked ` +
                    `entities are not in org unit ${orgUnit} (e.g. ${foreign[0]?.trackedEntity})`
            );
        }

        return deleteTrackedEntities(
            existing.map(({ trackedEntity }) => trackedEntity),
            { orgUnit, trackedEntityType },
            // Every recorded id, not only those found above: one whose import was still committing must not be missed.
            () =>
                trackerRepository
                    .getExistingTrackedEntities(recordedIds, trackedEntityType)
                    .map(found => _.map(found, "trackedEntity")),
            trackerRepository
        ).flatMap(({ remaining, failures }) =>
            remaining.length === 0
                ? Future.success<void, string>(undefined)
                : Future.error<string, void>(
                      `Undo of upload ${uploadId}: ${remaining.length} tracked entities still exist after deleting` +
                          (failures.length > 0 ? ` (${failures.length} requests failed, e.g. ${failures[0]})` : "")
                  )
        );
    });
}
