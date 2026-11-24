import { vi } from "vitest";
import { CancelableResponse } from "@eyeseetea/d2-api/repositories/CancelableResponse";
import { D2Api } from "@eyeseetea/d2-api/2.41";
import { Future } from "../../../../domain/entities/Future";
import { ImportSummary } from "../../../../domain/entities/data-entry/ImportSummary";
import { GlassDocumentsRepository } from "../../../../domain/repositories/GlassDocumentsRepository";
import { GlassUploadsRepository } from "../../../../domain/repositories/GlassUploadsRepository";
import { MetadataRepository } from "../../../../domain/repositories/MetadataRepository";
import { mapToImportSummary } from "../../../../domain/usecases/data-entry/ImportBLTemplateEventProgram";
import {
    IMPORT_OUTCOME_UNKNOWN,
    IMPORT_RESULT_UNREADABLE,
    saveIdListBeforeImport,
} from "../../../../domain/usecases/data-entry/utils/saveIdListBeforeImport";
import { importApiTracker } from "../importApiTracker";

/*
 * B-15 follow-up. The browser import, as the Individual, Fungal and AMC product imports run it: the id list is saved,
 * then the records are posted as a DHIS2 background job and the page waits for it (importApiTracker, waitForJob).
 * Only DHIS2 is faked. Each outcome must reach the page as what it is: a lost answer or failed wait is "outcome
 * unknown", a completed job with no readable summary is "result could not be read", and only DHIS2's own report
 * becomes a summary (with its rejection, or its counts).
 */

const tasks = "/system/tasks/TRACKER_IMPORT_JOB/job-1";
const summaries = "/system/taskSummaries/TRACKER_IMPORT_JOB/job-1";

type Answer = unknown | Error;

function fakeDhis2(params: { post: Answer; answers?: Record<string, Answer[]> }) {
    const calls: string[] = [];
    const respond = (answer: Answer) =>
        CancelableResponse.build({
            response: () =>
                answer instanceof Error
                    ? Promise.reject(answer)
                    : Promise.resolve({ status: 200, data: answer, headers: {} } as any),
        });
    const api = {
        tracker: {
            postAsync: () => {
                calls.push("post records");
                return respond(params.post);
            },
        },
        request: ({ url }: { url: string }) => {
            calls.push(url === tasks ? "check job" : url === summaries ? "read summary" : url);
            return respond(params.answers?.[url]?.shift());
        },
    } as unknown as D2Api;
    return { api, calls };
}

function runImport(api: D2Api, calls: string[]) {
    const glassDocumentsRepository = {
        save: () => {
            calls.push("save id list");
            return Future.success("idListDoc");
        },
    } as unknown as GlassDocumentsRepository;
    const glassUploadsRepository = {
        getById: (id: string) => Future.success({ id }),
        setEventListFileId: () => {
            calls.push("link id list");
            return Future.success(undefined);
        },
    } as unknown as GlassUploadsRepository;
    const metadataRepository = { getD2Ids: () => Future.success([]) } as unknown as MetadataRepository;

    return saveIdListBeforeImport<ImportSummary>({
        uploadId: "upload1",
        recordIds: ["tei000000a1", "tei000000a2"],
        moduleName: "AMR - Individual",
        glassDocumentsRepository,
        glassUploadsRepository,
        postRecords: () => importApiTracker(api, { trackedEntities: [] }, { action: "CREATE_AND_UPDATE", async: true }),
        summarise: report =>
            mapToImportSummary(report, "trackedEntity", metadataRepository).map(({ importSummary }) => importSummary),
    }).runAsync();
}

const accepted = { response: { id: "job-1" } };
const okReport = {
    status: "OK",
    validationReport: { errorReports: [], warningReports: [] },
    stats: { created: 2, updated: 0, deleted: 0, ignored: 0, total: 2 },
    bundleReport: {
        typeReportMap: {
            TRACKED_ENTITY: { objectReports: [{ uid: "tei000000a1" }, { uid: "tei000000a2" }] },
            EVENT: { objectReports: [] },
        },
    },
    message: "",
};
const rejection = {
    status: "ERROR",
    validationReport: {
        errorReports: [{ message: "Attribute value is not a valid option code", errorCode: "E1125", uid: "x" }],
        warningReports: [],
    },
    stats: { created: 0, updated: 0, deleted: 0, ignored: 2, total: 2 },
    bundleReport: { typeReportMap: { TRACKED_ENTITY: { objectReports: [] }, EVENT: { objectReports: [] } } },
    message: "",
};

describe("browser import outcomes, from DHIS2's answer to what the page is told", () => {
    beforeEach(() => vi.spyOn(console, "error").mockImplementation(() => {}));
    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it("lost answer to the post: outcome unknown, after the id list was saved", async () => {
        const { api, calls } = fakeDhis2({ post: new Error("socket hang up") });

        const { data, error } = await runImport(api, calls);

        expect(data).toBeUndefined();
        expect(error?.startsWith(IMPORT_OUTCOME_UNKNOWN)).toBe(true);
        expect(calls).toEqual(["save id list", "link id list", "post records"]);
    });

    it("status checks keep failing: outcome unknown (stopped polling does not prove the job ended)", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout"] });
        const fails = Array.from({ length: 5 }, () => new Error("socket hang up"));
        const { api, calls } = fakeDhis2({ post: accepted, answers: { [tasks]: fails } });

        const result = runImport(api, calls);
        for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(30_000);
        const { data, error } = await result;

        expect(data).toBeUndefined();
        expect(error?.startsWith(IMPORT_OUTCOME_UNKNOWN)).toBe(true);
        expect(calls.filter(call => call === "check job")).toHaveLength(5);
        expect(calls).not.toContain("read summary");
    });

    it("job completed but its summary cannot be read: says so, no rejection and no zero counts", async () => {
        const { api, calls } = fakeDhis2({
            post: accepted,
            answers: { [tasks]: [[{ completed: true }]], [summaries]: [null] },
        });

        const { data, error } = await runImport(api, calls);

        expect(data).toBeUndefined();
        expect(error).toBe(IMPORT_RESULT_UNREADABLE);
        expect(calls).toEqual(["save id list", "link id list", "post records", "check job", "read summary"]);
    });

    it("confirmed rejection: the page gets DHIS2's own errors and counts", async () => {
        const { api, calls } = fakeDhis2({
            post: accepted,
            answers: { [tasks]: [[{ completed: true }]], [summaries]: [rejection] },
        });

        const { data, error } = await runImport(api, calls);

        expect(error).toBeUndefined();
        expect(data?.status).toBe("ERROR");
        expect(data?.blockingErrors.map(({ error }) => error)).toEqual(["Attribute value is not a valid option code"]);
        expect(data?.importCount).toMatchObject({ imported: 0, ignored: 2, total: 2 });
    });

    it("successful import: the page gets DHIS2's counts", async () => {
        const { api, calls } = fakeDhis2({
            post: accepted,
            answers: { [tasks]: [[{ completed: false }], [{ completed: true }]], [summaries]: [okReport] },
        });

        const { data, error } = await runImport(api, calls);

        expect(error).toBeUndefined();
        expect(data?.status).toBe("SUCCESS");
        expect(data?.blockingErrors).toEqual([]);
        expect(data?.importCount).toMatchObject({ imported: 2, total: 2 });
    });
});
