import { UseCase } from "../UseCase";
import { FutureData } from "../entities/Future";
import { LineListDetails } from "../entities/GlassModule";
import { Id } from "../entities/Ref";
import { EventVisualizationAnalyticsRepository } from "../repositories/EventVisualizationAnalyticsRepository";

export class DownloadAllDataForModuleUseCase implements UseCase {
    constructor(private eventVisualizationRepository: EventVisualizationAnalyticsRepository) {}

    public execute(lineListDetails: LineListDetails, orgUnitId: Id): FutureData<Blob> {
        return this.eventVisualizationRepository.downloadAllData(lineListDetails, orgUnitId);
    }
}
