import { Future, FutureData } from "../../../../entities/Future";
import { JOB_SUMMARY_MISSING_MESSAGE, TrackerImportResult } from "../../../../entities/data-entry/TrackerImportResult";
import { GlassDocumentsRepository } from "../../../../repositories/GlassDocumentsRepository";
import { GlassUploadsRepository } from "../../../../repositories/GlassUploadsRepository";
import {
    EARLIER_IMPORT_STARTED,
    ID_LIST_NOT_SAVED,
    IMPORT_ALREADY_RUNNING,
    IMPORT_OUTCOME_UNKNOWN,
    IMPORT_RESULT_UNREADABLE,
    NO_UPLOAD_TO_IMPORT_INTO,
    REMOVE_REFUSED_IMPORT_STARTED,
    refuseRemovalOfStartedImport,
    saveIdListBeforeImport,
} from "../saveIdListBeforeImport";

/** A DHIS2 import report; the fake summarise turns it into its message, so tests can tell reports apart. */
function report(label: string, overrides: Partial<TrackerImportResult> = {}): TrackerImportResult {
    return {
        status: "OK",
        message: label,
        stats: { created: 0, updated: 0, deleted: 0, ignored: 0, total: 0 },
        validationReport: { errorReports: [], warningReports: [] },
        bundleReport: { typeReportMap: { EVENT: { objectReports: [] }, TRACKED_ENTITY: { objectReports: [] } } },
        ...overrides,
    };
}

/** The app's stand-in for a completed job with no summary (TrackerPostResponseDefaultError). */
const missingSummary = report("", {
    status: "ERROR",
    validationReport: {
        errorReports: [{ message: JOB_SUMMARY_MISSING_MESSAGE, errorCode: "", uid: "" }],
        warningReports: [],
    },
});

/** A step the test finishes by hand, to hold the import at that step. */
function manual<D>() {
    let finish: (data: D) => void = () => {};
    let fail: (error: string) => void = () => {};
    const future = Future.fromComputation<string, D>((resolve, reject) => {
        finish = resolve;
        fail = reject;
        return Future.noCancel;
    });
    return { future: future as FutureData<D>, finish: (data: D) => finish(data), fail: (error: string) => fail(error) };
}

type Setup = {
    calls: string[];
    savedFiles: File[];
    linkedIds: Record<string, string>;
    run: (
        overrides?: Partial<Omit<Parameters<typeof saveIdListBeforeImport>[0], "postRecords" | "summarise">>
    ) => FutureData<string>;
};

/** An uploads repository that remembers the id list it was given, like the real one. */
function setup(
    options: {
        saveDocument?: () => FutureData<string>;
        link?: () => FutureData<void>;
        existingListOf?: Record<string, string>;
        postRecords?: () => FutureData<TrackerImportResult>;
        getById?: () => FutureData<{ id: string; eventListFileId?: string }>;
    } = {}
): Setup {
    const calls: string[] = [];
    const savedFiles: File[] = [];
    const linkedIds: Record<string, string> = { ...(options.existingListOf ?? {}) };

    const glassDocumentsRepository = {
        save: (file: File) => {
            calls.push("save id list");
            savedFiles.push(file);
            return options.saveDocument ? options.saveDocument() : Future.success("idListDoc");
        },
    } as unknown as GlassDocumentsRepository;

    const glassUploadsRepository = {
        getById: (id: string) => {
            calls.push("read upload");
            return options.getById ? options.getById() : Future.success({ id, eventListFileId: linkedIds[id] });
        },
        setEventListFileId: (id: string, fileId: string) => {
            calls.push("link id list to upload");
            const link = options.link ? options.link() : Future.success(undefined);
            return link.map(() => {
                linkedIds[id] = fileId;
            });
        },
    } as unknown as GlassUploadsRepository;

    const run: Setup["run"] = overrides =>
        saveIdListBeforeImport<string>({
            uploadId: "up1",
            recordIds: ["id1", "id2"],
            moduleName: "AMC",
            glassDocumentsRepository,
            glassUploadsRepository,
            postRecords: () => {
                calls.push("import data");
                return options.postRecords ? options.postRecords() : Future.success(report("imported"));
            },
            summarise: result => {
                calls.push("summarise");
                return Future.success(result.message);
            },
            ...overrides,
        });

    return { calls, savedFiles, linkedIds, run };
}

