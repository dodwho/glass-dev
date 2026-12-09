import { afterEach, beforeEach, vi } from "vitest";
import { Future } from "../../../entities/Future";
import { TrackerEvent } from "../../../entities/TrackedEntityInstance";
import { TrackerImportResult } from "../../../entities/data-entry/TrackerImportResult";
import { EGASP_PROGRAM_ID } from "../../../entities/GlassMetadataReferences";
import { ImportBLTemplateEventProgram } from "../ImportBLTemplateEventProgram";

/*
 * B-15 for the EGASP and AMC substance import (ImportBLTemplateEventProgram.import): the list of event ids is saved
 * and linked to the upload before the events are posted. The file reading and the checks have their own tests; here
 * they are replaced, to test the order of the writes.
 */

vi.mock("../../../utils/ExcelReader", () => ({
    ExcelReader: class {
        readTemplate = async () => ({ type: "programs", dataEntries: [] });
    },
}));

const okResult = {
    status: "OK",
    stats: { created: 2, updated: 0, deleted: 0, ignored: 0, total: 2 },
    validationReport: { errorReports: [], warningReports: [] },
    bundleReport: { typeReportMap: { EVENT: { objectReports: [] } } },
} as unknown as TrackerImportResult;

function setup(
    options: {
        saveIdListError?: string;
        linkIdListError?: string;
        storedListId?: string;
        importResult?: ReturnType<typeof Future.success>;
    } = {}
) {
    const calls: string[] = [];
    // Set when the list is linked to the upload, so a second call sees the upload as the record would show it.
    let linkedListId: string | undefined = options.storedListId;
    let saveAttempts = 0;
    const savedLists: string[] = [];
    const postedEventIds: string[][] = [];
    const events = [{ event: "6" }, { event: "9" }] as TrackerEvent[];

    const useCase = new ImportBLTemplateEventProgram(
        {
            loadTemplate: () => Future.success("template"),
            loadTemplateFromArrayBuffer: () => Future.success("template"),
        } as never,
        { getProgram: () => Future.success({ dataElements: [] }) } as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never
    );
    // The repositories above are replaced one by one, so the calls can be recorded in one place.
    Object.assign(useCase, {
        glassDocumentsRepository: {
            save: (file: File) => {
                saveAttempts += 1;
                calls.push("save id list");
                if (options.saveIdListError) return Future.error(options.saveIdListError);
                return Future.fromPromise(file.text()).map(text => {
                    savedLists.push(text);
                    return "idListDoc";
                });
            },
        },
        glassUploadsRepository: {
            getById: () => Future.success({ id: "up1", eventListFileId: linkedListId }),
            setEventListFileId: (_id: string, fileId: string) => {
                calls.push("link id list to upload");
                if (options.linkIdListError) return Future.error(options.linkIdListError);
                linkedListId = fileId;
                return Future.success(undefined);
            },
        },
        dhis2EventsDefaultRepository: {
            import: (request: { events: TrackerEvent[] }) => {
                calls.push("import data");
                postedEventIds.push(request.events.map(event => event.event));
                return options.importResult ?? Future.success(okResult);
            },
        },
        metadataRepository: { getD2Ids: () => Future.success([]) },
    });
    vi.spyOn(useCase as any, "buildEventsPayload").mockReturnValue(Future.success(events));
    vi.spyOn(useCase as any, "validateEvents").mockReturnValue(
        Future.success({ events, blockingErrors: [], nonBlockingErrors: [] })
    );

    const run = (programId = EGASP_PROGRAM_ID) =>
        useCase
            .import(
                new File([], "file.xlsx"),
                "CREATE_AND_UPDATE",
                undefined,
                "EGASP",
                "ou1",
                "ou",
                "2024",
                programId,
                "up1"
            )
            .runAsync();
    const runAsBuffer = (programId = EGASP_PROGRAM_ID) =>
        useCase
            .importAsBuffer(
                new ArrayBuffer(8),
                "CREATE_AND_UPDATE",
                undefined,
                "AMC",
                "ou1",
                "ou",
                "2024",
                programId,
                "up1"
            )
            .runAsync();
    return { run, runAsBuffer, calls, savedLists, postedEventIds, saveAttempts: () => saveAttempts };
}

