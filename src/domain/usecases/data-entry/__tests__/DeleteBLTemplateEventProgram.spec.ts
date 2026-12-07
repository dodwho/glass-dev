import { afterEach, beforeEach, vi } from "vitest";
import { TrackerImportResult } from "../../../entities/data-entry/TrackerImportResult";
import { Future, FutureData } from "../../../entities/Future";
import { GlassUploads } from "../../../entities/GlassUploads";
import { Id } from "../../../entities/Ref";
import { TrackerPostRequest } from "../../../entities/TrackedEntityInstance";
import { TrackerRepository } from "../../../repositories/TrackerRepository";
import consoleLogger from "../../../../utils/consoleLogger";
import { DeleteBLTemplateEventProgram } from "../DeleteBLTemplateEventProgram";

const PROGRAM = "program0001";
const CALCULATED_PROGRAM = "program0002";
const RAW_IDS = ["raw00000001", "raw00000002", "raw00000003"];
const CALCULATED_IDS = ["calc0000001", "calc0000002"];
const UPLOAD_ORG_UNIT = "orgUnit0001";

/** Stands for a repository the delete must not use: any call fails the test. */
const unused = <T>(name: string): T =>
    new Proxy(
        {},
        { get: (_target, key) => () => Promise.reject(new Error(`${name}.${String(key)} must not be called`)) }
    ) as T;

class FakeDhis2 {
    existing = new Set<Id>([...RAW_IDS, ...CALCULATED_IDS]);
    /** Events whose delete request is answered with an error and does nothing. */
    stuck = new Set<Id>();
    requests: Id[][] = [];

    import(req: TrackerPostRequest): FutureData<TrackerImportResult> {
        const ids = (req.events ?? []).map(({ event }) => event);
        this.requests.push(ids);
        ids.filter(id => !this.stuck.has(id)).forEach(id => this.existing.delete(id));
        return ids.some(id => this.stuck.has(id)) ? Future.error("socket hang up") : Future.success(okResult());
    }

    getExistingEvents(ids: Id[], program: Id): FutureData<{ event: Id; orgUnit: Id; program: Id }[]> {
        return Future.success(
            ids.filter(id => this.existing.has(id)).map(id => ({ event: id, orgUnit: UPLOAD_ORG_UNIT, program }))
        );
    }
}

function okResult(): TrackerImportResult {
    return {
        status: "OK",
        message: "",
        stats: { created: 0, updated: 0, deleted: 0, ignored: 0, total: 0 },
        validationReport: { errorReports: [], warningReports: [] },
        bundleReport: { typeReportMap: { EVENT: { objectReports: [] }, TRACKED_ENTITY: { objectReports: [] } } },
    };
}

function setup(dhis2 = new FakeDhis2(), storedTexts: Record<string, string> = {}) {
    const flagsSet: string[] = [];
    const documents: Record<string, string> = {
        rawList: JSON.stringify(RAW_IDS),
        calculatedList: JSON.stringify(CALCULATED_IDS),
        ...storedTexts,
    };
    const deleteProgram = new DeleteBLTemplateEventProgram(
        unused("excelRepository"),
        unused("instanceRepository"),
        {
            download: (id: string) => Future.success({ text: () => Promise.resolve(documents[id]) }),
        } as never,
        unused("dhis2EventsDefaultRepository"),
        // The upload's org unit tree, read once per job by the scope check
        { getOrgUnitAndDescendantIds: (id: Id) => Future.success([id]) } as never,
        {
            setEventListDataDeleted: () => {
                flagsSet.push("events");
                return Future.success(undefined);
            },
            setCalculatedEventListDataDeleted: () => {
                flagsSet.push("calculated");
                return Future.success(undefined);
            },
        } as never,
        dhis2 as unknown as TrackerRepository
    );
    const upload = (fields: Partial<GlassUploads>) =>
        ({ id: "upload00001", orgUnit: UPLOAD_ORG_UNIT, ...fields } as GlassUploads);
    const run = (uploadFields: Partial<GlassUploads>, calculatedProgramId?: Id) =>
        deleteProgram
            .delete({
                arrayBuffer: new ArrayBuffer(0),
                programId: PROGRAM,
                upload: upload(uploadFields),
                calculatedProgramId,
            })
            .toPromise();

    return { dhis2, flagsSet, run };
}

