import { UseCase } from "../UseCase";
import { Future, FutureData } from "../entities/Future";
import { GlassAsyncDeletion, splitByDeletionRequest } from "../entities/GlassAsyncDeletions";
import { GlassUploads } from "../entities/GlassUploads";
import { GlassAsyncDeletionsRepository } from "../repositories/GlassAsyncDeletionsRepository";
import { GlassUploadsRepository } from "../repositories/GlassUploadsRepository";

export type RequestedAsyncDeletions = {
    /** Queue entries the server may process: their upload has a deletion request, or was not found. */
    asyncUploadsToDelete: GlassAsyncDeletion[];
    /** The queued uploads that carry a deletion request. */
    queuedUploads: GlassUploads[];
    /** Uploads queued with no deletion request: removed from the queue, the upload itself is left untouched. */
    refusedUploads: GlassUploads[];
};

/** Reads the deletion queue and removes from it every entry whose upload has no recorded deletion request. */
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
            if (!queue || queue.length === 0) {
                return Future.success({ asyncUploadsToDelete: [], queuedUploads: [], refusedUploads: [] });
            }

            return glassUploadsRepository.getByIds(queue.map(entry => entry.uploadId)).flatMap(uploads => {
                const { requested, unrequested } = splitByDeletionRequest(queue, uploads);
                const result = {
                    asyncUploadsToDelete: requested,
                    queuedUploads: uploads.filter(upload => upload.deletionRequest),
                    refusedUploads: unrequested,
                };
                if (unrequested.length === 0) return Future.success(result);

                return glassAsyncDeletionsRepository
                    .removeAsyncDeletions(unrequested.map(upload => upload.id))
                    .map(() => result);
            });
        });
    }
}
