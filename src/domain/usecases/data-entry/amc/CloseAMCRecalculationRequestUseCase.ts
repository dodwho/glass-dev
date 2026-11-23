import { AmcRecalculationRequestState } from "../../../entities/data-entry/amc/AmcRecalculationRequest";
import { FutureData } from "../../../entities/Future";
import { GlassATCRecalculateDataInfo } from "../../../entities/GlassAtcVersionData";
import { GlassATCRepository } from "../../../repositories/GlassATCRepository";

export class CloseAMCRecalculationRequestUseCase {
    constructor(private atcRepository: GlassATCRepository) {}

    public execute(startedFrom: GlassATCRecalculateDataInfo): FutureData<AmcRecalculationRequestState> {
        return this.atcRepository.closeRecalculationRequest(startedFrom);
    }
}
