import { UseCase } from "../UseCase";
import { Future, FutureData } from "../entities/Future";
import { GlassAsyncDeletion, splitByDeletionRequest } from "../entities/GlassAsyncDeletions";
import { GlassUploads } from "../entities/GlassUploads";
import { isValidId } from "../entities/Ref";
import { GlassAsyncDeletionsRepository } from "../repositories/GlassAsyncDeletionsRepository";
import { GlassUploadsRepository } from "../repositories/GlassUploadsRepository";

export type RequestedAsyncDeletions = {
    /** Queue entries the server may process: their upload has a deletion request, or was not found. */
    asyncUploadsToDelete: GlassAsyncDeletion[];
    /** The queued uploads that carry a deletion request. */
    queuedUploads: GlassUploads[];
    /** Uploads queued with no deletion request: removed from the queue, the upload itself is left untouched. */
    refusedUploads: GlassUploads[];
    /**
     * Uploads whose deletion was already closed (errorAsyncDeleting: refused or out of attempts): removed from the
     * queue and left untouched. Their old request is kept as a record, never run again by a new queue entry.
     */
    closedUploads: GlassUploads[];
    /** Entries whose id is not a DHIS2 uid: removed from the queue, as one would make every read of uploads fail. */
    malformedEntries: GlassAsyncDeletion[];
};

/**
 * Reads the deletion queue and removes from it every entry whose upload has no recorded deletion request or a closed
 * deletion, and every entry whose id is not a valid uid (any logged-in user can write the queue).
 */
export class GetRequestedAsyncDeletionsUseCase implements UseCase {
    constructor(
        private repositories: {
            glassAsyncDeletionsRepository: GlassAsyncDeletionsRepository;
            glassUploadsRepository: GlassUploadsRepository;
        }
    ) {}

    public execute(): FutureData<RequestedAsyncDeletions> {
        const { glassAsyncDeletionsRepository, glassUploadsRepository } = this.repositories;

        return glassAsyncDeletionsRepository.getAsyncDeletions().flatMap(queue => {
            const validQueue = (queue ?? []).filter(entry => isValidId(entry.uploadId));
            const malformedEntries = (queue ?? []).filter(entry => !isValidId(entry.uploadId));

            const uploadsFuture: FutureData<GlassUploads[]> =
                validQueue.length > 0
                    ? glassUploadsRepository.getByIds(validQueue.map(entry => entry.uploadId))
                    : Future.success([]);

            return uploadsFuture.flatMap(uploads => {
                const { requested, unrequested } = splitByDeletionRequest(validQueue, uploads);
                const closedUploads = uploads.filter(upload => upload.deletionRequest && upload.errorAsyncDeleting);
                const closedIds = new Set(closedUploads.map(upload => upload.id));
                const result = {
                    asyncUploadsToDelete: requested.filter(entry => !closedIds.has(entry.uploadId)),
                    queuedUploads: uploads.filter(upload => upload.deletionRequest && !closedIds.has(upload.id)),
                    refusedUploads: unrequested,
                    closedUploads,
                    malformedEntries,
                };
                const idsToRemove = [
                    ...malformedEntries.map(entry => entry.uploadId),
                    ...unrequested.map(upload => upload.id),
                    ...closedIds,
                ];
                if (idsToRemove.length === 0) return Future.success(result);

                return glassAsyncDeletionsRepository.removeAsyncDeletions(idsToRemove).map(() => result);
            });
        });
    }
}
