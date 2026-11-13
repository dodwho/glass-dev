import { UseCase } from "../UseCase";
import { Future, FutureData } from "../entities/Future";
import { Id } from "../entities/Ref";
import { GlassAsyncDeletionsRepository } from "../repositories/GlassAsyncDeletionsRepository";
import { GlassAsyncUploadsRepository } from "../repositories/GlassAsyncUploadsRepository";
import { GlassUploadsRepository } from "../repositories/GlassUploadsRepository";

const MAX_SAVE_ATTEMPTS = 3;
const CHECK_AFTER_SAVE_MS = 2000;

export const DELETION_NOT_RECORDED_ERROR = "The deletion request was not recorded. Please try again.";

export class SetToAsyncDeletionsUseCase implements UseCase {
    constructor(
        private repositories: {
            glassAsyncDeletionsRepository: GlassAsyncDeletionsRepository;
            glassAsyncUploadsRepository: GlassAsyncUploadsRepository;
            glassUploadsRepository: GlassUploadsRepository;
        },
        private checkAfterSaveMs = CHECK_AFTER_SAVE_MS
    ) {}

    public execute(uploadIdToDelete: Id): FutureData<void> {
        return this.repositories.glassAsyncUploadsRepository.getAsyncUploads().flatMap(asyncUploads => {
            const isUploadInAsyncUploads = asyncUploads.find(upload => upload.uploadId === uploadIdToDelete);

            if (isUploadInAsyncUploads) {
                return this.repositories.glassAsyncUploadsRepository
                    .removeAsyncUploadById(uploadIdToDelete)
                    .flatMap(() => this.saveAndConfirm(uploadIdToDelete, MAX_SAVE_ATTEMPTS));
            } else {
                return this.saveAndConfirm(uploadIdToDelete, MAX_SAVE_ATTEMPTS);
            }
        });
    }

    /**
     * The queue is one DataStore value that the deletion server also rewrites (status, signs of life), so a
     * request saved at the same moment can be overwritten. Re-read after a pause and save again if it is gone.
     */
    private saveAndConfirm(uploadId: Id, attemptsLeft: number): FutureData<void> {
        const { glassAsyncDeletionsRepository } = this.repositories;

        return glassAsyncDeletionsRepository
            .setToAsyncDeletions(uploadId)
            .flatMap(() => Future.fromPromise(new Promise<void>(resolve => setTimeout(resolve, this.checkAfterSaveMs))))
            .flatMap(() => glassAsyncDeletionsRepository.getById(uploadId))
            .flatMap(saved => {
                if (saved) return Future.success<void, string>(undefined);
                if (attemptsLeft > 1) return this.saveAndConfirm(uploadId, attemptsLeft - 1);
                return Future.error<string, void>(DELETION_NOT_RECORDED_ERROR);
            });
    }
}
