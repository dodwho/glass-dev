import { useSnackbar } from "@eyeseetea/d2-ui-components";
import { Question, QuestionnaireSelector } from "../../../../domain/entities/Questionnaire";
import { useAppContext } from "../../../contexts/app-context";
import { useBooleanState } from "../../../hooks/useBooleanState";
import { useCallback, useState } from "react";
import { useCallbackEffect } from "../../../hooks/useCallbackEffect";

export type SaveQuestionnaireOptions = {
    /** Called only after the answers were saved. */
    onSuccess?: () => void;
    /** Called when the save failed: the unsaved answers are kept, so the save can be tried again. */
    onError?: () => void;
};

export function useSaveQuestionnaire(questionnaire: QuestionnaireSelector) {
    const { compositionRoot } = useAppContext();
    const snackbar = useSnackbar();
    const [isSavingQuestionnaire, savingActions] = useBooleanState(false);
    const [questionsToSave, setQuestionsToSave] = useState<Question[]>([]);

    const saveQuestionnaire = useCallbackEffect(
        useCallback(
            (options?: SaveQuestionnaireOptions) => {
                savingActions.enable();

                return compositionRoot.questionnaires.saveResponse(questionnaire, questionsToSave).run(
                    () => {
                        savingActions.disable();
                        setQuestionsToSave([]);
                        snackbar.success("Questionnaire saved successfully");
                        options?.onSuccess?.();
                    },
                    err => {
                        savingActions.disable();
                        console.error(err);
                        snackbar.error(err);
                        options?.onError?.();
                    }
                );
            },
            [compositionRoot.questionnaires, questionnaire, questionsToSave, savingActions, snackbar]
        )
    );

    return {
        isSavingQuestionnaire: isSavingQuestionnaire,
        questionsToSave: questionsToSave,
        saveQuestionnaire: saveQuestionnaire,
        setQuestionsToSave: setQuestionsToSave,
    };
}
