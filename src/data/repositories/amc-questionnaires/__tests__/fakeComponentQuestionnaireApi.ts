import { CancelableResponse } from "@eyeseetea/d2-api/repositories/CancelableResponse";
import { D2Api } from "../../../../types/d2-api";
import { codesByComponentAMCQuestionnaire, ComponentAMCQuestionnaireByTEAIds } from "../AMCQuestionnaireConstants";

// Test double for the DHIS2 boundary only (api.models, api.tracker, api.request). The repository, importApiTracker,
// waitForJob and the mappers that run against it are the production code.

export const dataElementIdByQuestion: Record<string, string> = Object.fromEntries(
    Object.entries(ComponentAMCQuestionnaireByTEAIds).map(([id, question]) => [question, id])
);

const stage = {
    id: "stage",
    programStageDataElements: Object.entries(codesByComponentAMCQuestionnaire).map(([question, code]) => ({
        dataElement: { id: dataElementIdByQuestion[question], code, name: code },
    })),
};

const trackedEntity = {
    trackedEntity: "te1",
    orgUnit: "ou1",
    enrollments: [{ enrollment: "en1" }],
};

function response<Data>(data: Data) {
    return CancelableResponse.build({ response: () => Promise.resolve({ status: 200, data, headers: {} }) });
}

export type PostedDataValue = { dataElement: string; value: string };
export type PostedEvent = { event: string; dataValues: PostedDataValue[] };

export function fakeComponentQuestionnaireApi(): { api: D2Api; posted: { events: PostedEvent[] }[] } {
    const posted: { events: PostedEvent[] }[] = [];
    const api = {
        models: { programStages: { get: () => response({ objects: [stage] }) } },
        tracker: {
            trackedEntities: { get: () => response({ instances: [trackedEntity] }) },
            postAsync: (_params: unknown, request: { events: PostedEvent[] }) => {
                posted.push(request);
                return response({ response: { id: "job1" } });
            },
        },
        request: ({ url }: { url: string }) =>
            response(
                url.startsWith("/system/tasks")
                    ? [{ completed: true }]
                    : {
                          status: "OK",
                          validationReport: { errorReports: [] },
                          bundleReport: { typeReportMap: { EVENT: { objectReports: [{ uid: "event1" }] } } },
                      }
            ),
    } as unknown as D2Api;
    return { api, posted };
}
