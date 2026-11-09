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

/** Editable statuses that claim data is complete; once no completed upload is left they go back to NOT_COMPLETED. */
export const RESET_AFTER_DELETE_FROM: DataSubmissionStatusTypes[] = ["COMPLETE", "REJECTED", "UPDATE_REQUEST_ACCEPTED"];

export class DeleteDocumentInfoByUploadIdUseCase implements UseCase {
    constructor(
        private glassDocumentsRepository: GlassDocumentsRepository,
        private glassUploadsRepository: GlassUploadsRepository,
        private glassDataSubmissionRepository: GlassDataSubmissionsRepository,
        private glassModuleRepository: GlassModuleRepository,
        private instanceRepository: InstanceRepository
    ) {}

    public execute(uploadId: string): FutureData<void> {
        // The upload is read first only for the status reset, so a failed read must not stop the delete.
        return this.glassUploadsRepository
            .getById(uploadId)
            .map((upload): GlassUploads | undefined => upload)
            .flatMapError(() => Future.success<GlassUploads | undefined, string>(undefined))
            .flatMap(upload =>
                this.deleteUploadAndDocuments(uploadId).flatMap(() => this.resetStatusAfterLastCompletedUpload(upload))
            );
    }

    private deleteUploadAndDocuments(uploadId: string): FutureData<void> {
        return this.glassUploadsRepository.delete(uploadId).flatMap(uploadFileData => {
            return this.glassDocumentsRepository.delete(uploadFileData.fileId).flatMap(id => {
                return this.glassDocumentsRepository.deleteDocumentApi(id).flatMap(_data => {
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
        });
    }

    /**
     * Modules that complete by dataset (AMC, EGASP) are COMPLETE because of their completed uploads. When the last one
     * is deleted, the submission goes back to NOT_COMPLETED here, in the delete, never on a page view. Submitted or
     * approved submissions are left alone. The upload is already deleted, so a failed reset is logged, not raised.
     */
    private resetStatusAfterLastCompletedUpload(upload: GlassUploads | undefined): FutureData<void> {
        if (!upload || upload.status.toUpperCase() !== "COMPLETED") return Future.success(undefined);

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
            .flatMap(({ module, uploads, submissions }): FutureData<void> => {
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
                    .flatMap(user =>
                        this.glassDataSubmissionRepository.changeStatus(
                            submission.id,
                            { from: RESET_AFTER_DELETE_FROM, to: "NOT_COMPLETED" },
                            { id: user.id, username: user.username }
                        )
                    );
            })
            .flatMapError(error => {
                console.error(`Upload ${upload.id} deleted, but its data submission status was not reset: ${error}`);
                return Future.success(undefined);
            });
    }
}
