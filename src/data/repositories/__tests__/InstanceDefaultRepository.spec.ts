import { EGASP_PROGRAM_ID } from "../../../domain/entities/GlassMetadataReferences";
import { checkEgaspValuesAgainstMetadata } from "../../../domain/usecases/data-entry/egasp/checkEgaspValuesAgainstMetadata";
import { formatDataElement } from "../InstanceDefaultRepository";

type ApiDataElement = Parameters<typeof formatDataElement>[0];

describe("formatDataElement", () => {
    // As the API returns them: a field without an option set has no optionSet key at all.
    const dateField = { id: "dateId", name: "Date of culture", valueType: "DATE" } as ApiDataElement;
    const sexField = {
        id: "sexId",
        name: "Sex at birth",
        valueType: "NUMBER",
        optionSet: { id: "set", options: [{ id: "o1", code: "1" }] },
    } as ApiDataElement;

    it("gives an empty option list to a field without an option set", () => {
        expect(formatDataElement(dateField).options).toEqual([]);
        expect(formatDataElement(sexField).options).toEqual([{ id: "o1", code: "1" }]);
    });

    it("can be checked by the EGASP value check (it threw on undefined options)", () => {
        const event = {
            event: "6",
            program: EGASP_PROGRAM_ID,
            programStage: "",
            orgUnit: "clinic",
            occurredAt: "2025-03-14",
            status: "COMPLETED" as const,
            dataValues: [
                { dataElement: "dateId", value: "2025-03-14T00:00" },
                { dataElement: "sexId", value: "3" },
            ],
        };

        const errors = checkEgaspValuesAgainstMetadata([event], [dateField, sexField].map(formatDataElement));

        expect(errors).toHaveLength(1);
        expect(errors[0]?.error).toContain("Sex at birth");
    });
});
