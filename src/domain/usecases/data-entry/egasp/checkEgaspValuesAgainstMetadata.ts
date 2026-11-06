import moment from "moment";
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

    const fileLines = events.map(event => parseInt(event.event));

    return [
        ...checkValuesAgainstProgramMetadata(rows, fields, fileLines),
        ...checkDatesAndOrgUnits(rows, dataElements, fileLines),
    ];
}

// A DHIS2 uid: a letter, then ten letters or digits.
const ORG_UNIT_ID = /^[A-Za-z][A-Za-z0-9]{10}$/;

/**
 * DATE and ORGANISATION_UNIT values the server refuses at post ("Value type is ... but the value ... is not"). Cells arrive as YYYY-MM-DD or YYYY-MM-DDT00:00; an Excel serial such as 45123 or a laboratory code such as
 * 25GC0001 is refused. A well-formed uid that names no org unit is still left to the server: only values it certainly
 * rejects are reported here.
 */
function checkDatesAndOrgUnits(
    rows: { key: string; value: unknown }[][],
    dataElements: DataElement[],
    fileLines: number[]
): ConsistencyError[] {
    const checkByName = new Map<string, (value: string) => string | undefined>();
    dataElements.forEach(({ name, valueType }) => {
        if (valueType === "DATE") {
            checkByName.set(name, value =>
                moment(value.slice(0, 10), "YYYY-MM-DD", true).isValid() && /^\d{4}-\d{2}-\d{2}(T.*)?$/.test(value)
                    ? undefined
                    : `${name}: "${value}" is not a date (YYYY-MM-DD)`
            );
        } else if (valueType === "ORGANISATION_UNIT") {
            checkByName.set(name, value =>
                ORG_UNIT_ID.test(value) ? undefined : `${name}: "${value}" is not a laboratory code from the list`
            );
        }
    });

    const linesByError = new Map<string, number[]>();
    rows.forEach((row, index) => {
        const rowErrors = new Set<string>();
        row.forEach(({ key, value }) => {
            const text = value === undefined || value === null ? "" : String(value).trim();
            const error = text === "" ? undefined : checkByName.get(key)?.(text);
            if (error) rowErrors.add(error);
        });
        const line = fileLines[index];
        if (line === undefined) return;
        rowErrors.forEach(error => linesByError.set(error, [...(linesByError.get(error) ?? []), line]));
    });

    return Array.from(linesByError, ([error, lines]) => ({ error, count: lines.length, lines }));
}
