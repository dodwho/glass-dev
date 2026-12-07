import { UseCase } from "../UseCase";
import { Maybe } from "../../utils/ts-utils";
import { Future, FutureData } from "../entities/Future";
import { Id } from "../entities/Ref";
import { GlassAsyncUploadsRepository } from "../repositories/GlassAsyncUploadsRepository";
import { GlassUploadsRepository } from "../repositories/GlassUploadsRepository";

const MAX_SAVE_ATTEMPTS = 3;
const CHECK_AFTER_SAVE_MS = 2000;

export const UPLOAD_NOT_QUEUED_ERROR = "The upload was not queued. Please press Continue again.";

const LOG_PREFIX = "[async-uploads enqueue guard]";

export class SetAsyncUploadsUseCase implements UseCase {
    constructor(
        private repositories: {
            glassAsyncUploadsRepository: GlassAsyncUploadsRepository;
            glassUploadsRepository: GlassUploadsRepository;
        },
        private checkAfterSaveMs = CHECK_AFTER_SAVE_MS
    ) {}

    public execute(primaryUploadId: Maybe<Id>, secondaryUploadId: Maybe<Id>): FutureData<void> {
        return this.saveAndConfirm(primaryUploadId, secondaryUploadId, 1);
    }

    /**
     * Defence in depth, not an atomic write. The queue is one DataStore value that every writer (other browsers, the
     * upload server) reads whole and writes whole, so a save made at the same moment can be overwritten and the
     * caller still gets a success. Re-read after a pause and save again if the entry is gone, at most
     * MAX_SAVE_ATTEMPTS times. An overwriting write that lands after the re-read is still not detected.
     * The save appends only if the id is not queued yet, so repeating it never gives two entries.
     */
    private saveAndConfirm(
        primaryUploadId: Maybe<Id>,
        secondaryUploadId: Maybe<Id>,
        attempt: number
    ): FutureData<void> {
        const { glassAsyncUploadsRepository } = this.repositories;
        const uploadId = primaryUploadId || secondaryUploadId || "";

        return glassAsyncUploadsRepository
            .setAsyncUploadById(primaryUploadId, secondaryUploadId)
            .flatMap(() => Future.fromPromise(new Promise<void>(resolve => setTimeout(resolve, this.checkAfterSaveMs))))
            .flatMap(() => glassAsyncUploadsRepository.getAsyncUploads())
            .flatMap(queue => {
                if (queue.some(queued => queued.uploadId === uploadId)) return Future.success<void, string>(undefined);

                const isLastAttempt = attempt >= MAX_SAVE_ATTEMPTS;
                // Only the upload id and counts: no file name, no file content, no user data.
                console.warn(
                    `${LOG_PREFIX} READBACK_MISSING uploadId=${uploadId} attempt=${attempt}/${MAX_SAVE_ATTEMPTS} ` +
                        `queueSize=${queue.length} action=${isLastAttempt ? "GIVE_UP" : "RETRY"}`
                );

                return isLastAttempt
                    ? Future.error<string, void>(UPLOAD_NOT_QUEUED_ERROR)
                    : this.saveAndConfirm(primaryUploadId, secondaryUploadId, attempt + 1);
            });
    }
}
