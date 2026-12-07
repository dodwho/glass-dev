import { ImportSummary, joinAllImportSummaries } from "../../../entities/data-entry/ImportSummary";
import { Future, FutureData } from "../../../entities/Future";
import { TrackerRepository } from "../../../repositories/TrackerRepository";
import { GlassDocumentsRepository } from "../../../repositories/GlassDocumentsRepository";
import { MetadataRepository } from "../../../repositories/MetadataRepository";
import { AMCSubstanceDataRepository } from "../../../repositories/data-entry/AMCSubstanceDataRepository";
import { downloadIdsAndDeleteTrackedEntitiesUsingFileBlob } from "../utils/downloadIdsAndDeleteTrackedEntities";
import { deleteEvents, getDeleteImportSummary } from "../utils/deleteTrackerData";
import {
    CheckedEventIds,
    getCheckedEventIds,
    getUploadOrgUnitTree,
    onlyRequestedIds,
    OrgUnitTree,
    refuseDeletion,
} from "../utils/scopeGuard";
import { getNeedsReviewImportSummary } from "../utils/savedIdList";
import {
    AMC_PRODUCT_REGISTER_PROGRAM_ID,
    AMR_GLASS_AMC_TET_PRODUCT_REGISTER,
} from "../../../entities/GlassMetadataReferences";
import { GlassUploadsRepository } from "../../../repositories/GlassUploadsRepository";
import { GlassUploads } from "../../../entities/GlassUploads";
import { Id } from "../../../entities/Ref";
import { AMC_CALCULATED_CONSUMPTION_DATA_PROGRAM_ID as AMC_SUBSTANCE_CALCULATED_CONSUMPTION_PROGRAM_ID } from "../../../entities/data-entry/amc/amcProgramIds";
import { Maybe } from "../../../../utils/ts-utils";
import { MODULE_NAMES } from "../../../entities/GlassModule";

// NOTICE: code adapted for node environment from ImportAMCProductLevelData.ts (only DELETE)
export class DeleteAMCProductLevelData {
    constructor(
        private options: {
            trackerRepository: TrackerRepository;
            glassDocumentsRepository: GlassDocumentsRepository;
            metadataRepository: MetadataRepository;
            amcSubstanceDataRepository: AMCSubstanceDataRepository; // Unused since the 1.6.45 parallel deletes (cleanup list)
            glassUploadsRepository: GlassUploadsRepository;
        }
    ) {}

    // The records to delete are the ids saved when the file was imported: the file itself is not read.
    public delete(
        upload: GlassUploads,
        asyncDeleteChunkSize: Maybe<number> // Unused since the 1.6.45 parallel deletes (cleanup list)
    ): FutureData<ImportSummary> {
        const { id: uploadId, calculatedEventListFileId, calculatedEventListDataDeleted } = upload;
        const { glassDocumentsRepository, trackerRepository, metadataRepository } = this.options;

        // The calculated events list is checked first: one list out of scope refuses the whole job, products included.
        // Its tree lookup is passed on to the products, so the job reads the tree once.
        const checkedCalculatedEvents: FutureData<{ calculatedEvents: CheckedEventIds; tree: Maybe<OrgUnitTree> }> =
            calculatedEventListFileId && !calculatedEventListDataDeleted
                ? getUploadOrgUnitTree(upload, metadataRepository).flatMap(tree =>
                      tree.refusal !== undefined
                          ? Future.success<{ calculatedEvents: CheckedEventIds; tree: OrgUnitTree }, string>({
                                calculatedEvents: { refusal: tree.refusal },
                                tree,
                            })
                          : getCheckedEventIds(
                                calculatedEventListFileId,
                                AMC_SUBSTANCE_CALCULATED_CONSUMPTION_PROGRAM_ID,
                                tree.orgUnits,
                                { glassDocumentsRepository, trackerRepository },
                                false
                            ).map(calculatedEvents => ({ calculatedEvents, tree }))
                  )
                : Future.success({ calculatedEvents: { ids: [] }, tree: undefined });

        return checkedCalculatedEvents.flatMap(({ calculatedEvents, tree }) => {
            if (calculatedEvents.refusal !== undefined) return refuseDeletion(uploadId, calculatedEvents.refusal);
            // Only an unusable calculated list: an empty one is accepted (it cannot be told from a calculation that found
            // nothing). Nothing is deleted yet, products included. If an earlier attempt deleted the products, the text says so.
            if (calculatedEvents.needsReview !== undefined) {
                return Future.success(getNeedsReviewImportSummary(upload, calculatedEvents.needsReview));
            }

            return downloadIdsAndDeleteTrackedEntitiesUsingFileBlob(
                upload,
                MODULE_NAMES.AMC,
                AMC_PRODUCT_REGISTER_PROGRAM_ID,
                "DELETE",
                AMR_GLASS_AMC_TET_PRODUCT_REGISTER,
                asyncDeleteChunkSize,
                {
                    glassDocumentsRepository,
                    trackerRepository,
                    metadataRepository,
                    glassUploadsRepository: this.options.glassUploadsRepository,
                },
                tree
            ).flatMap(deleteProductSummary => {
                if (
                    (deleteProductSummary.status === "SUCCESS" || deleteProductSummary.status === "WARNING") &&
                    calculatedEventListFileId &&
                    !calculatedEventListDataDeleted
                ) {
                    return this.deleteCalculatedSubstanceConsumptionData(
                        uploadId,
                        deleteProductSummary,
                        calculatedEvents.ids
                    );
                } else {
                    return Future.success(deleteProductSummary);
                }
            });
        });
    }

    private deleteCalculatedSubstanceConsumptionData(
        uploadId: Id,
        deleteProductSummary: ImportSummary,
        existingEventsIds: Id[]
    ): FutureData<ImportSummary> {
        const { trackerRepository, glassUploadsRepository } = this.options;
        const getExistingIds = (ids: Id[]) =>
            trackerRepository.getExistingEvents(ids, AMC_SUBSTANCE_CALCULATED_CONSUMPTION_PROGRAM_ID).flatMap(found =>
                onlyRequestedIds(
                    ids,
                    found.map(({ event }) => event)
                )
            );

        if (!existingEventsIds.length) {
            return glassUploadsRepository.setCalculatedEventListDataDeleted(uploadId).map(() => deleteProductSummary);
        }

        return deleteEvents(existingEventsIds, getExistingIds, trackerRepository).flatMap(result => {
            const deleteCalculatedSummary = getDeleteImportSummary(result);
            const mergedSummary = joinAllImportSummaries([deleteProductSummary, deleteCalculatedSummary]);

            return deleteCalculatedSummary.status === "SUCCESS"
                ? glassUploadsRepository.setCalculatedEventListDataDeleted(uploadId).map(() => mergedSummary)
                : Future.success(mergedSummary);
        });
    }
}
