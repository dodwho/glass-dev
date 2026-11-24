import { UseCase } from "../UseCase";
import { Future, FutureData } from "../entities/Future";
import { Id } from "../entities/Ref";
import { GlassDataSubmissionsRepository } from "../repositories/GlassDataSubmissionRepository";
import { GlassUploadsRepository } from "../repositories/GlassUploadsRepository";
import { ensureEditMode } from "./ensureEditMode";

/**
 * The app's "Complete" of an upload: refused, with nothing written, unless the upload's own submission is in edit
 * mode. Servers and scripts set upload statuses through SetUploadStatusUseCase, which has no such check.
 */
export class CompleteUploadInEditModeUseCase implements UseCase {
    constructor(
        private glassUploadsRepository: GlassUploadsRepository,
        private glassDataSubmissionRepository: GlassDataSubmissionsRepository
    ) {}

    public execute(uploadId: Id): FutureData<void> {
        return this.glassUploadsRepository.getByIds([uploadId]).flatMap(uploads => {
            const upload = uploads.find(upload => upload.id === uploadId);
            if (!upload) return Future.error(`Complete refused: upload ${uploadId} not found`);

            return ensureEditMode(this.glassDataSubmissionRepository, [upload], "Complete").flatMap(() =>
                this.glassUploadsRepository.setStatus(uploadId, "COMPLETED")
            );
        });
    }
}
