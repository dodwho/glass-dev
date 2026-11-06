import { EGASP_MIC_DATAELEMENTS } from "../../domain/entities/GlassMetadataReferences";
import { TrackerEvent } from "../../domain/entities/TrackedEntityInstance";
import { deriveEgaspMicValues } from "../../domain/usecases/data-entry/egasp/deriveEgaspMicValues";

type StoredEvent = Pick<TrackerEvent, "event" | "orgUnit" | "dataValues">;

export type AlertChange = {
    event: string;
    orgUnit: string;
    /** For example "AZM firstAlert". */
    field: string;
    dataElement: string;
    /** Empty when the field holds no value (or, for `to`, should hold none). */
    from: string;
    to: string;
};

const DERIVED_FIELDS = Object.entries(EGASP_MIC_DATAELEMENTS).flatMap(([antibiotic, ids]) =>
    (["final", "firstAlert", "confirmationAlert", "finalAlert"] as const).map(key => ({
        field: `${antibiotic} ${key}`,
        dataElement: ids[key],
    }))
);

/**
 * What the upload would now store in the final MIC and the three alert fields of each antibiotic, compared with what
 * the stored events hold. Uses the same function as the upload (`deriveEgaspMicValues`), so there is one threshold
 * table. Only the 16 derived fields are compared: the MIC values themselves are never changed.
 */
export function planEgaspAlertBackfill(events: StoredEvent[]): AlertChange[] {
    return events.flatMap(event => {
        const derived = deriveEgaspMicValues(event);
        const valueOf = (source: StoredEvent, dataElement: string) =>
            source.dataValues.find(dv => dv.dataElement === dataElement)?.value ?? "";
        return DERIVED_FIELDS.flatMap(({ field, dataElement }) => {
            const from = valueOf(event, dataElement);
            const to = valueOf(derived, dataElement);
            return from === to ? [] : [{ event: event.event, orgUnit: event.orgUnit, field, dataElement, from, to }];
        });
    });
}
