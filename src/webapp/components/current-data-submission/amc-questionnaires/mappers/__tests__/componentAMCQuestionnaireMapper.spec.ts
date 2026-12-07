import { describe, expect, it } from "vitest";
import { FormFieldState } from "../../../../form/presentation-entities/FormFieldsState";
import { FormState } from "../../../../form/presentation-entities/FormState";
import { defaultAMCQuestionnaireOptionsContextState } from "../../../../../contexts/amc-questionnaire-options-context";
import { ComponentAMCQuestionnaireFormEntity } from "../../presentation-entities/QuestionnaireFormEntity";
import { mapFormStateToComponentAMCQuestionnaire } from "../componentAMCQuestionnaireMapper";

type NumericFieldId = "unPopulation" | "populationCovered" | "nationalCoverage" | "unPopulationCoverage";

const numericFieldIds: NumericFieldId[] = [
    "unPopulation",
    "populationCovered",
    "nationalCoverage",
    "unPopulationCoverage",
];

const options = {
    ...defaultAMCQuestionnaireOptionsContextState,
    yesNoUnknownOptions: [{ code: "NO" as const, name: "No" }],
    yesNoOptions: [{ code: "1" as const, name: "Yes" }],
    strataOptions: [{ code: "PUB-H" as const, name: "Public hospital" }],
    dataLevelOptions: [{ code: "PRESC" as const, name: "Prescription" }],
    dataSourceOptions: [{ code: "HOSP" as const, name: "Hospital" }],
    proportion50to100UnknownOptions: [{ code: "PROP_100" as const, name: "100%" }],
};

function textField(id: string, value: string): FormFieldState {
    return { id, type: "text", value, errors: [] };
}

function selectField(id: string, value: string): FormFieldState {
    return { id, type: "select", value, options: [], multiple: false, errors: [] };
}

function buildFormState(numericValues: Partial<Record<NumericFieldId, string>>): FormState {
    return {
        id: "",
        title: "",
        isValid: true,
        sections: [
            {
                id: "section",
                title: "",
                isVisible: true,
                required: true,
                fields: [
                    selectField("excludedSubstances", "NO"),
                    selectField("typeOfDataReported", "PRESC"),
                    {
                        id: "sourcesOfDataReported",
                        type: "select",
                        value: ["HOSP"],
                        options: [],
                        multiple: true,
                        errors: [],
                    },
                    {
                        id: "antibacterialStratum",
                        type: "select",
                        value: ["PUB-H"],
                        options: [],
                        multiple: true,
                        errors: [],
                    },
                    selectField("sameAsUNPopulation", "1"),
                    selectField("coverageVolumeWithinTheStratum", "PROP_100"),
                    ...numericFieldIds.map(id => textField(id, numericValues[id] ?? "")),
                ],
            },
        ],
    } as FormState;
}

function mapNumericField(id: NumericFieldId, value: string) {
    const entity = mapFormStateToComponentAMCQuestionnaire({
        formState: buildFormState({ [id]: value }),
        formEntity: { entity: undefined } as ComponentAMCQuestionnaireFormEntity,
        orgUnitId: "orgUnit",
        period: "2024",
        editMode: false,
        options: options as typeof defaultAMCQuestionnaireOptionsContextState,
    });
    return entity[id];
}

describe("mapFormStateToComponentAMCQuestionnaire numeric fields", () => {
    describe.each(numericFieldIds)("%s", id => {
        it("keeps a typed zero as the number 0", () => {
            expect(mapNumericField(id, "0")).toBe(0);
        });

        it("keeps a computed 0.00 as the number 0", () => {
            expect(mapNumericField(id, "0.00")).toBe(0);
        });

        it("keeps a positive number", () => {
            expect(mapNumericField(id, "7")).toBe(7);
        });

        it("keeps a negative number (no range rule exists today)", () => {
            expect(mapNumericField(id, "-3")).toBe(-3);
        });

        it.each(["", "   ", "abc"])("maps %j to undefined, never NaN", text => {
            expect(mapNumericField(id, text)).toBeUndefined();
        });
    });

    it("truncates the UN population to a whole number as before", () => {
        expect(mapNumericField("unPopulation", "7.9")).toBe(7);
    });

    it.each(["populationCovered", "nationalCoverage", "unPopulationCoverage"] as const)("keeps decimals in %s", id => {
        expect(mapNumericField(id, "12.5")).toBe(12.5);
    });
});
