import _ from "lodash";
import { LinearProgress, makeStyles } from "@material-ui/core";
import React, { useCallback, useMemo, useRef } from "react";
import { useSnackbar } from "@eyeseetea/d2-ui-components";
import i18n from "@eyeseetea/d2-ui-components/locales";
import { Id } from "../../../domain/entities/Base";
import { Question, QuestionnaireBase, QuestionnarieM } from "../../../domain/entities/Questionnaire";
import { DataTable, TableHead, DataTableRow, DataTableColumnHeader, TableBody } from "@dhis2/ui";
import QuestionRow from "./QuestionRow";
import { PageHeader } from "../page-header/PageHeader";
import styled from "styled-components";
import { QuestionnaireActions } from "./QuestionnaireActions";
import { useSaveQuestionnaire } from "./hooks/useSaveQuestionnaire";
import { useQuestionnaire } from "./hooks/useQuestionnaire";

export interface QuestionnarieFormProps {
    id: Id;
    orgUnitId: Id;
    year: string;
    mode: "show" | "edit";
    onBackClick(): void;
    onSave(questionnaire: QuestionnaireBase): void;
    validateAndUpdateDataSubmissionStatus(complete: boolean, questionnaireId: string): void;
}

const QuestionnaireForm: React.FC<QuestionnarieFormProps> = props => {
    const { onBackClick, mode } = props;

    const [questionnaire, selector, actions, isSaving] = useQuestionnaire(props);
    const { isSavingQuestionnaire, questionsToSave, setQuestionsToSave, saveQuestionnaire } =
        useSaveQuestionnaire(selector);

    const snackbar = useSnackbar();
    // Set at the click, not after a render: a second click in the same moment must not start a second completion.
    const isCompleting = useRef(false);
    const classes = useStyles();
    const disabled = questionnaire?.isCompleted ? true : mode === "show";

    const handleQuestionChange = useCallback(
        (newQuestion: Question) => {
            actions.setQuestion(newQuestion);

            // Answers emptied by a rule (e.g. Q3 when Q2 becomes No) must be saved too, or DHIS2 keeps the old value
            const clearedByRules = questionnaire
                ? QuestionnarieM.getQuestionsClearedByRules(
                      questionnaire,
                      QuestionnarieM.updateQuestion(questionnaire, newQuestion)
                  )
                : [];

            setQuestionsToSave(prevState =>
                _.unionBy([newQuestion, ...clearedByRules], prevState, question => question.id)
            );
        },
        [actions, questionnaire, setQuestionsToSave]
    );

    const validationErrors = useMemo(() => {
        return questionnaire?.sections.flatMap(section =>
            _(section.questions)
                .map(question => (question.validationError ? question.validationError : undefined))
                .compact()
                .value()
        );
    }, [questionnaire]);

    const disableSave = _.isEmpty(questionsToSave) || !_.isEmpty(validationErrors) || isSavingQuestionnaire;

    // Completing needs the answers to be saved first: the questionnaire is marked completed only after the save
    // succeeded. If the save fails, the questionnaire stays incomplete and the unsaved answers stay on screen.
    // There is no transaction across the save and the completion: a failure of the completion itself leaves the
    // answers saved and the questionnaire incomplete, and the user presses the button again.
    const setAsCompleted = (complete: boolean) => {
        if (isCompleting.current) return;

        const finish = () => {
            isCompleting.current = false;
        };
        const markCompleted = () =>
            actions.setAsCompleted(complete, {
                onSuccess: () => {
                    finish();
                    props.validateAndUpdateDataSubmissionStatus(complete, selector.id);
                },
                onError: finish,
            });

        if (!complete || _.isEmpty(questionsToSave)) {
            isCompleting.current = true;
            markCompleted();
            return;
        }

        if (!_.isEmpty(validationErrors)) {
            snackbar.error(
                i18n.t(
                    "The questionnaire was not completed: some answers are not valid, so they cannot be saved. Correct the answers marked in error, then try again."
                )
            );
            return;
        }

        isCompleting.current = true;
        saveQuestionnaire({
            onSuccess: markCompleted,
            onError: () => {
                finish();
                snackbar.error(
                    i18n.t(
                        "The questionnaire was not completed because the answers could not be saved. Your answers are still on the screen: press Save Questionnaire, then Set as completed again."
                    )
                );
            },
        });
    };

    if (!questionnaire) return <LinearProgress />;

    return (
        <FormWrapper>
            <PageHeader title={questionnaire.name} onBackClick={onBackClick} />
            <QuestionnaireActions
                description={questionnaire.description}
                isCompleted={questionnaire.isCompleted}
                isSaving={isSaving}
                mode={mode}
                setAsCompleted={complete => setAsCompleted(complete)}
                saveQuestionnaireActions={{
                    saveQuestionnaire: () => saveQuestionnaire(),
                    disableSave: disableSave,
                    isSavingQuestionnaire: isSavingQuestionnaire,
                }}
            />
            {questionnaire.sections.map(section => {
                if (!section.isVisible) return null;

                return (
                    <div key={section.title} className={classes.wrapper}>
                        <DataTable>
                            <TableHead>
                                <DataTableRow>
                                    <DataTableColumnHeader colSpan="2">
                                        <span className={classes.header}>{section.title}</span>
                                    </DataTableColumnHeader>
                                </DataTableRow>
                            </TableHead>

                            <TableBody>
                                {section.questions.map(question => (
                                    <QuestionRow
                                        key={question.id}
                                        selector={selector}
                                        disabled={disabled || !!question.disabled}
                                        question={question}
                                        handleQuestionChange={handleQuestionChange}
                                    />
                                ))}
                            </TableBody>
                        </DataTable>
                    </div>
                );
            })}
            <div className="desc-display">
                <span className="desc">{questionnaire.description}</span>
            </div>
        </FormWrapper>
    );
};

const FormWrapper = styled.div`
    gap: 0px;

    .desc {
        margin-left: 14px;
        white-space: pre-wrap;
    }

    .desc-display * {
        display: block;
    }
`;

export const useStyles = makeStyles({
    wrapper: { margin: 10 },
    header: { fontWeight: "bold" as const },
    center: { display: "table", margin: "0 auto" },
});

export default React.memo(QuestionnaireForm);
