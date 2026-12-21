import { UseCase } from "../UseCase";
import { Future, FutureData } from "../entities/Future";
import { StatusChange, StatusChangedBy } from "../entities/GlassDataSubmission";
import { Id } from "../entities/Ref";
import { GlassAsyncDeletionsRepository } from "../repositories/GlassAsyncDeletionsRepository";
import { GlassAsyncUploadsRepository } from "../repositories/GlassAsyncUploadsRepository";
import { GlassDataSubmissionsRepository } from "../repositories/GlassDataSubmissionRepository";
import { GlassUploadsRepository } from "../repositories/GlassUploadsRepository";
import { DataSubmissionKey } from "./ensureEditMode";

// The Submission tab is shown only in these statuses (StatusMap isSubmissionStatus).
export const SUBMIT: StatusChange = { from: ["COMPLETE", "UPDATE_REQUEST_ACCEPTED"], to: "PENDING_APPROVAL" };

export function queuedWorkMessage(imports: number, deletions: number): string {
    return (
        `The submission was not sent: ${imports} file(s) are still waiting to be imported and ${deletions} ` +
        `file(s) are still waiting to be deleted. Wait until they are finished, then send it again.`
    );
}

/**
 * Sends a submission to WHO. The servers refuse queued imports and deletions once a submission is locked, so a
 * submission sent while some are waiting would reach WHO without the change the country asked for. It is therefore
 * refused while any upload of the key is in either queue. The queues are read, then the status is written: a file queued
 * in between, from another tab, is not caught (the servers still refuse it). A browser check, not access control.
 */
export class SubmitDataSubmissionUseCase implements UseCase {
    constructor(
        private repositories: {
            glassDataSubmissionRepository: GlassDataSubmissionsRepository;
            glassUploadsRepository: GlassUploadsRepository;
            glassAsyncUploadsRepository: GlassAsyncUploadsRepository;
            glassAsyncDeletionsRepository: GlassAsyncDeletionsRepository;
        }
    ) {}

    public execute(id: Id, key: DataSubmissionKey, changedBy: StatusChangedBy): FutureData<void> {
        const { glassUploadsRepository, glassAsyncUploadsRepository, glassAsyncDeletionsRepository } =
            this.repositories;

        return Future.joinObj({
            uploads: glassUploadsRepository.getUploadsByModuleOUPeriod({
                moduleId: key.module,
                orgUnit: key.orgUnit,
                period: key.period,
            }),
            imports: glassAsyncUploadsRepository.getAsyncUploads(),
            deletions: glassAsyncDeletionsRepository.getAsyncDeletions(),
        }).flatMap(({ uploads, imports, deletions }) => {
            const uploadIds = new Set(uploads.map(upload => upload.id));
            const waitingImports = imports.filter(entry => uploadIds.has(entry.uploadId)).length;
            const waitingDeletions = deletions.filter(entry => uploadIds.has(entry.uploadId)).length;
            if (waitingImports > 0 || waitingDeletions > 0)
                return Future.error(queuedWorkMessage(waitingImports, waitingDeletions));
            return this.repositories.glassDataSubmissionRepository.changeStatus(id, SUBMIT, changedBy);
        });
    }
}