const dataCalls = (calls: string[]) => calls.filter(call => call === "import data");
const withoutSummarise = (calls: string[]) => calls.filter(call => call !== "summarise");

describe("saveIdListBeforeImport", () => {
    it("saves the id list, links it to the upload, and only then imports the data", async () => {
        const { calls, savedFiles, run } = setup();

        const { data, error } = await run().runAsync();

        expect(error).toBeUndefined();
        expect(data).toBe("imported");
        expect(calls).toEqual(["read upload", "save id list", "link id list to upload", "import data", "summarise"]);
        expect((savedFiles[0] as File).name).toBe("up1_eventIdsFile");
        expect(JSON.parse(await (savedFiles[0] as File).text())).toEqual(["id1", "id2"]);
    });

    it("waits for a slow id-list document before it imports", async () => {
        const slowDocument = manual<string>();
        const { calls, run } = setup({ saveDocument: () => slowDocument.future });
        const result = run().runAsync();

        await new Promise(resolve => setTimeout(resolve, 20));
        expect(calls).toEqual(["read upload", "save id list"]);
        expect(dataCalls(calls)).toHaveLength(0);

        slowDocument.finish("idListDoc");
        await result;
        expect(withoutSummarise(calls)).toEqual([
            "read upload",
            "save id list",
            "link id list to upload",
            "import data",
        ]);
    });

    it("waits for a slow link to the upload before it imports", async () => {
        const slowLink = manual<void>();
        const { calls, run } = setup({ link: () => slowLink.future });
        const result = run().runAsync();

        await new Promise(resolve => setTimeout(resolve, 20));
        expect(calls).toEqual(["read upload", "save id list", "link id list to upload"]);

        slowLink.finish(undefined);
        await result;
        expect(dataCalls(calls)).toHaveLength(1);
    });

    it("does not import when the id-list document cannot be saved, and says what to do", async () => {
        const { calls, run } = setup({ saveDocument: () => Future.error("DHIS2 is down") });

        const { data, error } = await run().runAsync();

        expect(data).toBeUndefined();
        expect(error).toBe(`${ID_LIST_NOT_SAVED} (DHIS2 is down)`);
        expect(calls).toEqual(["read upload", "save id list"]);
    });

    it("does not import when the id list cannot be linked to the upload", async () => {
        const { calls, run } = setup({ link: () => Future.error("write refused") });

        const { error } = await run().runAsync();

        expect(error).toBe(`${ID_LIST_NOT_SAVED} (write refused)`);
        expect(dataCalls(calls)).toHaveLength(0);
    });

    it("does not import when the upload cannot be read", async () => {
        const { calls, run } = setup({ getById: () => Future.error("not found") });

        const { error } = await run().runAsync();

        expect(error).toBe(`${NO_UPLOAD_TO_IMPORT_INTO} (not found)`);
        expect(calls).toEqual(["read upload"]);
    });

    it("does nothing when there is no upload id", async () => {
        const { calls, run } = setup();

        const nothing = await run({ uploadId: undefined }).runAsync();
        const empty = await run({ uploadId: "" }).runAsync();

        expect(nothing.error).toBe(NO_UPLOAD_TO_IMPORT_INTO);
        expect(empty.error).toBe(NO_UPLOAD_TO_IMPORT_INTO);
        expect(calls).toEqual([]);
    });

    it("a post or wait that fails after the id list was saved is an unknown outcome, never a summary", async () => {
        const { calls, run } = setup({ postRecords: () => Future.error("timeout") });

        const { data, error } = await run().runAsync();

        expect(data).toBeUndefined();
        expect(error).toBe(`${IMPORT_OUTCOME_UNKNOWN} (timeout)`);
        // No summary is made from it: no zero counts, no rejection.
        expect(calls).toEqual(["read upload", "save id list", "link id list to upload", "import data"]);
    });

    it("the unknown-outcome message says not to delete or upload again yet, and to contact the GLASS team", () => {
        expect(IMPORT_OUTCOME_UNKNOWN).toContain("Do not delete this upload and do not upload the file again yet");
        expect(IMPORT_OUTCOME_UNKNOWN).toContain("contact the GLASS team");
        expect(IMPORT_OUTCOME_UNKNOWN).not.toMatch(/Delete this upload in the list of uploads/);
    });

    it("a completed job whose summary could not be read says so, never a rejection or zero counts", async () => {
        const { calls, run } = setup({ postRecords: () => Future.success(missingSummary) });

        const { data, error } = await run().runAsync();

        expect(data).toBeUndefined();
        expect(error).toBe(IMPORT_RESULT_UNREADABLE);
        expect(calls).not.toContain("summarise");
    });

    it("a real DHIS2 rejection is summarised as it is (the page shows DHIS2's own errors)", async () => {
        const rejection = report("rejected", {
            status: "ERROR",
            validationReport: {
                errorReports: [{ message: "Value is not a valid option code", errorCode: "E1125", uid: "abc" }],
                warningReports: [],
            },
        });
        const { run } = setup({ postRecords: () => Future.success(rejection) });

        const { data, error } = await run().runAsync();

        expect(error).toBeUndefined();
        expect(data).toBe("rejected");
    });

    it("a real report that carries the stand-in's message but an error code is still DHIS2's report", async () => {
        const real = report("real", {
            status: "ERROR",
            validationReport: {
                errorReports: [{ message: JOB_SUMMARY_MISSING_MESSAGE, errorCode: "E9999", uid: "x" }],
                warningReports: [],
            },
        });
        const { run } = setup({ postRecords: () => Future.success(real) });

        expect((await run().runAsync()).data).toBe("real");
    });

    it("retry after an id-list failure imports exactly once", async () => {
        let failNext = true;
        const { calls, run } = setup({
            saveDocument: () => {
                if (!failNext) return Future.success("idListDoc");
                failNext = false;
                return Future.error("DHIS2 is down");
            },
        });

        const first = await run().runAsync();
        const second = await run().runAsync();

        expect(first.error).toContain(ID_LIST_NOT_SAVED);
        expect(second.data).toBe("imported");
        expect(dataCalls(calls)).toHaveLength(1);
    });

    it("retry after a data failure is refused, so the data is not stored twice", async () => {
        let failNext = true;
        const { calls, savedFiles, run } = setup({
            postRecords: () => {
                if (!failNext) return Future.success(report("imported"));
                failNext = false;
                return Future.error("timeout");
            },
        });

        const first = await run().runAsync();
        const second = await run({ recordIds: ["new1", "new2"] }).runAsync();

        expect(first.error).toContain(IMPORT_OUTCOME_UNKNOWN);
        expect(second.error).toBe(EARLIER_IMPORT_STARTED);
        expect(dataCalls(calls)).toHaveLength(1);
        // The first list is still the one on the upload, so a delete of the upload finds the first attempt's records.
        expect(savedFiles).toHaveLength(1);
    });

    it("refuses an upload that already has an id list from an earlier import", async () => {
        const { calls, run } = setup({ existingListOf: { up1: "earlierDoc" } });

        const { error } = await run().runAsync();

        expect(error).toBe(EARLIER_IMPORT_STARTED);
        expect(calls).toEqual(["read upload"]);
    });

    it("a second click while the import is running does not start a second import", async () => {
        const slowData = manual<TrackerImportResult>();
        const { calls, run } = setup({ postRecords: () => slowData.future });
        const firstClick = run().runAsync();
        await new Promise(resolve => setTimeout(resolve, 20));

        const secondClick = await run().runAsync();

        expect(secondClick.error).toBe(IMPORT_ALREADY_RUNNING);
        slowData.finish(report("imported"));
        expect((await firstClick).data).toBe("imported");
        expect(dataCalls(calls)).toHaveLength(1);
        expect(calls.filter(call => call === "save id list")).toHaveLength(1);
    });

    it("two clicks started in the same moment still import once", async () => {
        const { calls, run } = setup();

        const [a, b] = await Promise.all([run().runAsync(), run().runAsync()]);

        expect([a.data, b.data].filter(Boolean)).toHaveLength(1);
        // With instant fakes the first import may already be finished: then its saved id list refuses the second.
        expect([IMPORT_ALREADY_RUNNING, EARLIER_IMPORT_STARTED]).toContain(a.error ?? b.error);
        expect(dataCalls(calls)).toHaveLength(1);
    });

    it("lets the same upload be imported again once a stopped import released it (cancelled before the data)", async () => {
        const slowDocument = manual<string>();
        const first = setup({ saveDocument: () => slowDocument.future });
        const cancel = first.run().run(
            () => {},
            () => {}
        );
        await new Promise(resolve => setTimeout(resolve, 20));

        cancel();
        const second = setup();
        const { data } = await second.run().runAsync();

        expect(dataCalls(first.calls)).toHaveLength(0);
        expect(data).toBe("imported");
    });

    it("keeps two tabs apart: each upload gets its own list and its own import, whatever the shared storage holds", async () => {
        localStorage.setItem("primaryUploadId", "tabB");
        const slowA = manual<TrackerImportResult>();
        const tabA = setup({ postRecords: () => slowA.future });
        const tabB = setup();
        const importA = tabA.run({ uploadId: "tabA", recordIds: ["a1"] }).runAsync();
        await new Promise(resolve => setTimeout(resolve, 20));

        const importB = await tabB.run({ uploadId: "tabB", recordIds: ["b1"] }).runAsync();
        slowA.finish(report("imported A"));

        expect(importB.data).toBe("imported");
        expect((await importA).data).toBe("imported A");
        expect(tabA.savedFiles.map(file => file.name)).toEqual(["tabA_eventIdsFile"]);
        expect(JSON.parse(await (tabA.savedFiles[0] as File).text())).toEqual(["a1"]);
        expect(tabB.savedFiles.map(file => file.name)).toEqual(["tabB_eventIdsFile"]);
        expect(JSON.parse(await (tabB.savedFiles[0] as File).text())).toEqual(["b1"]);
        localStorage.removeItem("primaryUploadId");
    });
});

describe("refuseRemovalOfStartedImport (Remove file on the upload page)", () => {
    it("refuses an upload with an id list, or with a calculated-data list", () => {
        expect(refuseRemovalOfStartedImport({ eventListFileId: "doc" })).toBe(REMOVE_REFUSED_IMPORT_STARTED);
        expect(refuseRemovalOfStartedImport({ calculatedEventListFileId: "doc" })).toBe(REMOVE_REFUSED_IMPORT_STARTED);
    });

    it("lets an upload with no list be removed", () => {
        expect(refuseRemovalOfStartedImport({})).toBeUndefined();
        expect(refuseRemovalOfStartedImport({ eventListFileId: "" })).toBeUndefined();
    });

    it("does not send the user to the data-aware Delete when the outcome may be unknown", () => {
        expect(REMOVE_REFUSED_IMPORT_STARTED).toContain("Do not upload the file again yet");
        expect(REMOVE_REFUSED_IMPORT_STARTED).toContain("contact the GLASS team");
        expect(EARLIER_IMPORT_STARTED).toContain("contact the GLASS team first");
    });
});
