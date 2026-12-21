import { UseCase } from "../UseCase";
import { Future, FutureData } from "../entities/Future";
import {
    DataSubmissionStatusTypes,
    GlassDataSubmission,
    pickDataSubmission,
    StatusChangedBy,
    statusChangeFailureOf,
} from "../entities/GlassDataSubmission";
import { GlassUploads } from "../entities/GlassUploads";
import { GlassDataSubmissionsRepository } from "../repositories/GlassDataSubmissionRepository";
import { GlassDocumentsRepository } from "../repositories/GlassDocumentsRepository";
import { GlassModuleRepository } from "../repositories/GlassModuleRepository";
import { GlassUploadsRepository } from "../repositories/GlassUploadsRepository";
import { InstanceRepository } from "../repositories/InstanceRepository";
import { moduleProperties } from "../utils/ModuleProperties";
import { Maybe } from "../../utils/ts-utils";

/** Editable statuses that claim data is complete; once no completed upload is left they go back to NOT_COMPLETED. */
export const RESET_AFTER_DELETE_FROM: DataSubmissionStatusTypes[] = ["COMPLETE", "REJECTED", "UPDATE_REQUEST_ACCEPTED"];

/**
 * The upload and its documents are deleted. statusWarning: its data submission may still claim completed data, because
 * the status reset failed, could not be confirmed, or was not attempted; it says which, and what to do. Callers show
 * it, never a plain success.
 */
export type UploadDeleted = { statusWarning: Maybe<string> };

type ResetNeeded = { submission: GlassDataSubmission; changedBy: StatusChangedBy } | undefined;

/** The three ends of a failed reset (decision 7 Dec 2026): refused, sent but unconfirmed, or never sent. */
export function resetStatusWarning(upload: GlassUploads, error: string, sent: boolean): string {
    const which = `its data submission (module ${upload.module}, org unit ${upload.orgUnit}, period ${upload.period})`;
    const { kind, reason } = sent ? statusChangeFailureOf(error) : { kind: "NOT_SENT" as const, reason: error };
    switch (kind) {
        case "SENT_REFUSED":
            return `Upload ${upload.id} was deleted. Submission status could not be reset: the reset of ${which} to NOT_COMPLETED was refused (${reason}). If no completed upload is left, set it to NOT_COMPLETED by hand.`;
        case "SENT_UNCONFIRMED":
            return `Upload ${upload.id} was deleted. Submission status reset could not be confirmed. Reload and verify the submission status before taking any further action. Do not repeat the reset until its current state is known. (${which}: ${reason})`;
        case "NOT_SENT":
            return `Upload ${upload.id} was deleted. The submission status reset was NOT attempted, because the current state of ${which} could not be established (${reason}). Nothing was sent. Reload and check its status; if no completed upload is left and it still shows completed data, set it to NOT_COMPLETED by hand.`;
    }
}

/**
 * Starts the error of a delete that removed the upload record but not all of its documents. The upload no longer
 * appears in any list, so only a caller that keeps its id can finish the documents (this use case again: it skips the
 * record and treats a document already gone as deleted).
 */
export const UPLOAD_DELETED_FILES_LEFT = "UPLOAD DELETED, FILES LEFT:";

export function isUploadDeletedFilesLeft(error: unknown): boolean {
    return String(error).startsWith(UPLOAD_DELETED_FILES_LEFT);
}

type FileIds = Pick<GlassUploads, "fileId" | "eventListFileId" | "calculatedEventListFileId">;

type UploadRead = { upload: GlassUploads } | { readError: string };

export class DeleteDocumentInfoByUploadIdUseCase implements UseCase {
    constructor(
        private glassDocumentsRepository: GlassDocumentsRepository,
        private glassUploadsRepository: GlassUploadsRepository,
        private glassDataSubmissionRepository: GlassDataSubmissionsRepository,
        private glassModuleRepository: GlassModuleRepository,
        private instanceRepository: InstanceRepository
    ) {}

    public execute(uploadId: string): FutureData<UploadDeleted> {
        // The upload is read first for the status reset and to see whether its record is already deleted (a retry after
        // a failed document delete). A failed read must not stop the delete; it is reported.
        return this.glassUploadsRepository
            .getByIdIncludingDeleted(uploadId)
            .flatMap(upload =>
                upload ? Future.success(upload) : Future.error<string, GlassUploads>("Upload not found")
            )
            .map((upload): UploadRead => ({ upload }))
            .flatMapError(error => Future.success<UploadRead, string>({ readError: String(error) }))
            .flatMap(read =>
                this.deleteUploadAndDocuments(
                    uploadId,
                    "upload" in read && read.upload.deleted ? read.upload : undefined
                ).flatMap(() =>
                    "upload" in read
                        ? this.resetStatusAfterLastCompletedUpload(read.upload)
                        : Future.success<UploadDeleted, string>({
                              statusWarning: `Upload ${uploadId} was deleted, but it could not be read first (${read.readError}), so the status of its data submission was not checked. If it was the last completed upload of an AMC or EGASP data submission, set that submission back to NOT_COMPLETED.`,
                          })
                )
            );
    }

