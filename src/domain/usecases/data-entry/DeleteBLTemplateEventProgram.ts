import { EventsRepository } from "../../repositories/EventsRepository";
import { ImportSummary, joinAllImportSummaries } from "../../entities/data-entry/ImportSummary";
import { Future, FutureData } from "../../entities/Future";
import { ExcelRepository } from "../../repositories/ExcelRepository";
import { GlassDocumentsRepository } from "../../repositories/GlassDocumentsRepository";
import { MetadataRepository } from "../../repositories/MetadataRepository";
import { InstanceRepository } from "../../repositories/InstanceRepository";
import { GlassUploads } from "../../entities/GlassUploads";
import { GlassUploadsRepository } from "../../repositories/GlassUploadsRepository";
import { Id } from "../../entities/Ref";
import { TrackerRepository } from "../../repositories/TrackerRepository";
import { Maybe } from "../../../utils/ts-utils";
import consoleLogger from "../../../utils/consoleLogger";
import { deleteEvents, getDeleteImportSummary } from "./utils/deleteTrackerData";
import {
    CheckedEventIds,
    getCheckedEventIds,
    getUploadOrgUnitTree,
    onlyRequestedIds,
    refuseDeletion,
} from "./utils/scopeGuard";
import { getNeedsReviewImportSummary, mayHoldImportedRecords } from "./utils/savedIdList";

type CheckedLists = { events: CheckedEventIds; calculatedEvents: CheckedEventIds };

// NOTICE: code adapted for node environment from ImportBLTemplateEventProgram.ts (only DELETE)
export class DeleteBLTemplateEventProgram {
    constructor(
        // Unused since the 1.6.45 faster event deletes (cleanup list)
        private excelRepository: ExcelRepository,
        // Unused since the 1.6.45 faster event deletes (cleanup list)
        private instanceRepository: InstanceRepository,
        private glassDocumentsRepository: GlassDocumentsRepository,
        // Unused since the 1.6.45 parallel deletes (cleanup list)
        private dhis2EventsDefaultRepository: EventsRepository,
        private metadataRepository: MetadataRepository,
        private glassUploadsRepository: GlassUploadsRepository,
        private trackerRepository: TrackerRepository
    ) {}

    public delete(params: {
        /** Unused since the 1.6.45 faster event deletes (cleanup list) */
        arrayBuffer: ArrayBuffer;
        programId: string;
        upload: GlassUploads;
        /** Unused since the 1.6.45 parallel deletes (cleanup list) */
        asyncDeleteChunkSize?: number;
        calculatedProgramId?: Id;
    }): FutureData<ImportSummary> {
        const { programId, upload, calculatedProgramId } = params;

        // The events to delete are the ids saved when the file was imported: the file itself is not read.
        // Both lists are checked before anything is deleted: one list out of scope refuses the whole job.
        return this.buildEventsPayload(upload, programId, calculatedProgramId).flatMap(
            ({ events: checkedEvents, calculatedEvents: checkedCalculatedEvents }) => {
                const refusal = checkedEvents.refusal ?? checkedCalculatedEvents.refusal;
                if (refusal !== undefined) return refuseDeletion(upload.id, refusal);
                // Built here, only when returned, so the needs-review log line is written only for a real needs-review.
                const needsReview = checkedEvents.needsReview ?? checkedCalculatedEvents.needsReview;
                if (needsReview !== undefined) return Future.success(getNeedsReviewImportSummary(upload, needsReview));

                const events = checkedEvents.ids ?? [];
                const calculatedEvents = checkedCalculatedEvents.ids ?? [];
                consoleLogger.debug(
                    `Deleting ${events.length} events for upload ${upload.id}${
                        calculatedProgramId ? ` and ${calculatedEvents.length} calculated events` : ""
                    }.`
                );
                return this.deleteAllDataEvents(upload.id, events, programId).flatMap(importSummary => {
                    if (importSummary.status !== "SUCCESS") {
                        consoleLogger.error(`Some events for upload ${upload.id} could not be deleted.`);
                        return Future.success(importSummary);
                    }

                    consoleLogger.debug(`All events for upload ${upload.id} deleted successfully.`);
                    return this.deleteAllCalculatedEvents(upload.id, calculatedEvents, calculatedProgramId).map(
                        importSummaryCalculatedEvents =>
                            joinAllImportSummaries([importSummary, importSummaryCalculatedEvents])
                    );
                });
            }
        );
    }

