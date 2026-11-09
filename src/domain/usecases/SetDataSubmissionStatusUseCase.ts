import { UseCase } from "../UseCase";
import { FutureData } from "../entities/Future";
import { StatusChange, StatusChangedBy } from "../entities/GlassDataSubmission";
import { GlassDataSubmissionsRepository } from "../repositories/GlassDataSubmissionRepository";

export class SetDataSubmissionStatusUseCase implements UseCase {
    constructor(private glassDataSubmissionRepository: GlassDataSubmissionsRepository) {}

    public execute(id: string, change: StatusChange, changedBy: StatusChangedBy): FutureData<void> {
        return this.glassDataSubmissionRepository.changeStatus(id, change, changedBy);
    }
}
