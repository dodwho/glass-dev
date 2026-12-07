import { describe, expect, it } from "vitest";
import { AMCQuestionnaire } from "../../../../../../domain/entities/amc-questionnaires/AMCQuestionnaire";
import { AMCQuestionnaireD2Repository } from "../../../../../../data/repositories/amc-questionnaires/AMCQuestionnaireD2Repository";
import { mapD2EventToComponentAMCQuestionnaire } from "../../../../../../data/repositories/amc-questionnaires/ComponentAMCQuestionnaireMapper";
import { D2Event } from "../../../../../../data/repositories/amc-questionnaires/D2Types";
import { fakeComponentQuestionnaireApi } from "../../../../../../data/repositories/amc-questionnaires/__tests__/fakeComponentQuestionnaireApi";
import { defaultAMCQuestionnaireOptionsContextState } from "../../../../../contexts/amc-questionnaire-options-context";
import { FormState } from "../../../../form/presentation-entities/FormState";
import { getFieldByIdFromSections } from "../../../../form/presentation-entities/FormSectionsState";
import { FormRule } from "../../../../form/presentation-entities/FormRule";
import { getComponentAMCQuestionnaireFormEntity } from "../../getComponentAMCQuestionnaireFormEntity";
import { ComponentAMCQuestionnaireFormEntity } from "../../presentation-entities/QuestionnaireFormEntity";
import {
    mapComponentAMCQuestionnaireToInitialFormState,
    mapFormStateToComponentAMCQuestionnaire,
} from "../componentAMCQuestionnaireMapper";

// Form text -> entity -> repository (fake DHIS2 boundary) -> stored values -> entity -> form text, all production code.

type NumberField = "unPopulation" | "populationCovered" | "nationalCoverage" | "unPopulationCoverage";
const numberFields: NumberField[] = ["unPopulation", "populationCovered", "nationalCoverage", "unPopulationCoverage"];

const options = {
    ...defaultAMCQuestionnaireOptionsContextState,
    yesNoUnknownOptions: [{ code: "NO" as const, name: "No" }],
    yesNoOptions: [
        { code: "1" as const, name: "Yes" },
        { code: "0" as const, name: "No" },
    ],
    strataOptions: [{ code: "PUB-H" as const, name: "Public hospital" }],
    dataLevelOptions: [{ code: "PRESC" as const, name: "Prescription" }],
    dataSourceOptions: [{ code: "HOSP" as const, name: "Hospital" }],
    nationalPopulationDataSourceOptions: [{ code: "STAT" as const, name: "Statistics agency" }],
    proportion50to100UnknownOptions: [{ code: "PROP_100" as const, name: "100%" }],
};

// Only the strata choices depend on the whole questionnaire; they are not part of the numbers under test.
const amcQuestionnaire = { getAvailableStrataOptionsForComponentQ: () => [] } as unknown as AMCQuestionnaire;

const formEntity = getComponentAMCQuestionnaireFormEntity([]);

function initialFormState(
    entity?: ComponentAMCQuestionnaireFormEntity["entity"],
    contextPopulation?: number
): FormState {
    return mapComponentAMCQuestionnaireToInitialFormState({
        questionnaireFormEntity: { ...formEntity, entity: entity },
        editMode: false,
        options: options,
        amcQuestionnaire: amcQuestionnaire,
        context: contextPopulation === undefined ? undefined : { unPopulation: { population: contextPopulation } },
    } as Parameters<typeof mapComponentAMCQuestionnaireToInitialFormState>[0]);
}

function withValues(formState: FormState, values: Record<string, string | string[]>): FormState {
    return {
        ...formState,
        sections: formState.sections.map(section => ({
            ...section,
            fields: section.fields.map(field => (field.id in values ? { ...field, value: values[field.id] } : field)),
        })) as FormState["sections"],
    };
}

const requiredAnswers = {
    excludedSubstances: "NO",
    typeOfDataReported: "PRESC",
    sourcesOfDataReported: ["HOSP"],
    antibacterialStratum: ["PUB-H"],
    sameAsUNPopulation: "0",
    sourceOfNationalPopulation: "STAT",
    coverageVolumeWithinTheStratum: "PROP_100",
};

function fieldValue(formState: FormState, id: string) {
    return getFieldByIdFromSections(formState.sections, id)?.value;
}

function coverageRule(fieldId: string): Extract<FormRule, { type: "overrideFieldsOnChange" }> {
    const rule = formEntity.rules.find(
        (rule): rule is Extract<FormRule, { type: "overrideFieldsOnChange" }> =>
            rule.type === "overrideFieldsOnChange" && rule.fieldId === fieldId
    );
    if (!rule) throw new Error(`No rule for ${fieldId}`);
    return rule;
}

/** The "UN population coverage" text that the form rules compute for these answers. */
function computedCoverage(values: { covered: string; unPopulation: string }): string | undefined {
    const formState = withValues(initialFormState(), {
        sameAsUNPopulation: "0",
        populationCovered: values.covered,
        unPopulation: values.unPopulation,
    });
    const overrides = coverageRule("populationCovered").overrideFieldsCallback(formState, {});
    return overrides.find(override => override.id === "unPopulationCoverage")?.value as string | undefined;
}

