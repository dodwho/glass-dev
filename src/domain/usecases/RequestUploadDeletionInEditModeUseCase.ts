import { UseCase } from "../UseCase";
import { Future, FutureData } from "../entities/Future";
import { GlassDataSubmissionsRepository } from "../repositories/GlassDataSubmissionRepository";
import { GlassUploadsRepository } from "../repositories/GlassUploadsRepository";
import { ensureEditMode } from "./ensureEditMode";
import { RequestUploadDeletionOptions, RequestUploadDeletionUseCase } from "./RequestUploadDeletionUseCase";

/**
 * The app's deletion request (the first write of every delete from the app): refused, with nothing written, unless the
 * submission of every upload, read from the upload itself, is in edit mode. The admin delete scripts use
 * RequestUploadDeletionUseCase directly, because they delete outside edit mode on purpose.
 */
export class RequestUploadDeletionInEditModeUseCase implements UseCase {
    private requestUploadDeletion: RequestUploadDeletionUseCase;

    constructor(
        private glassUploadsRepository: GlassUploadsRepository,
        private glassDataSubmissionRepository: GlassDataSubmissionsRepository
    ) {
        this.requestUploadDeletion = new RequestUploadDeletionUseCase(glassUploadsRepository);
    }

    public execute(options: RequestUploadDeletionOptions): FutureData<void> {
        return this.glassUploadsRepository.getByIds(options.uploadIds).flatMap(uploads => {
            const missing = options.uploadIds.filter(id => !uploads.some(upload => upload.id === id));
            if (missing.length > 0) return Future.error(`Deletion refused: upload ${missing.join(", ")} not found`);

            return ensureEditMode(this.glassDataSubmissionRepository, uploads, "Deletion").flatMap(() =>
                this.requestUploadDeletion.execute(options)
            );
        });
    }
}
