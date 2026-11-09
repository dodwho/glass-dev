import _ from "lodash";
import { EGASP_MIC_DATAELEMENTS } from "../../domain/entities/GlassMetadataReferences";
import { TrackerEvent } from "../../domain/entities/TrackedEntityInstance";
import { EGASP_FIELDS, runEgaspChecks } from "../../domain/usecases/data-entry/egasp/egaspChecks";

/**
 * - derived: a final MIC or alert field (filled, replaced or removed);
 * - clear: a value a clear entry empties because it does not apply;
 * - other: any other difference. None is expected: it means the checks changed a value in a way this plan does not know.
 */
export type BackfillChangeKind = "derived" | "clear" | "other";

export type BackfillChange = {
    event: string;
    orgUnit: string;
    kind: BackfillChangeKind;
    /** Field code (for example "sti") or, for a derived field, antibiotic and key (for example "AZM firstAlert"). */
    field: string;
    dataElement: string;
    /** Empty when the field holds no value (or, for `to`, should hold none). */
    from: string;
    to: string;
};

/** A blocking message of today's checks on a stored event. Such events are not written: they go on the country's list. */
export type BackfillBlocking = { event: string; orgUnit: string; message: string };

const DERIVED_FIELD_NAMES = new Map<string, string>(
    Object.entries(EGASP_MIC_DATAELEMENTS).flatMap(([antibiotic, ids]) =>
        (["final", "firstAlert", "confirmationAlert", "finalAlert"] as const).map(key => [
            ids[key],
            `${antibiotic} ${key}`,
        ])
    )
);
const FIELD_NAMES = new Map<string, string>(Object.entries(EGASP_FIELDS).map(([code, id]) => [id, code]));

/**
 * What an upload today would store for each stored event, compared with what it holds. Runs the upload's own check
 * list (`runEgaspChecks`), so "stored" becomes "what an upload today would store". One event per run: the list
 * reports lines by file line number, which stored events do not have, so a run on one event ties its messages to it.
 * Events with a blocking message are planned too; the caller decides what to write.
 */
export function planEgaspBackfill(
    events: TrackerEvent[],
    today: string
): { changes: BackfillChange[]; blocking: BackfillBlocking[] } {
    const changes: BackfillChange[] = [];
    const blocking: BackfillBlocking[] = [];

    events.forEach(event => {
        const result = runEgaspChecks([event], today);
        const checked = result.events[0];
        if (!checked) throw new Error(`The checks returned no event for ${event.event}`);
        const { orgUnit } = event;

        result.blockingErrors.forEach(({ error }) => blocking.push({ event: event.event, orgUnit, message: error }));

        const before = valuesOf(event);
        const after = valuesOf(checked);
        _.union([...before.keys()], [...after.keys()]).forEach(dataElement => {
            const from = before.get(dataElement) ?? "";
            const to = after.get(dataElement) ?? "";
            if (from === to) return;
            const derivedName = DERIVED_FIELD_NAMES.get(dataElement);
            const kind: BackfillChangeKind = derivedName ? "derived" : to === "" ? "clear" : "other";
            const field = derivedName ?? FIELD_NAMES.get(dataElement) ?? dataElement;
            changes.push({ event: event.event, orgUnit, kind, field, dataElement, from, to });
        });
    });

    return { changes, blocking };
}

function valuesOf(event: Pick<TrackerEvent, "dataValues">): Map<string, string> {
    return new Map(event.dataValues.map(dv => [dv.dataElement, dv.value ?? ""]));
}
