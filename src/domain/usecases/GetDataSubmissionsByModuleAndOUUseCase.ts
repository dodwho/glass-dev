import { UseCase } from "../UseCase";
import { FutureData } from "../entities/Future";
import { DataSubmissionsRead } from "../entities/GlassDataSubmission";
import { GlassDataSubmissionsRepository } from "../repositories/GlassDataSubmissionRepository";

export class GetDataSubmissionsByModuleAndOUUseCase implements UseCase {
    constructor(private glassDataSubmissionRepository: GlassDataSubmissionsRepository) {}

    public execute(module: string, orgUnit: string): FutureData<DataSubmissionsRead> {
        return this.glassDataSubmissionRepository.getDataSubmissionsByModuleAndOU(module, orgUnit);
    }
}