describe("DeleteBLTemplateEventProgram", () => {
    it("deletes the events and the calculated events of an upload without reading its file", async () => {
        const { dhis2, flagsSet, run } = setup();

        const summary = await run(
            { eventListFileId: "rawList", calculatedEventListFileId: "calculatedList" },
            CALCULATED_PROGRAM
        );

        expect(dhis2.requests.flat()).toEqual([...RAW_IDS, ...CALCULATED_IDS]);
        expect(dhis2.existing.size).toBe(0);
        expect(flagsSet).toEqual(["events", "calculated"]);
        expect(summary).toEqual({
            status: "SUCCESS",
            importCount: { imported: 0, updated: 0, ignored: 0, deleted: 5, total: 5 },
            nonBlockingErrors: [],
            blockingErrors: [],
        });
    });

    it("deletes the events alone when the upload has no calculated events", async () => {
        const { dhis2, flagsSet, run } = setup();

        const summary = await run({ eventListFileId: "rawList" });

        expect(dhis2.existing).toEqual(new Set(CALCULATED_IDS));
        expect(flagsSet).toEqual(["events", "calculated"]);
        expect(summary.importCount).toMatchObject({ deleted: 3, total: 3 });
    });

    it("reports an error, keeps the flag unset and leaves the calculated events when an event is not deleted", async () => {
        const dhis2 = new FakeDhis2();
        dhis2.stuck.add("raw00000002");
        const { flagsSet, run } = setup(dhis2);

        const summary = await run(
            { eventListFileId: "rawList", calculatedEventListFileId: "calculatedList" },
            CALCULATED_PROGRAM
        );

        expect(summary.status).toBe("ERROR");
        expect(summary.importCount).toMatchObject({ deleted: 2, ignored: 1, total: 3 });
        expect(flagsSet).toEqual([]);
        expect(dhis2.existing).toEqual(new Set(["raw00000002", ...CALCULATED_IDS]));
    });

    it("deletes only the listed events that exist and succeeds when some listed ids were never stored (B-15 saves the list before the events)", async () => {
        const { dhis2, flagsSet, run } = setup();
        dhis2.existing.delete("raw00000002");

        const summary = await run({ eventListFileId: "rawList" });

        expect(dhis2.requests.flat()).toEqual(["raw00000001", "raw00000003"]);
        expect(summary).toMatchObject({ status: "SUCCESS", importCount: { deleted: 2, total: 2 } });
        expect(flagsSet).toContain("events");
    });

    it("marks an upload with nothing left to delete as deleted", async () => {
        const { dhis2, flagsSet, run } = setup();
        dhis2.existing.clear();

        const summary = await run({ eventListFileId: "rawList" });

        expect(dhis2.requests).toEqual([]);
        expect(flagsSet).toEqual(["events", "calculated"]);
        expect(summary.status).toBe("SUCCESS");
    });
    describe("when the saved event list cannot show what was imported", () => {
        it("cleans up an UPLOADED upload with no list", async () => {
            const { flagsSet, run } = setup();

            const summary = await run({ status: "UPLOADED" });

            expect(summary.status).toBe("SUCCESS");
            expect(flagsSet).toEqual(["events", "calculated"]);
        });

        it.each(["IMPORTED", "VALIDATED", "COMPLETED"] as const)(
            "does not report a %s upload with no list as deleted, and leaves its events",
            async status => {
                const { dhis2, flagsSet, run } = setup();

                const summary = await run({ status });

                expect(summary.status).toBe("ERROR");
                expect(summary.blockingErrors[0]?.error).toContain("GLASS team");
                expect(flagsSet).toEqual([]);
                expect(dhis2.requests).toEqual([]);
                expect(dhis2.existing.size).toBe(5);
            }
        );

        it("still succeeds for a missing list once the events were confirmed deleted", async () => {
            const { flagsSet, run } = setup();

            const summary = await run({ status: "VALIDATED", eventListDataDeleted: true });

            expect(summary.status).toBe("SUCCESS");
            expect(flagsSet).toEqual(["events", "calculated"]);
        });

        // Owner decision M3: an empty saved list is not proof of "nothing to delete", whatever the status.
        it.each(["UPLOADED", "uploaded", "IMPORTED", "VALIDATED", "COMPLETED"] as const)(
            "needs review, and is not reported as deleted, for a %s upload whose saved event list is empty",
            async status => {
                const { dhis2, flagsSet, run } = setup(new FakeDhis2(), { rawList: "[]" });

                const summary = await run({ status: status as never, eventListFileId: "rawList" });

                expect(summary.status).toBe("ERROR");
                expect(summary.blockingErrors[0]?.error).toContain("GLASS team");
                expect(flagsSet).toEqual([]);
                expect(dhis2.requests).toEqual([]);
                expect(dhis2.existing.size).toBe(5);
            }
        );

        it("lets an UPLOADED upload with an empty saved list be retried once a usable list is saved", async () => {
            const dhis2 = new FakeDhis2();
            const upload = { status: "UPLOADED", eventListFileId: "rawList" } as const;

            expect((await setup(dhis2, { rawList: "[]" }).run(upload)).status).toBe("ERROR");
            const retry = setup(dhis2);
            const summary = await retry.run(upload);

            expect(summary).toMatchObject({ status: "SUCCESS", importCount: { deleted: 3 } });
            expect(retry.flagsSet).toContain("events");
        });

        it("needs review when the saved event list has no readable content", async () => {
            const noContent = undefined as unknown as string;
            for (const status of ["UPLOADED", "VALIDATED"] as const) {
                const { dhis2, flagsSet, run } = setup(new FakeDhis2(), { rawList: noContent });

                const summary = await run({ status, eventListFileId: "rawList" });

                expect(summary.status).toBe("ERROR");
                expect(flagsSet).toEqual([]);
                expect(dhis2.existing.size).toBe(5);
            }
        });

        it("accepts an empty calculated list: it cannot be told from a calculation that found nothing", async () => {
            const { dhis2, flagsSet, run } = setup(new FakeDhis2(), { calculatedList: "[]" });

            const summary = await run(
                { status: "VALIDATED", eventListFileId: "rawList", calculatedEventListFileId: "calculatedList" },
                CALCULATED_PROGRAM
            );

            expect(summary.status).toBe("SUCCESS");
            expect(flagsSet).toEqual(["events", "calculated"]);
            expect(dhis2.existing).toEqual(new Set(CALCULATED_IDS));
        });

        it.each([
            ["truncated JSON", '["raw00000001", '],
            ["null", "null"],
            ["an object", "{}"],
            ["a string", '"raw00000001"'],
            ["an empty id", '["raw00000001", ""]'],
            ["a non-string id", '["raw00000001", 3]'],
        ])("fails safely, deleting nothing, when the saved event list is %s", async (_name, text) => {
            for (const status of ["UPLOADED", "VALIDATED"] as const) {
                const { dhis2, flagsSet, run } = setup(new FakeDhis2(), { rawList: text });

                const summary = await run({ status, eventListFileId: "rawList" });

                expect(summary.status).toBe("ERROR");
                expect(flagsSet).toEqual([]);
                expect(dhis2.requests).toEqual([]);
                expect(dhis2.existing.size).toBe(5);
            }
        });

        it("deletes nothing and sets no flag when only the calculated list is unreadable", async () => {
            const { dhis2, flagsSet, run } = setup(new FakeDhis2(), { calculatedList: "{}" });

            const summary = await run(
                { status: "VALIDATED", eventListFileId: "rawList", calculatedEventListFileId: "calculatedList" },
                CALCULATED_PROGRAM
            );

            expect(summary.status).toBe("ERROR");
            expect(flagsSet).toEqual([]);
            expect(dhis2.requests).toEqual([]);
        });

        it("accepts a missing calculated list, as the calculation may not have run", async () => {
            const { flagsSet, run } = setup();

            const summary = await run({ status: "VALIDATED", eventListFileId: "rawList" }, CALCULATED_PROGRAM);

            expect(summary.status).toBe("SUCCESS");
            expect(flagsSet).toEqual(["events", "calculated"]);
        });

        it("keeps the upload deletable: the same upload succeeds on a retry once its list is readable", async () => {
            const dhis2 = new FakeDhis2();
            const upload = { status: "VALIDATED", eventListFileId: "rawList" } as const;

            expect((await setup(dhis2, { rawList: "{" }).run(upload)).status).toBe("ERROR");
            const retry = setup(dhis2);
            const summary = await retry.run(upload);

            expect(summary).toMatchObject({ status: "SUCCESS", importCount: { deleted: 3 } });
            expect(retry.flagsSet).toContain("events");
        });
    });

    // The support runbook searches the log for this line, so it must appear only when the delete really needs review.
    describe("the needs-review log line", () => {
        const NO_LIST_LINE = "needs manual review, nothing was deleted: no list";

        const noListLines = () =>
            vi
                .mocked(consoleLogger.error)
                .mock.calls.map(([message]) => message)
                .filter(message => message.includes(NO_LIST_LINE));

        const needsReviewLines = () =>
            vi
                .mocked(consoleLogger.error)
                .mock.calls.map(([message]) => message)
                .filter(message => message.includes("needs manual review"));

        beforeEach(() => {
            vi.spyOn(consoleLogger, "error").mockImplementation(() => {});
            vi.spyOn(consoleLogger, "debug").mockImplementation(() => {});
        });

        afterEach(() => {
            vi.restoreAllMocks();
        });

        it.each(["VALIDATED", "COMPLETED"] as const)(
            "is not written when a %s upload is deleted with a usable saved list",
            async status => {
                const { flagsSet, run } = setup();

                const summary = await run(
                    { status, eventListFileId: "rawList", calculatedEventListFileId: "calculatedList" },
                    CALCULATED_PROGRAM
                );

                expect(summary.status).toBe("SUCCESS");
                expect(flagsSet).toEqual(["events", "calculated"]);
                expect(noListLines()).toEqual([]);
                expect(needsReviewLines()).toEqual([]);
            }
        );

        it.each(["IMPORTED", "VALIDATED", "COMPLETED"] as const)(
            "is written once when a %s upload has no saved list",
            async status => {
                const { run } = setup();

                const summary = await run({ status });

                expect(summary.status).toBe("ERROR");
                expect(noListLines()).toEqual([
                    `Upload upload00001 (status ${status}) ${NO_LIST_LINE} of saved event ids exists`,
                ]);
            }
        );
    });

    // C1: the wording must not claim "nothing was deleted" when records of the upload were deleted by an earlier attempt.
    describe("the text of a list that needs review", () => {
        const CALCULATED = {
            status: "VALIDATED",
            eventListFileId: "rawList",
            calculatedEventListFileId: "calculatedList",
        } as const;

        it("says nothing was deleted when no record of the upload was deleted before", async () => {
            const { dhis2, flagsSet, run } = setup(new FakeDhis2(), { calculatedList: "{}" });

            const summary = await run(CALCULATED, CALCULATED_PROGRAM);

            expect(summary.status).toBe("ERROR");
            expect(summary.blockingErrors[0]?.error).toContain("Nothing was deleted");
            expect(flagsSet).toEqual([]);
            expect(dhis2.existing.size).toBe(5);
        });

        it("does not say nothing was deleted when the events were deleted by an earlier attempt", async () => {
            const dhis2 = new FakeDhis2();
            RAW_IDS.forEach(id => dhis2.existing.delete(id));
            const { flagsSet, run } = setup(dhis2, { calculatedList: "{}" });

            const summary = await run({ ...CALCULATED, eventListDataDeleted: true }, CALCULATED_PROGRAM);

            expect(summary.status).toBe("ERROR");
            const error = summary.blockingErrors[0]?.error ?? "";
            expect(error).not.toContain("Nothing was deleted");
            expect(error).toContain("earlier");
            expect(error).toContain("GLASS team");
            expect(flagsSet).toEqual([]);
            expect(dhis2.existing).toEqual(new Set(CALCULATED_IDS));
        });

        it("keeps the log line the runbook searches for when no record was deleted before", async () => {
            vi.spyOn(consoleLogger, "error").mockImplementation(() => {});
            const { run } = setup(new FakeDhis2(), { calculatedList: "{}" });

            await run(CALCULATED, CALCULATED_PROGRAM);

            const lines = vi.mocked(consoleLogger.error).mock.calls.map(([message]) => message);
            expect(lines.filter(line => line.includes("needs manual review, nothing was deleted: "))).toHaveLength(1);
            vi.restoreAllMocks();
        });
    });
});
