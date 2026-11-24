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

function setup(options: { saveIdListError?: string; importResult?: ReturnType<typeof Future.success> } = {}) {
    const calls: string[] = [];
    const savedLists: string[] = [];
    const postedEventIds: string[][] = [];
    const events = [{ event: "6" }, { event: "9" }] as TrackerEvent[];

    const useCase = new ImportBLTemplateEventProgram(
        { loadTemplate: () => Future.success("template") } as never,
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
                calls.push("save id list");
                if (options.saveIdListError) return Future.error(options.saveIdListError);
                return Future.fromPromise(file.text()).map(text => {
                    savedLists.push(text);
                    return "idListDoc";
                });
            },
        },
        glassUploadsRepository: {
            getById: () => Future.success({ id: "up1" }),
            setEventListFileId: () => {
                calls.push("link id list to upload");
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
    return { run, calls, savedLists, postedEventIds };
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
