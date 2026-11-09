import { describe, expect, it } from "vitest";
import {
    BooleanQuestion,
    Question,
    Questionnaire,
    QuestionnaireRule,
    QuestionnarieM,
    SelectQuestion,
} from "../Questionnaire";

const rule: QuestionnaireRule = {
    type: "setQuestionsEnabled",
    dataElementCode: "NRL_DESIGNATED",
    questionCodes: ["NRL_PARTICIPATE_EQA"],
};

function designated(answer: "Yes" | "No" | undefined): SelectQuestion {
    const options = [
        { id: "yes", name: "Yes" },
        { id: "no", name: "No" },
    ];
    return {
        id: "NRL_DESIGNATED",
        code: "NRL_DESIGNATED",
        text: "NRL designated?",
        type: "select",
        options,
        value: options.find(option => option.name === answer),
    };
}

function participated(value: boolean | undefined): BooleanQuestion {
    return {
        id: "NRL_PARTICIPATE_EQA",
        code: "NRL_PARTICIPATE_EQA",
        text: "NRL participated in EQA?",
        type: "boolean",
        storeFalse: false,
        value,
    };
}

function build(answer: "Yes" | "No" | undefined, eqa: boolean | undefined): Questionnaire {
    return {
        id: "OYc0CihXiSn",
        name: "AMR",
        description: "",
        orgUnit: { id: "ou" },
        year: "2025",
        isCompleted: false,
        isMandatory: true,
        rules: [rule],
        sections: [
            {
                code: "AMR_OVERVIEW_Q2",
                title: "Q2",
                isVisible: true,
                questions: [designated(answer) as Question, participated(eqa) as Question],
            },
        ],
    };
}

const eqaQuestion = (q: Questionnaire) =>
    q.sections.flatMap(s => s.questions).find(x => x.code === "NRL_PARTICIPATE_EQA");

const designatedQuestion = (q: Questionnaire) =>
    q.sections.flatMap(s => s.questions).find(x => x.code === "NRL_DESIGNATED");

describe("setQuestionsEnabled rule", () => {
    it("disables the question and clears its answer when NRL is not designated", () => {
        const q = QuestionnarieM.applyRules(build("No", true));

        expect(eqaQuestion(q)?.disabled).toBe(true);
        expect(eqaQuestion(q)?.value).toBeUndefined();
    });

    it("keeps the answer and enables the question when NRL is designated", () => {
        const q = QuestionnarieM.applyRules(build("Yes", true));

        expect(eqaQuestion(q)?.disabled).toBe(false);
        expect(eqaQuestion(q)?.value).toBe(true);
    });

    it("disables the question while the designation is still unanswered", () => {
        const q = QuestionnarieM.applyRules(build(undefined, undefined));

        expect(eqaQuestion(q)?.disabled).toBe(true);
    });

    it("applies when the designation answer changes on screen", () => {
        let q = QuestionnarieM.applyRules(build("Yes", true));
        q = QuestionnarieM.updateQuestion(q, designated("No"));

        expect(eqaQuestion(q)?.disabled).toBe(true);
        expect(eqaQuestion(q)?.value).toBeUndefined();
    });

    it("leaves questions that are not listed in the rule unchanged", () => {
        const other: Question = { ...participated(true), id: "OTHER", code: "OTHER", text: "Other question" };
        const questionnaire = build("No", true);
        const section = questionnaire.sections[0];
        if (!section) throw new Error("Test questionnaire has no section");
        questionnaire.sections = [{ ...section, questions: [...section.questions, other] }];

        const q = QuestionnarieM.applyRules(questionnaire);
        const result = q.sections.flatMap(s => s.questions).find(x => x.code === "OTHER");

        expect(result).toEqual(other);
        expect(designatedQuestion(q)).toEqual(designated("No"));
    });
});

describe("getQuestionsClearedByRules", () => {
    it("returns the answered question that the rule has just emptied, so it can be saved", () => {
        const before = QuestionnarieM.applyRules(build("Yes", true));
        const after = QuestionnarieM.updateQuestion(before, designated("No"));

        expect(QuestionnarieM.getQuestionsClearedByRules(before, after).map(x => x.code)).toEqual([
            "NRL_PARTICIPATE_EQA",
        ]);
    });

    it("returns nothing when the question had no answer to clear", () => {
        const before = QuestionnarieM.applyRules(build("Yes", undefined));
        const after = QuestionnarieM.updateQuestion(before, designated("No"));

        expect(QuestionnarieM.getQuestionsClearedByRules(before, after)).toEqual([]);
    });

    it("returns nothing while the toggle stays Yes", () => {
        const before = QuestionnarieM.applyRules(build("Yes", true));
        const after = QuestionnarieM.updateQuestion(before, designated("Yes"));

        expect(QuestionnarieM.getQuestionsClearedByRules(before, after)).toEqual([]);
    });

    it("returns nothing when the questionnaire has no setQuestionsEnabled rule", () => {
        const before = { ...build("Yes", true), rules: [] };
        const after = { ...before, sections: before.sections.map(s => ({ ...s, questions: [designated("No")] })) };

        expect(QuestionnarieM.getQuestionsClearedByRules(before, after)).toEqual([]);
    });
});

describe("setSectionsVisibility rule (shares the toggle helper with setQuestionsEnabled)", () => {
    const visibilityRule: QuestionnaireRule = {
        type: "setSectionsVisibility",
        dataElementCode: "NRL_DESIGNATED",
        sectionCodes: ["AMR_OVERVIEW_Q2"],
    };
    const withVisibilityRule = (answer: "Yes" | "No" | undefined) => ({
        ...build(answer, true),
        rules: [visibilityRule],
    });

    it("shows the section and keeps answers when the toggle answers Yes", () => {
        const section = QuestionnarieM.applyRules(withVisibilityRule("Yes")).sections[0];

        expect(section?.isVisible).toBe(true);
        expect(section?.questions.find(x => x.code === "NRL_PARTICIPATE_EQA")?.value).toBe(true);
    });

    it("hides the section and clears its answers when the toggle answers No or is empty", () => {
        for (const answer of ["No", undefined] as const) {
            const section = QuestionnarieM.applyRules(withVisibilityRule(answer)).sections[0];

            expect(section?.isVisible).toBe(false);
            expect(section?.questions.every(x => x.value === undefined)).toBe(true);
        }
    });
});
