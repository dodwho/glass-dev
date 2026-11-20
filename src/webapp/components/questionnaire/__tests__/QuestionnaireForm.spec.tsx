import { vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Future, FutureData } from "../../../../domain/entities/Future";
import { Question, Questionnaire } from "../../../../domain/entities/Questionnaire";
import QuestionnaireForm from "../QuestionnaireForm";

/*
 * B-19. "Set as completed" used to start the save of the answers and the completion at the same moment, without
 * waiting for the save: a questionnaire could be completed with answers that were never saved.
 */

const snackbar = { success: vi.fn(), error: vi.fn() };
const questionnaires = {
    get: vi.fn(),
    saveResponse: vi.fn(),
    setAsCompleted: vi.fn(),
};

vi.mock("@eyeseetea/d2-ui-components", async importOriginal => ({
    ...(await importOriginal<typeof import("@eyeseetea/d2-ui-components")>()),
    useSnackbar: () => snackbar,
}));
// The same objects on every render, like the real hooks: new ones would make the form read the questionnaire again.
const appContext = { compositionRoot: { questionnaires } };
const glassModule = { kind: "loaded", data: {} };
vi.mock("../../../contexts/app-context", () => ({ useAppContext: () => appContext }));
vi.mock("../../../hooks/useGlassModule", () => ({ useGlassModule: () => glassModule }));
vi.mock("../../../hooks/useGlassCaptureAccess", () => ({ useGlassCaptureAccess: () => true }));
vi.mock("../../page-header/PageHeader", () => ({ PageHeader: () => null }));
// Two buttons per question, so a test can type a valid or an invalid answer without the real widgets.
vi.mock("../QuestionRow", () => ({
    default: ({
        question,
        handleQuestionChange,
    }: {
        question: Question;
        handleQuestionChange: (question: Question) => void;
    }) => (
        <>
            <button onClick={() => handleQuestionChange({ ...question, value: "typed" } as Question)}>
                valid answer {question.id}
            </button>
            <button
                onClick={() =>
                    handleQuestionChange({ ...question, value: "bad", validationError: "Not a number" } as Question)
                }
            >
                invalid answer {question.id}
            </button>
        </>
    ),
}));

const questionnaire: Questionnaire = {
    id: "quest1",
    name: "Questionnaire",
    description: "",
    orgUnit: { id: "ou1" },
    year: "2024",
    isCompleted: false,
    isMandatory: true,
    rules: [],
    sections: [
        {
            title: "Section",
            code: "S",
            isVisible: true,
            questions: [{ id: "q1", code: "Q1", text: "Q1", type: "text", value: "" } as Question],
        },
    ],
};

/** A step the test finishes by hand. */
function manual<D>() {
    let finish: (data: D) => void = () => {};
    const future = Future.fromComputation<string, D>(resolve => {
        finish = resolve;
        return Future.noCancel;
    });
    return { future: future as FutureData<D>, finish: (data: D) => finish(data) };
}

const calls: string[] = [];
const validateAndUpdate = vi.fn();

function renderForm() {
    render(
        <QuestionnaireForm
            id="quest1"
            orgUnitId="ou1"
            year="2024"
            mode="edit"
            onBackClick={() => {}}
            onSave={() => {}}
            validateAndUpdateDataSubmissionStatus={validateAndUpdate}
        />
    );
}

const typeValidAnswer = async () => {
    fireEvent.click(await screen.findByText("valid answer q1"));
};
const completeButton = () => screen.getByText("Set as completed");
const settle = () => act(() => new Promise<void>(resolve => setTimeout(resolve, 20)));

beforeEach(() => {
    calls.length = 0;
    vi.clearAllMocks();
    questionnaires.get.mockImplementation(() => Future.success(questionnaire));
    questionnaires.saveResponse.mockImplementation(() => {
        calls.push("save answers");
        return Future.success(undefined);
    });
    questionnaires.setAsCompleted.mockImplementation(() => {
        calls.push("mark completed");
        return Future.success(undefined);
    });
});

