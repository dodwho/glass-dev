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
    { id: "dateId", name: "Culture date", valueType: "DATE", options: [] },
    { id: "labId", name: "Laboratory", valueType: "ORGANISATION_UNIT", options: [] },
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

    it("accepts dates as YYYY-MM-DD or with a time, and a laboratory uid", () => {
        const events = [
            event(2, { dateId: "2025-03-14T00:00", labId: "Ab3dEfGh1jK" }),
            event(3, { dateId: "2024-02-29" }),
        ];

        expect(checkEgaspValuesAgainstMetadata(events, dataElements)).toEqual([]);
    });

    it("reports a date that is not a real YYYY-MM-DD date and a laboratory code that is not a uid", () => {
        const events = [
            event(2, { dateId: "45123", labId: "25GC0001" }),
            event(4, { dateId: "2025-02-30", labId: "" }),
            event(6, { dateId: "45123" }),
        ];

        expect(checkEgaspValuesAgainstMetadata(events, dataElements)).toEqual([
            { error: 'Culture date: "45123" is not a date (YYYY-MM-DD)', count: 2, lines: [2, 6] },
            { error: 'Laboratory: "25GC0001" is not a laboratory code from the list', count: 1, lines: [2] },
            { error: 'Culture date: "2025-02-30" is not a date (YYYY-MM-DD)', count: 1, lines: [4] },
        ]);
    });

    it("reports a value that is not a number, and ignores empty values", () => {
        const events = [event(3, { azmId: "abc" }), event(5, { azmId: " ", sexId: "" })];

        expect(checkEgaspValuesAgainstMetadata(events, dataElements)).toEqual([
            { error: 'AZM MIC: "abc" is not a valid number', count: 1, lines: [3] },
        ]);
    });
});
