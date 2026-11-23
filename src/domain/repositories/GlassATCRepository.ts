import { AmcRecalculationRequestState } from "../entities/data-entry/amc/AmcRecalculationRequest";
import { FutureData } from "../entities/Future";
import {
    ATCVersionKey,
    GlassATCHistory,
    GlassATCRecalculateDataInfo,
    GlassAtcVersionData,
    ListGlassATCLastVersionKeysByYear,
    ListGlassATCVersions,
} from "../entities/GlassAtcVersionData";

export interface GlassATCRepository {
    getAtcHistory(): FutureData<Array<GlassATCHistory>>;
    getAtcVersion(atcVersionKey: string): FutureData<GlassAtcVersionData>;
    getCurrentAtcVersion(): FutureData<GlassAtcVersionData>;
    getListOfAtcVersionsByKeys(atcVersionKeys: string[]): FutureData<ListGlassATCVersions>;
    getRecalculateDataInfo(): FutureData<GlassATCRecalculateDataInfo | undefined>;
    /** Closes the given request only if it is still the stored one (read-then-write: no compare-and-set). */
    closeRecalculationRequest(startedFrom: GlassATCRecalculateDataInfo): FutureData<AmcRecalculationRequestState>;
    getLastAtcVersionKeyYear(year: string): FutureData<ATCVersionKey>;
    getListOfLastAtcVersionsKeysByYears(years: string[]): FutureData<ListGlassATCLastVersionKeysByYear>;
    getCurrentAtcVersionKey(): FutureData<ATCVersionKey>;
}