    /** alreadyDeleted: the record was deleted by an earlier run that failed on a document, so only the documents are left. */
    private deleteUploadAndDocuments(uploadId: string, alreadyDeleted: Maybe<GlassUploads>): FutureData<void> {
        const deleteRecord = alreadyDeleted
            ? Future.success<FileIds, string>(alreadyDeleted)
            : this.glassUploadsRepository.delete(uploadId);
        return deleteRecord.flatMap(uploadFileData => {
            return this.glassDocumentsRepository
                .deleteDocumentApi(uploadFileData.fileId)
                .flatMap(_data => {
                    return Future.joinObj({
                        _eventListFileDeleted: uploadFileData.eventListFileId
                            ? this.glassDocumentsRepository.deleteDocumentApi(uploadFileData.eventListFileId)
                            : Future.success(undefined),
                        _calculatedEventListFileDeleted: uploadFileData.calculatedEventListFileId
                            ? this.glassDocumentsRepository.deleteDocumentApi(uploadFileData.calculatedEventListFileId)
                            : Future.success(undefined),
                    }).flatMap(_result => {
                        return Future.success(undefined);
                    });
                })
                .mapError(error => `${UPLOAD_DELETED_FILES_LEFT} upload ${uploadId}: ${error}`);
        });
    }

    /**
     * Modules that complete by dataset (AMC, EGASP) are COMPLETE because of their completed uploads. When the last one
     * is deleted, the submission goes back to NOT_COMPLETED here, in the delete, never on a page view. Submitted or
     * approved submissions are left alone. The upload is already deleted, so a failed reset is returned as a warning
     * with what identifies the submission, not raised: retrying would try to delete the upload again.
     */
    private resetStatusAfterLastCompletedUpload(upload: GlassUploads): FutureData<UploadDeleted> {
        const done: UploadDeleted = { statusWarning: undefined };
        if (upload.status.toUpperCase() !== "COMPLETED") return Future.success(done);
        const warn = (error: unknown, sent: boolean) =>
            Future.success<UploadDeleted, string>({ statusWarning: resetStatusWarning(upload, String(error), sent) });

        // Every read before the reset: a failure here means nothing was sent.
        const needed: FutureData<ResetNeeded> = Future.joinObj({
            module: this.glassModuleRepository.getById(upload.module),
            uploads: this.glassUploadsRepository.getUploadsByModuleOUPeriod({
                moduleId: upload.module,
                orgUnit: upload.orgUnit,
                period: upload.period,
            }),
            submissions: this.glassDataSubmissionRepository.getSpecificDataSubmission(
                upload.module,
                upload.orgUnit,
                upload.period
            ),
        }).flatMap(({ module, uploads, submissions }): FutureData<ResetNeeded> => {
            const completeStatusChange = moduleProperties.get(module.name)?.completeStatusChange;
            const completesByDataset =
                completeStatusChange === "DATASET" || completeStatusChange === "QUESTIONNAIRE_AND_DATASET";
            const completedUploadLeft = uploads.some(
                other => other.id !== upload.id && other.status.toUpperCase() === "COMPLETED"
            );
            const submission = pickDataSubmission(submissions);

            if (
                !completesByDataset ||
                completedUploadLeft ||
                !submission ||
                !RESET_AFTER_DELETE_FROM.includes(submission.status)
            )
                return Future.success(undefined);

            return this.instanceRepository
                .getCurrentUser()
                .map(user => ({ submission, changedBy: { id: user.id, username: user.username } }));
        });

        return needed
            .map((reset): { reset: ResetNeeded } | { readError: string } => ({ reset }))
            .flatMapError(error => Future.success<{ readError: string }, string>({ readError: String(error) }))
            .flatMap(step => {
                if ("readError" in step) return warn(step.readError, false);
                const { reset } = step;
                if (!reset) return Future.success<UploadDeleted, string>(done);
                // Asked once. Its own message says whether it was refused, unconfirmed, or stopped before writing.
                return this.glassDataSubmissionRepository
                    .changeStatus(
                        reset.submission.id,
                        { from: RESET_AFTER_DELETE_FROM, to: "NOT_COMPLETED" },
                        reset.changedBy
                    )
                    .map(() => done)
                    .flatMapError(error => warn(error, true));
            });
    }
}
