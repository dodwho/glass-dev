import { FutureData } from "../entities/Future";
import { LineListDetails } from "../entities/GlassModule";
import { Id } from "../entities/Ref";

export interface EventVisualizationAnalyticsRepository {
    getLineListName(lineListId: Id): FutureData<string>;
    /** Rows of one org unit (the selected country) only; refuses an id that is not a DHIS2 uid. */
    downloadAllData(lineListDetails: LineListDetails, orgUnitId: Id): FutureData<Blob>;
}