describe("ImportBLTemplateEventProgram.import: the id list before the events (B-15)", () => {
    beforeEach(() => {
        vi.spyOn(console, "debug").mockImplementation(() => {});
    });
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("saves the ids it gave the events, links them to the upload, and only then posts those same events", async () => {
        const { run, calls, savedLists, postedEventIds } = setup();

        const { data, error } = await run();

        expect(error).toBeUndefined();
        expect(data?.status).toBe("SUCCESS");
        expect(calls).toEqual(["save id list", "link id list to upload", "import data"]);
        expect(JSON.parse(savedLists[0] as string)).toEqual(postedEventIds[0]);
        expect(postedEventIds[0]).toHaveLength(2);
        expect(postedEventIds[0]?.every(id => /^[A-Za-z][A-Za-z0-9]{10}$/.test(id))).toBe(true);
    });

    it("posts no events when the id list cannot be saved", async () => {
        const { run, calls, postedEventIds } = setup({ saveIdListError: "DHIS2 is down" });

        const { data, error } = await run();

        expect(data).toBeUndefined();
        expect(error).toContain("could not be saved");
        expect(postedEventIds).toEqual([]);
        expect(calls).toEqual(["save id list"]);
    });

    it("does not report success when posting the events fails after the list was saved", async () => {
        const { run, calls } = setup({ importResult: Future.error("network error") });

        const { data, error } = await run();

        expect(data).toBeUndefined();
        expect(error).toContain("network error");
        expect(calls).toEqual(["save id list", "link id list to upload", "import data"]);
    });
});

describe("ImportBLTemplateEventProgram.importAsBuffer: the id list before the events (operator script, AMC substance)", () => {
    beforeEach(() => {
        vi.spyOn(console, "debug").mockImplementation(() => {});
    });
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("saves the ids it gave the events, links them to the upload, and only then posts those same events", async () => {
        const { runAsBuffer, calls, savedLists, postedEventIds } = setup();

        const { data, error } = await runAsBuffer();

        expect(error).toBeUndefined();
        expect(data?.status).toBe("SUCCESS");
        expect(calls).toEqual(["save id list", "link id list to upload", "import data"]);
        expect(JSON.parse(savedLists[0] as string)).toEqual(postedEventIds[0]);
        expect(postedEventIds[0]).toHaveLength(2);
        expect(postedEventIds[0]?.every(id => /^[A-Za-z][A-Za-z0-9]{10}$/.test(id))).toBe(true);
    });

    // A document whose sharing is not confirmed, or whose group is missing, makes the repository's save fail.
    it("posts no events when the id list cannot be saved, and does not retry the save", async () => {
        const { runAsBuffer, calls, postedEventIds, saveAttempts } = setup({
            saveIdListError: "No sharing group is configured for module AMC",
        });

        const { data, error } = await runAsBuffer();

        expect(data).toBeUndefined();
        expect(error).toContain("could not be saved");
        expect(error).toContain("No sharing group");
        expect(postedEventIds).toEqual([]);
        expect(saveAttempts()).toBe(1);
        expect(calls).toEqual(["save id list"]);
    });

    it("posts no events when the list was saved but could not be linked to the upload", async () => {
        const { runAsBuffer, calls, postedEventIds } = setup({ linkIdListError: "upload record not writable" });

        const { data, error } = await runAsBuffer();

        expect(data).toBeUndefined();
        expect(error).toContain("could not be saved");
        expect(postedEventIds).toEqual([]);
        expect(calls).toEqual(["save id list", "link id list to upload"]);
    });

    it("reports an unknown outcome and keeps the list when the post fails or times out", async () => {
        const { runAsBuffer, calls } = setup({ importResult: Future.error("timeout while waiting for the job") });

        const { data, error } = await runAsBuffer();

        expect(data).toBeUndefined();
        expect(error).toContain("could not confirm whether this import finished");
        expect(calls).toEqual(["save id list", "link id list to upload", "import data"]);
    });

    it("does not post a second time for the same upload after a failed or unknown post", async () => {
        const { runAsBuffer, postedEventIds, saveAttempts } = setup({ importResult: Future.error("network error") });

        await runAsBuffer();
        const second = await runAsBuffer();

        expect(second.data).toBeUndefined();
        expect(second.error).toContain("already started");
        expect(postedEventIds).toHaveLength(1);
        expect(saveAttempts()).toBe(1);
    });

    it("refuses an upload that already has a list, posting nothing and saving no second list", async () => {
        const { runAsBuffer, postedEventIds, saveAttempts } = setup({ storedListId: "list-of-an-earlier-attempt" });

        const { error } = await runAsBuffer();

        expect(error).toContain("already started");
        expect(postedEventIds).toEqual([]);
        expect(saveAttempts()).toBe(0);
    });
});