/** Types the given texts into the form, saves through the repository, reads the stored values back, re-opens the form. */
async function roundTrip(typed: Partial<Record<NumberField, string>>) {
    const typedState = withValues(initialFormState(), { ...requiredAnswers, ...typed });
    const entity = mapFormStateToComponentAMCQuestionnaire({
        formState: typedState,
        formEntity: { ...formEntity, entity: undefined },
        orgUnitId: "orgUnit",
        period: "2024",
        editMode: false,
        options: options,
    });
    const { api, posted } = fakeComponentQuestionnaireApi();
    await new AMCQuestionnaireD2Repository(api).saveComponentQuestionnaire("te1", entity).toPromise();
    const stored = posted[0]?.events[0]?.dataValues ?? [];
    expect(stored.length).toBeGreaterThan(0);
    const readBack = mapD2EventToComponentAMCQuestionnaire({
        event: "event1",
        dataValues: stored,
    } as unknown as D2Event);
    return { entity, readBack, reopened: initialFormState(readBack) };
}

describe("Component AMC questionnaire zero and missing, form to store and back", () => {
    it("keeps typed zeros as 0 through save, read-back and the re-opened form", async () => {
        const { entity, readBack, reopened } = await roundTrip(
            Object.fromEntries(numberFields.map(field => [field, "0"]))
        );
        numberFields.forEach(field => {
            expect(entity[field]).toBe(0);
            expect(readBack[field]).toBe(0);
            expect(fieldValue(reopened, field)).toBe("0");
        });
    });

    it("keeps blank numbers missing through save, read-back and the re-opened form, never 0", async () => {
        const { entity, readBack, reopened } = await roundTrip({});
        numberFields.forEach(field => {
            expect(entity[field]).toBeUndefined();
            expect(readBack[field]).toBeUndefined();
            expect(fieldValue(reopened, field)).toBe("");
        });
    });

    it("keeps zero, a decimal and missing apart in one questionnaire", async () => {
        const { readBack, reopened } = await roundTrip({ populationCovered: "0", nationalCoverage: "12.5" });
        expect(readBack.populationCovered).toBe(0);
        expect(readBack.nationalCoverage).toBe(12.5);
        expect(readBack.unPopulationCoverage).toBeUndefined();
        expect(fieldValue(reopened, "populationCovered")).toBe("0");
        expect(fieldValue(reopened, "nationalCoverage")).toBe("12.5");
        expect(fieldValue(reopened, "unPopulationCoverage")).toBe("");
    });

    it("never lets invalid text become 0 or NaN on save", async () => {
        const { entity, readBack } = await roundTrip({ populationCovered: "abc", nationalCoverage: "   " });
        expect(entity.populationCovered).toBeUndefined();
        expect(entity.nationalCoverage).toBeUndefined();
        expect(readBack.populationCovered).toBeUndefined();
        expect(readBack.nationalCoverage).toBeUndefined();
    });
});

describe("Component AMC questionnaire form initialisation", () => {
    it.each(numberFields)("shows a stored 0 in %s as 0", field => {
        const entity = { ...(formEntity.entity ?? {}), [field]: 0 } as ComponentAMCQuestionnaireFormEntity["entity"];
        expect(fieldValue(initialFormState(entity), field)).toBe("0");
    });

    it.each(numberFields)("shows a missing %s as empty", field => {
        const entity = {
            ...(formEntity.entity ?? {}),
            [field]: undefined,
        } as ComponentAMCQuestionnaireFormEntity["entity"];
        expect(fieldValue(initialFormState(entity), field)).toBe("");
    });

    it("keeps a stored UN population of 0 and shows no load error for it", () => {
        const entity = { unPopulation: 0 } as ComponentAMCQuestionnaireFormEntity["entity"];
        const field = getFieldByIdFromSections(initialFormState(entity, 5000).sections, "unPopulation");
        expect(field?.value).toBe("0");
        expect(field && "helperText" in field ? field.helperText : undefined).toBeUndefined();
    });

    it("fills a missing UN population from the context, and flags an error when there is none", () => {
        const entity = { unPopulation: undefined } as ComponentAMCQuestionnaireFormEntity["entity"];
        expect(fieldValue(initialFormState(entity, 5000), "unPopulation")).toBe("5000");
        const none = getFieldByIdFromSections(initialFormState(entity).sections, "unPopulation");
        expect(none?.value).toBe("");
        expect(none && "helperText" in none ? none.helperText : undefined).toBeDefined();
    });
});

describe("Component AMC questionnaire population coverage rule", () => {
    it("computes 0.00 when 0 people are covered", () => {
        expect(computedCoverage({ covered: "0", unPopulation: "100" })).toBe("0.00");
    });

    it("computes a normal percentage", () => {
        expect(computedCoverage({ covered: "25", unPopulation: "100" })).toBe("25.00");
    });

    it("leaves the coverage empty, not 0.00, when the covered population is missing", () => {
        expect(computedCoverage({ covered: "", unPopulation: "100" })).toBe("");
    });

    it("leaves the coverage empty when the UN population is missing", () => {
        expect(computedCoverage({ covered: "25", unPopulation: "" })).toBe("");
    });

    it("leaves the coverage empty for 0 covered of a 0 UN population (NaN guard)", () => {
        expect(computedCoverage({ covered: "0", unPopulation: "0" })).toBe("");
    });

    // Pinned current behaviour, unchanged and outside this fix: a UN population of 0 with people covered divides by 0.
    it("gives Infinity for people covered of a 0 UN population (pre-existing, not changed here)", () => {
        expect(computedCoverage({ covered: "5", unPopulation: "0" })).toBe("Infinity");
    });
});
