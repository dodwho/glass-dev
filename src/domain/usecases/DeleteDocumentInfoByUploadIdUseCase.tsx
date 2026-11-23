import { UseCase } from "../UseCase";
import { Future, FutureData } from "../entities/Future";
import { DataSubmissionStatusTypes, pickDataSubmission } from "../entities/GlassDataSubmission";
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
 * the status reset failed or could not be checked; it names what to fix by hand. Callers show it, never a plain success.
 */
export type UploadDeleted = { statusWarning: Maybe<string> };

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
        // The upload is read first only for the status reset, so a failed read must not stop the delete; it is reported.
        return this.glassUploadsRepository
            .getById(uploadId)
            .map((upload): UploadRead => ({ upload }))
            .flatMapError(error => Future.success<UploadRead, string>({ readError: String(error) }))
            .flatMap(read =>
                this.deleteUploadAndDocuments(uploadId).flatMap(() =>
                    "upload" in read
                        ? this.resetStatusAfterLastCompletedUpload(read.upload)
                        : Future.success<UploadDeleted, string>({
                              statusWarning: `Upload ${uploadId} was deleted, but it could not be read first (${read.readError}), so the status of its data submission was not checked. If it was the last completed upload of an AMC or EGASP data submission, set that submission back to NOT_COMPLETED.`,
                          })
                )
            );
    }

    private deleteUploadAndDocuments(uploadId: string): FutureData<void> {
        return this.glassUploadsRepository.delete(uploadId).flatMap(uploadFileData => {
            return this.glassDocumentsRepository.deleteDocumentApi(uploadFileData.fileId).flatMap(_data => {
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
            });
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

        return Future.joinObj({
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
        })
            .flatMap(({ module, uploads, submissions }): FutureData<UploadDeleted> => {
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
                    return Future.success(done);

                return this.instanceRepository
                    .getCurrentUser()
                    .flatMap(user =>
                        this.glassDataSubmissionRepository.changeStatus(
                            submission.id,
                            { from: RESET_AFTER_DELETE_FROM, to: "NOT_COMPLETED" },
                            { id: user.id, username: user.username }
                        )
                    )
                    .map(() => done);
            })
            .flatMapError(error =>
                Future.success<UploadDeleted, string>({
                    statusWarning: `Upload ${upload.id} was deleted, but the status of its data submission (module ${upload.module}, org unit ${upload.orgUnit}, period ${upload.period}) was not reset to NOT_COMPLETED: ${error}. If no completed upload is left, set it to NOT_COMPLETED by hand.`,
                })
            );
    }
}
