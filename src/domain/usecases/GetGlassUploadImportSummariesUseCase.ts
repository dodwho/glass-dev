import { UseCase } from "../UseCase";
import { FutureData } from "../entities/Future";
import { Id } from "../entities/Ref";
import { GlassUploadsRepository, UploadImportSummaries } from "../repositories/GlassUploadsRepository";

/** The import summaries of one upload, read when its row is opened (lists and by-id reads do not download them). */
export class GetGlassUploadImportSummariesUseCase implements UseCase {
    constructor(private glassUploadsRepository: GlassUploadsRepository) {}

    public execute(uploadId: Id): FutureData<UploadImportSummaries> {
        return this.glassUploadsRepository.getImportSummaries(uploadId);
    }
}
