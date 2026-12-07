import { Future, FutureData } from "../../../entities/Future";
import { ImportStrategy } from "../../../entities/data-entry/DataValuesSaveSummary";
import { ImportSummary } from "../../../entities/data-entry/ImportSummary";
import { GlassDocumentsRepository } from "../../../repositories/GlassDocumentsRepository";
import { MetadataRepository } from "../../../repositories/MetadataRepository";
import { TrackerRepository } from "../../../repositories/TrackerRepository";
import { getStringFromFileBlob } from "./fileToString";
import { Id } from "../../../entities/Ref";
import { GlassUploadsRepository } from "../../../repositories/GlassUploadsRepository";
import { GlassUploads } from "../../../entities/GlassUploads";
import { Maybe } from "../../../../utils/ts-utils";
import { deleteTrackedEntities, getDeleteImportSummary } from "./deleteTrackerData";
import consoleLogger from "../../../../utils/consoleLogger";
import {
    getOutOfScopeRefusal,
    getUploadOrgUnitTree,
    onlyRequestedIds,
    OrgUnitTree,
    parseIdList,
    refuseDeletion,
} from "./scopeGuard";

/**
 * Org unit and program come from one lookup, so they cannot disagree. A record enrolled in any other program is foreign
 * (its delete would remove that enrollment too). A record with no enrollment is refused as well: GLASS creates record
 * and enrollment together, so none visible means deleted separately, hidden from the account or a missing field, and
 * being on the upload's list does not make it the upload's.
 */
function getForeignRecordsRefusal(
    requested: Id[],
    found: { trackedEntity: Id; orgUnit: Id; programs: Id[] }[],
    scope: { orgUnits: Id[]; program: Id }
): Maybe<string> {
    return getOutOfScopeRefusal(
        requested,
        found.map(({ trackedEntity, orgUnit, programs }) => ({
            id: trackedEntity,
            orgUnit,
            program:
                programs.length > 0 && programs.every(program => program === scope.program) ? scope.program : undefined,
        })),
        scope
    );
}

export const downloadIdsAndDeleteTrackedEntitiesUsingFileBlob = (
    upload: GlassUploads,
    _glassModuleName: string, // Unused since the 1.6.45 parallel deletes (cleanup list)
    programId: Id,
    _action: ImportStrategy, // Unused since the 1.6.45 parallel deletes (cleanup list)
    trackedEntityType: string,
    _asyncDeleteChunkSize: Maybe<number>, // Unused since the 1.6.45 parallel deletes (cleanup list)
    repositories: {
        glassDocumentsRepository: GlassDocumentsRepository;
        trackerRepository: TrackerRepository;
        metadataRepository: MetadataRepository;
        glassUploadsRepository: GlassUploadsRepository;
    },
    /** The upload's org unit tree when the caller has read it already (one lookup per job). */
    knownOrgUnitTree?: OrgUnitTree
): FutureData<ImportSummary> => {
    const { id: uploadId, orgUnit: orgUnitId, eventListFileId } = upload;
    if (eventListFileId && !upload.eventListDataDeleted) {
        consoleLogger.debug(`Download document with id ${eventListFileId} to delete tracked entities`);
        return repositories.glassDocumentsRepository.download(eventListFileId).flatMap(fileBlob => {
            return getStringFromFileBlob(fileBlob).flatMap(_trackedEntities => {
                const trackedEntitiesIdList = parseIdList(_trackedEntities);
                if (!trackedEntitiesIdList) {
                    return refuseDeletion(uploadId, "its id list is not a list of ids");
                }
                consoleLogger.debug(
                    `Retrieved ${trackedEntitiesIdList.length} tracked entities to delete for upload ${uploadId}`
                );
                const { trackerRepository } = repositories;
                const orgUnitTree = knownOrgUnitTree
                    ? Future.success<OrgUnitTree, string>(knownOrgUnitTree)
                    : getUploadOrgUnitTree(upload, repositories.metadataRepository);
                return orgUnitTree.flatMap(tree => {
                    if (tree.refusal !== undefined) return refuseDeletion(uploadId, tree.refusal);
                    return trackerRepository
                        .getExistingTrackedEntitiesWithPrograms(trackedEntitiesIdList, trackedEntityType)
                        .flatMap(found => {
                            const refusal = getForeignRecordsRefusal(trackedEntitiesIdList, found, {
                                orgUnits: tree.orgUnits,
                                program: programId,
                            });
                            if (refusal) return refuseDeletion(uploadId, refusal);

                            const existingTrackedEntitiesIds = found.map(({ trackedEntity }) => trackedEntity);
                            consoleLogger.debug(
                                `Found existing tracked entities: ${existingTrackedEntitiesIds.length} to delete for upload ${uploadId}`
                            );
                            if (existingTrackedEntitiesIds.length === 0) {
                                consoleLogger.debug(
                                    `No existing tracked entities found to delete for upload ${uploadId}`
                                );
                                return repositories.glassUploadsRepository
                                    .setEventListDataDeleted(uploadId)
                                    .flatMap(() => {
                                        const summary: ImportSummary = {
                                            status: "SUCCESS",
                                            importCount: {
                                                ignored: 0,
                                                imported: 0,
                                                deleted: 0,
                                                updated: 0,
                                                total: 0,
                                            },
                                            nonBlockingErrors: [],
                                            blockingErrors: [],
                                        };
                                        return Future.success(summary);
                                    });
                            }

                            return deleteTrackedEntities(
                                existingTrackedEntitiesIds,
                                { orgUnit: orgUnitId, trackedEntityType },
                                ids =>
                                    trackerRepository
                                        .getExistingTrackedEntitiesWithPrograms(ids, trackedEntityType)
                                        .flatMap(remaining =>
                                            onlyRequestedIds(
                                                ids,
                                                remaining.map(({ trackedEntity }) => trackedEntity)
                                            )
                                        ),
                                repositories.trackerRepository
                            ).flatMap(result => {
                                const importSummary = getDeleteImportSummary(result);
                                if (importSummary.status !== "SUCCESS") {
                                    consoleLogger.error(
                                        `Errors occurred while deleting tracked entities for upload ${uploadId}`
                                    );
                                    return Future.success(importSummary);
                                }

                                consoleLogger.debug(`Successfully deleted all tracked entities for upload ${uploadId}`);
                                return repositories.glassUploadsRepository
                                    .setEventListDataDeleted(uploadId)
                                    .map(() => importSummary);
                            });
                        });
                });
            });
        });
    } else {
        consoleLogger.debug(`No enrollments were created during import, so no events to delete.`);

        return repositories.glassUploadsRepository.setEventListDataDeleted(uploadId).flatMap(() => {
            const summary: ImportSummary = {
                status: "SUCCESS",
                importCount: {
                    ignored: 0,
                    imported: 0,
                    deleted: 0,
                    updated: 0,
                    total: 0,
                },
                nonBlockingErrors: [],
                blockingErrors: [],
            };
            return Future.success(summary);
        });
    }
};
