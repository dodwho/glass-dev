import { ConsistencyError } from "../../../entities/data-entry/ImportSummary";
import { DataElement } from "../../../entities/DataForm";
import { TrackerEvent } from "../../../entities/TrackedEntityInstance";
import { checkValuesAgainstProgramMetadata } from "../amr-individual-fungal/checkValuesAgainstProgramMetadata";

/**
 * EGASP option codes and number formats against the live program metadata, so a bad value is reported with its file
 * line before the upload instead of being refused by the server once the rule engine is skipped. Reuses the check the
 * Individual/Fungal uploads run: events become rows keyed by the field's form name, which is also what the error shows.
 */
export function checkEgaspValuesAgainstMetadata(
    events: TrackerEvent[],
    dataElements: DataElement[]
): ConsistencyError[] {
    const nameById = new Map(dataElements.map(dataElement => [dataElement.id, dataElement.name]));
    const fields = dataElements.map(({ name, valueType, options }) => ({
        code: name,
        valueType,
        optionSetValue: options.length > 0,
        optionSet: { options },
    }));
    const rows = events.map(event =>
        event.dataValues.flatMap(({ dataElement, value }) => {
            const key = nameById.get(dataElement);
            return key === undefined ? [] : [{ key, type: "string" as const, value }];
        })
    );

    return checkValuesAgainstProgramMetadata(
        rows,
        fields,
        events.map(event => parseInt(event.event))
    );
}
