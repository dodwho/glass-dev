import { UseCase } from "../UseCase";
import _ from "lodash";
import { Future, FutureData } from "../entities/Future";
import { getQueuedUploadRefusal } from "../entities/GlassUploads";
import { Id } from "../entities/Ref";
import { GlassAsyncUploadsRepository } from "../repositories/GlassAsyncUploadsRepository";
import { GlassUploadsRepository } from "../repositories/GlassUploadsRepository";
import consoleLogger from "../../utils/consoleLogger";

export class RemoveAsyncUploadsUseCase implements UseCase {
    constructor(
        private repositories: {
            glassAsyncUploadsRepository: GlassAsyncUploadsRepository;
            glassUploadsRepository: GlassUploadsRepository;
        }
    ) {}

    /**
     * Removes the entries from the queue and puts their uploads back to UPLOADED, but only those whose record is waiting
     * to be imported: the queue can be written by any account, so an entry must never reset a finished upload. Returns
     * the ids of the uploads that were reset; the others are left untouched. A SAMPLE upload (in `secondaryUploadIds`)
     * that is IMPORTED may hold values: it is returned without a reset, so the caller marks it as failed and it stays
     * IMPORTED, deletable with its values.
     */
    public execute(uploadIdsToRemove: Id[], secondaryUploadIds: Id[] = []): FutureData<Id[]> {
        return this.repositories.glassAsyncUploadsRepository.removeAsyncUploads(uploadIdsToRemove).flatMap(() => {
            return Future.sequential(
                uploadIdsToRemove.map(uploadId =>
                    this.repositories.glassUploadsRepository.getById(uploadId).flatMap(upload => {
                        const secondary = secondaryUploadIds.includes(uploadId);
                        const refusal = getQueuedUploadRefusal(upload, { secondary });
                        if (refusal) {
                            consoleLogger.error(`Upload ${uploadId} was left as it is: ${refusal}`);
                            return Future.success<Id | undefined, string>(undefined);
                        }
                        if (secondary && upload.status === "IMPORTED") {
                            return Future.success<Id | undefined, string>(uploadId);
                        }
                        return this.repositories.glassUploadsRepository
                            .setStatus(uploadId, "UPLOADED")
                            .map((): Id | undefined => uploadId);
                    })
                )
            ).map(resetIds => _.compact(resetIds));
        });
    }
}