    private deleteAllDataEvents(uploadId: Id, events: Id[], programId: Id): FutureData<ImportSummary> {
        if (!events.length) {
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
            return this.glassUploadsRepository.setEventListDataDeleted(uploadId).flatMap(() => {
                return Future.success(summary);
            });
        }

        return this.deleteAllEvents(events, programId).flatMap(importSummary => {
            if (importSummary.status === "SUCCESS") {
                consoleLogger.debug(`All events to DELETE for upload ${uploadId} processed successfully.`);
                return this.glassUploadsRepository.setEventListDataDeleted(uploadId).flatMap(() => {
                    return Future.success(importSummary);
                });
            } else {
                consoleLogger.error(`Some events for upload ${uploadId} could not be deleted.`);
                return Future.success(importSummary);
            }
        });
    }

    private deleteAllCalculatedEvents(
        uploadId: Id,
        calculatedEvents: Id[],
        calculatedProgramId: Maybe<Id>
    ): FutureData<ImportSummary> {
        if (!calculatedEvents.length || !calculatedProgramId) {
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
            return this.glassUploadsRepository.setCalculatedEventListDataDeleted(uploadId).flatMap(() => {
                return Future.success(summary);
            });
        }

        return this.deleteAllEvents(calculatedEvents, calculatedProgramId).flatMap(importSummary => {
            if (importSummary.status === "SUCCESS") {
                consoleLogger.debug(`All calculated events to DELETE for upload ${uploadId} processed successfully.`);
                return this.glassUploadsRepository.setCalculatedEventListDataDeleted(uploadId).flatMap(() => {
                    return Future.success(importSummary);
                });
            } else {
                consoleLogger.error(`Some calculated events for upload ${uploadId} could not be deleted.`);
                return Future.success(importSummary);
            }
        });
    }

    private deleteAllEvents(eventIds: Id[], programId: Id): FutureData<ImportSummary> {
        return deleteEvents(
            eventIds,
            ids =>
                this.trackerRepository.getExistingEvents(ids, programId).flatMap(found =>
                    onlyRequestedIds(
                        ids,
                        found.map(({ event }) => event)
                    )
                ),
            this.trackerRepository
        ).map(getDeleteImportSummary);
    }

    private buildEventsPayload(
        upload: GlassUploads,
        programId: Id,
        calculatedProgramId?: Id
    ): FutureData<CheckedLists> {
        const { eventListFileId, eventListDataDeleted, calculatedEventListFileId, calculatedEventListDataDeleted } =
            upload;
        const eventList = eventListFileId && !eventListDataDeleted ? eventListFileId : undefined;
        const calculatedEventList =
            calculatedEventListFileId && !calculatedEventListDataDeleted && calculatedProgramId
                ? calculatedEventListFileId
                : undefined;
        const none: CheckedEventIds = { ids: [] };
        // Without a list, "nothing was imported" holds only for an upload known never to have imported (UPLOADED), or once
        // the events were already confirmed deleted. A missing calculated list is normal (the calculation may not have run).
        if (!eventList && !eventListDataDeleted && mayHoldImportedRecords(upload)) {
            return Future.success({
                events: { needsReview: "no list of saved event ids exists" },
                calculatedEvents: none,
            });
        }
        if (!eventList && !calculatedEventList) return Future.success({ events: none, calculatedEvents: none });

        // One tree lookup for both lists
        return getUploadOrgUnitTree(upload, this.metadataRepository).flatMap((tree): FutureData<CheckedLists> => {
            if (tree.refusal !== undefined) {
                return Future.success({ events: { refusal: tree.refusal }, calculatedEvents: none });
            }
            const repositories = {
                glassDocumentsRepository: this.glassDocumentsRepository,
                trackerRepository: this.trackerRepository,
            };
            return Future.joinObj({
                events: eventList
                    ? getCheckedEventIds(eventList, programId, tree.orgUnits, repositories, true)
                    : Future.success(none),
                calculatedEvents:
                    calculatedEventList && calculatedProgramId
                        ? getCheckedEventIds(
                              calculatedEventList,
                              calculatedProgramId,
                              tree.orgUnits,
                              repositories,
                              false
                          )
                        : Future.success(none),
            });
        });
    }
}
