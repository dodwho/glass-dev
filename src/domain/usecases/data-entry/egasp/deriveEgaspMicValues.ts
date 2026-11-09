import { EGASP_MIC_DATAELEMENTS } from "../../../entities/GlassMetadataReferences";
import { TrackerEvent } from "../../../entities/TrackedEntityInstance";

/**
 * EGASP derived values, computed in GLASS instead of by the DHIS2 program rules: the final MIC and the alert label
 * of the first, confirmation and final MIC of each antibiotic (16 fields). They replace whatever the browser rule
 * copy assigned to those fields. On PROD the rules for them clash (an always-on reset to '' next to the band rules,
 * so the result depends on rule order) and three thresholds are wrong (CFM first-MIC HA at 256, CRO first-MIC A
 * testing the confirmation MIC, GEN A overlapping HA).
 *
 * Bands are exclusive: N below `alert`, A from `alert` up to `highAlert`, HA from `highAlert`.
 * Thresholds to be confirmed by the EGASP technical owner (part B plan, question 1).
 */
export const EGASP_MIC_ALERT_BANDS: Record<keyof typeof EGASP_MIC_DATAELEMENTS, { alert: number; highAlert: number }> =
    {
        AZM: { alert: 2, highAlert: 256 },
        CFM: { alert: 0.25, highAlert: 0.5 },
        CRO: { alert: 0.125, highAlert: 0.5 },
        GEN: { alert: 32, highAlert: 256 },
    };

/**
 * MIC option "9999": no result. It gets no alert (the rules would label it HA) and is not taken as the final MIC when
 * the other MIC has a result. To be confirmed with the alert thresholds.
 */
export const EGASP_MIC_NO_RESULT = "9999";

type AlertLabel = "N" | "A" | "HA";

export function getMicAlert(
    mic: string | undefined,
    band: { alert: number; highAlert: number }
): AlertLabel | undefined {
    if (!hasResult(mic)) return undefined;
    const value = Number(mic);
    if (isNaN(value)) return undefined;
    return value >= band.highAlert ? "HA" : value >= band.alert ? "A" : "N";
}

/** The confirmation MIC if it has a result, else the first MIC; a "no result" MIC only when neither has one. */
export function getFinalMic(first: string | undefined, confirmation: string | undefined): string | undefined {
    if (hasResult(confirmation)) return confirmation;
    if (hasResult(first)) return first;
    return confirmation || first || undefined;
}

export function deriveEgaspMicValues<E extends Pick<TrackerEvent, "dataValues">>(event: E): E {
    const valueOf = (dataElement: string) => event.dataValues.find(dv => dv.dataElement === dataElement)?.value;

    const derived = Object.entries(EGASP_MIC_DATAELEMENTS).flatMap(([antibiotic, ids]) => {
        const band = EGASP_MIC_ALERT_BANDS[antibiotic as keyof typeof EGASP_MIC_DATAELEMENTS];
        const first = valueOf(ids.first);
        const confirmation = valueOf(ids.confirmation);
        const final = getFinalMic(first, confirmation);
        return [
            { dataElement: ids.final, value: final },
            { dataElement: ids.firstAlert, value: getMicAlert(first, band) },
            { dataElement: ids.confirmationAlert, value: getMicAlert(confirmation, band) },
            { dataElement: ids.finalAlert, value: getMicAlert(final, band) },
        ];
    });

    // A derived field without a value is removed, so a value typed in the file never survives next to the MIC.
    const derivedIds = new Set<string>(derived.map(dv => dv.dataElement));
    const dataValues = [
        ...event.dataValues.filter(dv => !derivedIds.has(dv.dataElement)),
        ...derived.flatMap(({ dataElement, value }) => (value ? [{ dataElement, value }] : [])),
    ];
    return { ...event, dataValues };
}

function hasResult(mic: string | undefined): mic is string {
    return mic !== undefined && mic !== "" && mic !== EGASP_MIC_NO_RESULT;
}
