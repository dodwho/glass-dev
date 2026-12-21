import { UseCase } from "../UseCase";
import { Future, FutureData } from "../entities/Future";
import { GlassUploads } from "../entities/GlassUploads";
import { Id } from "../entities/Ref";
import { GlassAsyncDeletionsRepository } from "../repositories/GlassAsyncDeletionsRepository";
import { GlassUploadsRepository } from "../repositories/GlassUploadsRepository";
import { Maybe } from "../../utils/ts-utils";
import { UploadDeleted } from "./DeleteDocumentInfoByUploadIdUseCase";

/**
 * skipped: the entry was no longer PENDING when re-read (another run has it).
 * dropped: the entry was removed and nothing was deleted (no such upload, or a deleted upload with no deletion request).
 * finished: the documents of the deleted upload are gone and the entry was removed (queueNotRemoved: it could not be).
 * retry: the entry is kept and one attempt was counted.
 * kept: the entry is kept untouched (the upload could not be read); the next run reads it again.
 */
export type FinishDeletedUploadResult =
    | { kind: "skipped" }
    | { kind: "dropped"; reason: string }
    | { kind: "finished"; statusWarning: Maybe<string>; queueNotRemoved?: string }
    | { kind: "retry"; reason: string }
    | { kind: "kept"; reason: string };

type UploadRead = { upload: Maybe<GlassUploads> } | { readError: string };

type FinishOutcome = { deleted: UploadDeleted } | { error: string };

/**
 * A pending deletion queue entry whose upload the queue read did not return: that read finds live uploads only. A run
 * deletes the upload record before its documents, so a run that failed on a document leaves a deleted record, documents
 * still stored, and this entry as the only thing that still knows the upload. The entry used to be dropped here, which
 * left those documents for good. The upload is now read again including deleted ones:
 * - not found at all: the entry is dropped, there is nothing to delete;
 * - deleted, with the deletion request recorded before the first run: its documents are deleted (finishDeletion, the
 *   shared record-and-documents delete: it skips the deleted record and counts a document already gone as deleted),
 *   then the entry is removed. A failure keeps the entry and counts one attempt, so after the last attempt the run's
 *   sweep of exhausted entries closes it with an ERROR line;
 * - deleted, without a deletion request: dropped, nothing deleted (as for a live upload without one);
 * - live: the queue read missed it; one attempt is counted and the entry kept.
 *
 * Nothing here deletes data or reads the queue entry's own fields: the documents are those named on the upload record,
 * in the upload's own country, and only an upload already deleted by the app is finished.
 */
export class FinishDeletedUploadUseCase implements UseCase {
    constructor(
        private repositories: {
            glassAsyncDeletionsRepository: GlassAsyncDeletionsRepository;
            glassUploadsRepository: GlassUploadsRepository;
        },
        private finishDeletion: (upload: GlassUploads) => FutureData<UploadDeleted>
    ) {}

    public execute(uploadId: Id): FutureData<FinishDeletedUploadResult> {
        const { glassUploadsRepository } = this.repositories;

        return glassUploadsRepository
            .getByIdIncludingDeleted(uploadId)
            .map((upload): UploadRead => ({ upload }))
            .flatMapError(error => Future.success<UploadRead, string>({ readError: String(error) }))
            .flatMap(read => {
                if ("readError" in read) {
                    return result({ kind: "kept", reason: `the upload could not be read: ${read.readError}` });
                }
                const { upload } = read;
                if (!upload) return this.drop(uploadId, "no upload with this id exists in DHIS2");
                if (!upload.deleted) {
                    return this.countAttempt(uploadId, "the upload exists but the queue read did not return it");
                }
                if (!upload.deletionRequest) {
                    return this.drop(uploadId, "the upload is deleted but carries no recorded deletion request");
                }
                return this.finish(upload);
            });
    }

    private finish(upload: GlassUploads): FutureData<FinishDeletedUploadResult> {
        const { glassAsyncDeletionsRepository } = this.repositories;

        return glassAsyncDeletionsRepository.getById(upload.id).flatMap(entry => {
            if (entry?.status !== "PENDING") return result({ kind: "skipped" });

            return glassAsyncDeletionsRepository.setStatus([upload.id], "DELETING").flatMap(() =>
                this.finishDeletion(upload)
                    .map((deleted): FinishOutcome => ({ deleted }))
                    .flatMapError(error => Future.success<FinishOutcome, string>({ error: String(error) }))
                    .flatMap(outcome => {
                        if ("error" in outcome) {
                            return this.countAttempt(
                                upload.id,
                                `its record is deleted but its documents could not be deleted: ${outcome.error}`
                            );
                        }
                        const { statusWarning } = outcome.deleted;
                        return glassAsyncDeletionsRepository
                            .removeAsyncDeletions([upload.id])
                            .map((): FinishDeletedUploadResult => ({ kind: "finished", statusWarning }))
                            .flatMapError(error =>
                                result({
                                    kind: "finished",
                                    statusWarning,
                                    queueNotRemoved: `the queue entry of ${upload.id} could not be removed (${error})`,
                                })
                            );
                    })
            );
        });
    }

    private drop(uploadId: Id, reason: string): FutureData<FinishDeletedUploadResult> {
        return this.repositories.glassAsyncDeletionsRepository
            .removeAsyncDeletions([uploadId])
            .map((): FinishDeletedUploadResult => ({ kind: "dropped", reason }));
    }

    private countAttempt(uploadId: Id, reason: string): FutureData<FinishDeletedUploadResult> {
        return this.repositories.glassAsyncDeletionsRepository
            .incrementAsyncDeletionAttemptsAndResetStatus(uploadId)
            .map((): FinishDeletedUploadResult => ({ kind: "retry", reason }));
    }
}

function result(value: FinishDeletedUploadResult): FutureData<FinishDeletedUploadResult> {
    return Future.success(value);
}
