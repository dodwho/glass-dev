import { Future, FutureData } from "../../../../entities/Future";
import { GlassDocumentsRepository } from "../../../../repositories/GlassDocumentsRepository";
import { GlassUploadsRepository } from "../../../../repositories/GlassUploadsRepository";
import {
    EARLIER_IMPORT_STARTED,
    ID_LIST_NOT_SAVED,
    IMPORT_ALREADY_RUNNING,
    IMPORT_STOPPED_AFTER_ID_LIST,
    NO_UPLOAD_TO_IMPORT_INTO,
    saveIdListBeforeImport,
} from "../saveIdListBeforeImport";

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
        overrides?: Partial<Omit<Parameters<typeof saveIdListBeforeImport>[0], "importRecords">> & {
            importRecords?: () => FutureData<string>;
        }
    ) => FutureData<string>;
};

/** An uploads repository that remembers the id list it was given, like the real one. */
function setup(
    options: {
        saveDocument?: () => FutureData<string>;
        link?: () => FutureData<void>;
        existingListOf?: Record<string, string>;
        importRecords?: () => FutureData<string>;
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
            importRecords: () => {
                calls.push("import data");
                return options.importRecords ? options.importRecords() : Future.success("imported");
            },
            ...overrides,
        });

    return { calls, savedFiles, linkedIds, run };
}

const dataCalls = (calls: string[]) => calls.filter(call => call === "import data");

describe("saveIdListBeforeImport", () => {
    it("saves the id list, links it to the upload, and only then imports the data", async () => {
        const { calls, savedFiles, run } = setup();

        const { data, error } = await run().runAsync();

        expect(error).toBeUndefined();
        expect(data).toBe("imported");
        expect(calls).toEqual(["read upload", "save id list", "link id list to upload", "import data"]);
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
        expect(calls).toEqual(["read upload", "save id list", "link id list to upload", "import data"]);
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

    it("does not report success when the data import fails after the id list was saved", async () => {
        const { calls, run } = setup({ importRecords: () => Future.error("timeout") });

        const { data, error } = await run().runAsync();

        expect(data).toBeUndefined();
        expect(error).toBe(`${IMPORT_STOPPED_AFTER_ID_LIST} (timeout)`);
        expect(calls).toEqual(["read upload", "save id list", "link id list to upload", "import data"]);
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
            importRecords: () => {
                if (!failNext) return Future.success("imported");
                failNext = false;
                return Future.error("timeout");
            },
        });

        const first = await run().runAsync();
        const second = await run({ recordIds: ["new1", "new2"] }).runAsync();

        expect(first.error).toContain(IMPORT_STOPPED_AFTER_ID_LIST);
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
        const slowData = manual<string>();
        const { calls, run } = setup({ importRecords: () => slowData.future });
        const firstClick = run().runAsync();
        await new Promise(resolve => setTimeout(resolve, 20));

        const secondClick = await run().runAsync();

        expect(secondClick.error).toBe(IMPORT_ALREADY_RUNNING);
        slowData.finish("imported");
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
        const slowA = manual<string>();
        const tabA = setup({ importRecords: () => slowA.future });
        const tabB = setup();
        const importA = tabA.run({ uploadId: "tabA", recordIds: ["a1"] }).runAsync();
        await new Promise(resolve => setTimeout(resolve, 20));

        const importB = await tabB.run({ uploadId: "tabB", recordIds: ["b1"] }).runAsync();
        slowA.finish("imported A");

        expect(importB.data).toBe("imported");
        expect((await importA).data).toBe("imported A");
        expect(tabA.savedFiles.map(file => file.name)).toEqual(["tabA_eventIdsFile"]);
        expect(JSON.parse(await (tabA.savedFiles[0] as File).text())).toEqual(["a1"]);
        expect(tabB.savedFiles.map(file => file.name)).toEqual(["tabB_eventIdsFile"]);
        expect(JSON.parse(await (tabB.savedFiles[0] as File).text())).toEqual(["b1"]);
        localStorage.removeItem("primaryUploadId");
    });
});