describe("QuestionnaireForm: Set as completed (B-19)", () => {
    it("saves the typed answers first, then marks the questionnaire completed", async () => {
        renderForm();
        await typeValidAnswer();

        fireEvent.click(completeButton());
        await waitFor(() => expect(validateAndUpdate).toHaveBeenCalledTimes(1));

        expect(calls).toEqual(["save answers", "mark completed"]);
        expect(validateAndUpdate).toHaveBeenCalledWith(true, "quest1");
        expect(snackbar.error).not.toHaveBeenCalled();
    });

    it("does not mark the questionnaire completed while the save is still running", async () => {
        const slowSave = manual<void>();
        questionnaires.saveResponse.mockImplementation(() => {
            calls.push("save answers");
            return slowSave.future;
        });
        renderForm();
        await typeValidAnswer();

        fireEvent.click(completeButton());
        await settle();
        expect(calls).toEqual(["save answers"]);
        expect(validateAndUpdate).not.toHaveBeenCalled();

        slowSave.finish(undefined);
        await waitFor(() => expect(validateAndUpdate).toHaveBeenCalledTimes(1));
        expect(calls).toEqual(["save answers", "mark completed"]);
    });

    it("does not complete when the save fails, says so, and a retry saves again then completes", async () => {
        questionnaires.saveResponse.mockImplementationOnce(() => {
            calls.push("save answers");
            return Future.error("DHIS2 is down");
        });
        renderForm();
        await typeValidAnswer();

        fireEvent.click(completeButton());
        await waitFor(() => expect(snackbar.error).toHaveBeenCalledTimes(2));

        expect(calls).toEqual(["save answers"]);
        expect(validateAndUpdate).not.toHaveBeenCalled();
        expect(snackbar.error).toHaveBeenLastCalledWith(expect.stringContaining("was not completed"));
        // The answers are still waiting to be saved, so pressing the button again saves them again.
        fireEvent.click(completeButton());
        await waitFor(() => expect(validateAndUpdate).toHaveBeenCalledTimes(1));
        expect(calls).toEqual(["save answers", "save answers", "mark completed"]);
    });

    it("a second click while the save runs does not start a second save or a second completion", async () => {
        const slowSave = manual<void>();
        questionnaires.saveResponse.mockImplementation(() => {
            calls.push("save answers");
            return slowSave.future;
        });
        renderForm();
        await typeValidAnswer();

        const button = completeButton();
        fireEvent.click(button);
        fireEvent.click(button);
        fireEvent.click(button);
        await settle();
        slowSave.finish(undefined);
        await waitFor(() => expect(validateAndUpdate).toHaveBeenCalledTimes(1));
        await settle();

        expect(calls).toEqual(["save answers", "mark completed"]);
        expect(validateAndUpdate).toHaveBeenCalledTimes(1);
    });

    it("when only the completion fails the answers stay saved, and a retry completes once without saving again", async () => {
        questionnaires.setAsCompleted.mockImplementationOnce(() => {
            calls.push("mark completed");
            return Future.error("could not complete");
        });
        renderForm();
        await typeValidAnswer();

        fireEvent.click(completeButton());
        await waitFor(() => expect(snackbar.error).toHaveBeenCalledWith("could not complete"));
        expect(validateAndUpdate).not.toHaveBeenCalled();

        fireEvent.click(completeButton());
        await waitFor(() => expect(validateAndUpdate).toHaveBeenCalledTimes(1));
        expect(calls).toEqual(["save answers", "mark completed", "mark completed"]);
    });

    it("completes without saving when there is nothing unsaved", async () => {
        renderForm();
        await screen.findByText("valid answer q1");

        fireEvent.click(completeButton());
        await waitFor(() => expect(validateAndUpdate).toHaveBeenCalledTimes(1));

        expect(calls).toEqual(["mark completed"]);
    });

    it("does not complete, and does not save, while an unsaved answer is in error", async () => {
        renderForm();
        fireEvent.click(await screen.findByText("invalid answer q1"));

        fireEvent.click(completeButton());
        await settle();

        expect(calls).toEqual([]);
        expect(validateAndUpdate).not.toHaveBeenCalled();
        expect(snackbar.error).toHaveBeenCalledWith(expect.stringContaining("not valid"));
    });
});
