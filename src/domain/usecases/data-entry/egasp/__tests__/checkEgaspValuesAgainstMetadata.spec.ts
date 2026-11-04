import { DataElement } from "../../../../entities/DataForm";
import { EGASP_PROGRAM_ID } from "../../../../entities/GlassMetadataReferences";
import { TrackerEvent } from "../../../../entities/TrackedEntityInstance";
import { checkEgaspValuesAgainstMetadata } from "../checkEgaspValuesAgainstMetadata";

const dataElements: DataElement[] = [
    {
        id: "sexId",
        name: "Sex at birth",
        valueType: "NUMBER",
        options: ["1", "2", "9"].map(code => ({ id: `o${code}`, code })),
    },
    { id: "azmId", name: "AZM MIC", valueType: "NUMBER", options: [] },
    { id: "noteId", name: "Comment", valueType: "TEXT", options: [] },
];

function event(line: number, values: Record<string, string>): TrackerEvent {
    return {
        event: String(line),
        program: EGASP_PROGRAM_ID,
        programStage: "",
        orgUnit: "clinic",
        occurredAt: "2025-03-14",
        status: "COMPLETED",
        dataValues: Object.entries(values).map(([dataElement, value]) => ({ dataElement, value })),
    };
}

describe("checkEgaspValuesAgainstMetadata", () => {
    it("accepts allowed codes, numbers, free text and unknown data elements", () => {
        const events = [event(2, { sexId: "1", azmId: "0.25", noteId: "any text", otherId: "x" })];

        expect(checkEgaspValuesAgainstMetadata(events, dataElements)).toEqual([]);
    });

    it("reports a code outside the option set with the form name and the file lines", () => {
        const events = [event(2, { sexId: "3" }), event(4, { sexId: "1" }), event(7, { sexId: "3" })];

        expect(checkEgaspValuesAgainstMetadata(events, dataElements)).toEqual([
            {
                error: 'Sex at birth: "3" is not an allowed code (codes are case-sensitive). Allowed codes: 1, 2, 9',
                count: 2,
                lines: [2, 7],
            },
        ]);
    });

    it("reports a value that is not a number, and ignores empty values", () => {
        const events = [event(3, { azmId: "abc" }), event(5, { azmId: " ", sexId: "" })];

        expect(checkEgaspValuesAgainstMetadata(events, dataElements)).toEqual([
            { error: 'AZM MIC: "abc" is not a valid number', count: 1, lines: [3] },
        ]);
    });
});
