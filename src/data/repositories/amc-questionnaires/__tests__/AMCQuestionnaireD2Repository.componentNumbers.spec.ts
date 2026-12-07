import { describe, expect, it } from "vitest";
import { ComponentAMCQuestionnaire } from "../../../../domain/entities/amc-questionnaires/ComponentAMCQuestionnaire";
import { AMCQuestionnaireD2Repository } from "../AMCQuestionnaireD2Repository";
import { mapD2EventToComponentAMCQuestionnaire } from "../ComponentAMCQuestionnaireMapper";
import { D2Event } from "../D2Types";
import {
    dataElementIdByQuestion,
    fakeComponentQuestionnaireApi,
    PostedDataValue,
    PostedEvent,
} from "./fakeComponentQuestionnaireApi";

type NumberField = "unPopulation" | "populationCovered" | "nationalCoverage" | "unPopulationCoverage";
const numberFields: NumberField[] = ["unPopulation", "populationCovered", "nationalCoverage", "unPopulationCoverage"];

const requiredAnswers = {
    excludedSubstances: "NO",
    typeOfDataReported: "PRESC",
    sameAsUNPopulation: "0",
    coverageVolumeWithinTheStratum: "PROP_100",
    sourcesOfDataReported: "HOSP",
    antibacterialStratum: "PUB-H",
};

function questionnaire(numbers: Partial<Record<NumberField, number>>) {
    return new ComponentAMCQuestionnaire({
        id: "event1",
        status: "ACTIVE",
        antibacterialStratum: ["PUB-H"],
        antifungalStratum: [],
        antiviralStratum: [],
        antituberculosisStratum: [],
        antimalariaStratum: [],
        excludedSubstances: "NO",
        listOfExcludedSubstances: undefined,
        typeOfDataReported: "PRESC",
        procurementTypeOfDataReported: undefined,
        mixedTypeOfData: undefined,
        sourcesOfDataReported: ["HOSP"],
        commentsForDataSources: undefined,
        sameAsUNPopulation: "0",
        unPopulation: numbers.unPopulation,
        populationCovered: numbers.populationCovered,
        sourceOfNationalPopulation: undefined,
        nationalCoverage: numbers.nationalCoverage,
        unPopulationCoverage: numbers.unPopulationCoverage,
        commentOnNationalPopulation: undefined,
        coverageVolumeWithinTheStratum: "PROP_100",
        commentOnCoverageWithinTheStratum: undefined,
    });
}

async function save(numbers: Partial<Record<NumberField, number>>): Promise<PostedEvent> {
    const { api, posted } = fakeComponentQuestionnaireApi();
    const repository = new AMCQuestionnaireD2Repository(api);
    await repository.saveComponentQuestionnaire("te1", questionnaire(numbers)).toPromise();
    const event = posted[0]?.events[0];
    if (posted.length !== 1 || !event) throw new Error("Expected exactly one posted event");
    return event;
}

function sentValue(event: PostedEvent, field: NumberField) {
    return event.dataValues.find(dv => dv.dataElement === dataElementIdByQuestion[field])?.value;
}

function readBack(dataValues: PostedDataValue[]) {
    return mapD2EventToComponentAMCQuestionnaire({ event: "event1", dataValues } as unknown as D2Event);
}

describe("Component AMC questionnaire numbers through the repository", () => {
    describe.each(numberFields)("%s", field => {
        it("sends a zero as the text 0", async () => {
            expect(sentValue(await save({ [field]: 0 }), field)).toBe("0");
        });

        it("sends a missing value as empty text, never as 0", async () => {
            expect(sentValue(await save({}), field)).toBe("");
        });

        it("reads a stored 0 back as the number 0", async () => {
            const event = await save({ [field]: 0 });
            expect(readBack(event.dataValues)[field]).toBe(0);
        });

        it("reads a stored empty value, and an absent value, back as missing", async () => {
            const event = await save({});
            expect(readBack(event.dataValues)[field]).toBeUndefined();
            const withoutField = event.dataValues.filter(dv => dv.dataElement !== dataElementIdByQuestion[field]);
            expect(readBack(withoutField)[field]).toBeUndefined();
        });
    });

    it("keeps zero, a whole number, a decimal and missing apart in one round trip", async () => {
        const event = await save({ unPopulation: 0, populationCovered: 7, nationalCoverage: 12.5 });
        const result = readBack(event.dataValues);
        expect(result.unPopulation).toBe(0);
        expect(result.populationCovered).toBe(7);
        expect(result.nationalCoverage).toBe(12.5);
        expect(result.unPopulationCoverage).toBeUndefined();
    });

    it("sends a negative zero as 0 and a negative number as it is (no range rule exists)", async () => {
        const event = await save({ populationCovered: -0, nationalCoverage: -3 });
        expect(sentValue(event, "populationCovered")).toBe("0");
        expect(sentValue(event, "nationalCoverage")).toBe("-3");
    });

    // Pinned current behaviour of the read side, not a decision: a stored non-numeric text is not guarded
    // against NaN there (the form side is). DHIS2 numeric data elements do not accept such text.
    it("reads a stored non-numeric text as NaN (read side has no NaN guard)", () => {
        const dataValues = [
            ...Object.entries(requiredAnswers).map(([question, value]) => ({
                dataElement: dataElementIdByQuestion[question] ?? question,
                value,
            })),
            { dataElement: dataElementIdByQuestion.populationCovered ?? "populationCovered", value: "abc" },
        ];
        expect(Number.isNaN(readBack(dataValues).populationCovered)).toBe(true);
    });
});
