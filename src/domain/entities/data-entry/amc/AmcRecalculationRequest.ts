import { GlassATCRecalculateDataInfo } from "../../GlassAtcVersionData";

/**
 * The DataStore key glass/amc-recalculation holds one request at a time and every save replaces it whole. A
 * request has no id of its own, so it is identified by what the admin page writes for each new request: the
 * request date and the scope. A cancel keeps both and only sets `recalculate` to false.
 */
export function getAmcRecalculationRequestId(request: GlassATCRecalculateDataInfo): string {
    const sorted = (values: string[]) => [...new Set(values)].sort().join(",");
    return `${request.date}|${sorted(request.orgUnitsIds)}|${sorted(request.periods)}`;
}

/**
 * What became of the request a run started from, judged from the key as stored now.
 * - "unchanged": still the same request and still asking for a recalculation
 * - "cancelled": the same request, with `recalculate` set to false
 * - "replaced": another request (new date or scope), or the key was deleted
 */
export type AmcRecalculationRequestState = "unchanged" | "cancelled" | "replaced";

export function compareAmcRecalculationRequest(
    startedFrom: GlassATCRecalculateDataInfo,
    stored: GlassATCRecalculateDataInfo | undefined
): AmcRecalculationRequestState {
    if (!stored || getAmcRecalculationRequestId(stored) !== getAmcRecalculationRequestId(startedFrom))
        return "replaced";
    return stored.recalculate ? "unchanged" : "cancelled";
}
