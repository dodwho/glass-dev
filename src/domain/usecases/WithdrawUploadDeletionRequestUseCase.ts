import { UseCase } from "../UseCase";
import { Future, FutureData } from "../entities/Future";
import { Id } from "../entities/Ref";
import { GlassUploadsRepository } from "../repositories/GlassUploadsRepository";

/**
 * Takes the deletion request (who, when, why) off uploads whose delete was refused with nothing deleted, so that
 * the record does not say a deletion was started when it was not. Every upload is tried even if one fails; the
 * error then names the ones left marked. Never call it after a delete that removed anything: the request is then
 * the audit trail of a deletion in progress.
 */
export class WithdrawUploadDeletionRequestUseCase implements UseCase {
    constructor(private glassUploadsRepository: GlassUploadsRepository) {}

    public execute(uploadIds: Id[]): FutureData<void> {
        return Future.parallel(
            uploadIds.map(id =>
                this.glassUploadsRepository
                    .withdrawDeletionRequest(id)
                    .map(() => undefined as string | undefined)
                    .flatMapError(error => Future.success<string | undefined, string>(`${id}: ${error}`))
            ),
            { maxConcurrency: 1 }
        ).flatMap(results => {
            const failed = results.flatMap(result => (result ? [result] : []));
            return failed.length > 0
                ? Future.error<string, void>(`The deletion request could not be withdrawn from ${failed.join("; ")}`)
                : Future.success(undefined);
        });
    }
}
