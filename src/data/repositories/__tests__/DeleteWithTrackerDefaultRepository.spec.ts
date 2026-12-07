import { vi } from "vitest";
import { CancelableResponse } from "@eyeseetea/d2-api/repositories/CancelableResponse";
import { TrackerDefaultRepository } from "../TrackerDefaultRepository";
import { Instance } from "../../entities/Instance";
import { Future } from "../../../domain/entities/Future";
import { GlassUploads } from "../../../domain/entities/GlassUploads";
import { Id } from "../../../domain/entities/Ref";
import { TrackerPostRequest } from "../../../domain/entities/TrackedEntityInstance";
import { TrackerRepository } from "../../../domain/repositories/TrackerRepository";
import { downloadIdsAndDeleteTrackedEntitiesUsingFileBlob } from "../../../domain/usecases/data-entry/utils/downloadIdsAndDeleteTrackedEntities";

const IDS = ["a0000000001", "a0000000002"];
const PROGRAM = "program0001";

/**
 * The real TrackerDefaultRepository over a fake DHIS2 server: GET answers come from `answerGet`, a tracker post deletes
 * the entities it names, except the stuck ones (DHIS2 accepts the delete but keeps them).
 */
function setup(
    answerGet: (existing: Set<Id>, params: Record<string, unknown>) => unknown,
    { stuck = new Set<Id>() }: { stuck?: Set<Id> } = {}
) {
    const existing = new Set<Id>(IDS);
    const repository = new TrackerDefaultRepository(new Instance({ url: "https://dhis2.test" }));
    const posts: Id[][] = [];
    (repository as unknown as { api: unknown }).api = {
        get: (_endpoint: string, params: Record<string, unknown>) =>
            CancelableResponse.build({
                response: () => Promise.resolve({ status: 200, data: answerGet(existing, params), headers: {} } as any),
            }),
    };
    const trackerRepository = {
        getExistingTrackedEntitiesWithPrograms: (ids: Id[], trackedEntityType: Id) =>
            repository.getExistingTrackedEntitiesWithPrograms(ids, trackedEntityType),
        import: (req: TrackerPostRequest) => {
            const ids = (req.trackedEntities ?? []).map(({ trackedEntity }) => trackedEntity);
            posts.push(ids);
            ids.filter(id => !stuck.has(id)).forEach(id => existing.delete(id));
            return Future.success({
                status: "OK",
                message: "",
                stats: { created: 0, updated: 0, deleted: ids.length, ignored: 0, total: ids.length },
                validationReport: { errorReports: [], warningReports: [] },
                bundleReport: {
                    typeReportMap: { EVENT: { objectReports: [] }, TRACKED_ENTITY: { objectReports: [] } },
                },
            });
        },
    } as unknown as TrackerRepository;
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const flagsSet: string[] = [];
    const run = (uploadFields: Partial<GlassUploads>) =>
        downloadIdsAndDeleteTrackedEntitiesUsingFileBlob(
            { id: "upload00001", orgUnit: "orgUnit0001", ...uploadFields } as GlassUploads,
            "AMR - Individual",
            PROGRAM,
            "DELETE",
            "trackedEntityType1",
            undefined,
            {
                glassDocumentsRepository: {
                    download: () => Future.success({ text: () => Promise.resolve(JSON.stringify(IDS)) }),
                } as never,
                trackerRepository,
                // The upload's org unit tree, read once per job by the scope check
                metadataRepository: { getOrgUnitAndDescendantIds: (id: Id) => Future.success([id]) } as never,
                glassUploadsRepository: {
                    setEventListDataDeleted: () => {
                        flagsSet.push("deleted");
                        return Future.success(undefined);
                    },
                } as never,
            }
        ).toPromise();

    return { existing, posts, flagsSet, run };
}

const answerWith = (key: "trackedEntities" | "instances") => (existing: Set<Id>, params: Record<string, unknown>) => ({
    [key]: String(params.trackedEntities)
        .split(",")
        .filter(id => existing.has(id))
        .map(trackedEntity => ({ trackedEntity, orgUnit: "orgUnit0001", enrollments: [{ program: PROGRAM }] })),
});

describe("downloadIdsAndDeleteTrackedEntitiesUsingFileBlob with the real TrackerDefaultRepository lookups", () => {
    it.each(["trackedEntities", "instances"] as const)("deletes the records when DHIS2 answers with %s", async key => {
        const { existing, posts, flagsSet, run } = setup(answerWith(key));

        const summary = await run({ status: "VALIDATED", eventListFileId: "list" });

        expect(summary).toMatchObject({ status: "SUCCESS", importCount: { deleted: 2, total: 2 } });
        expect(posts).toEqual([IDS]);
        expect(existing.size).toBe(0);
        expect(flagsSet).toEqual(["deleted"]);
    });

    it("does not report success when the first lookup gets an answer it cannot read", async () => {
        const { existing, posts, flagsSet, run } = setup(() => ({ somethingElse: true }));

        await expect(run({ status: "VALIDATED", eventListFileId: "list" })).rejects.toMatch(/Unexpected response/);

        expect(posts).toEqual([]);
        expect(existing.size).toBe(2);
        expect(flagsSet).toEqual([]);
    });

    it("does not report success when the check after the delete gets an answer it cannot read", async () => {
        let lookups = 0;
        const { flagsSet, run } = setup((existing, params) =>
            ++lookups === 1 ? answerWith("trackedEntities")(existing, params) : "<html>login</html>"
        );

        await expect(run({ status: "VALIDATED", eventListFileId: "list" })).rejects.toMatch(/Unexpected response/);

        expect(flagsSet).toEqual([]);
    });

    // Delete false-success M1: an item without a usable id is an unreadable answer, never "that record does not exist".
    it.each([
        ["an item without an id", { orgUnit: "orgUnit0001", enrollments: [{ program: PROGRAM }] }],
        [
            "an item with a blank id",
            { trackedEntity: " ", orgUnit: "orgUnit0001", enrollments: [{ program: PROGRAM }] },
        ],
        ["a null item", null],
    ])("does not delete or report success when the first lookup holds %s", async (_name, badItem) => {
        const { existing, posts, flagsSet, run } = setup((_existing, params) => ({
            trackedEntities: [
                {
                    trackedEntity: String(params.trackedEntities).split(",")[0],
                    orgUnit: "orgUnit0001",
                    enrollments: [{ program: PROGRAM }],
                },
                badItem,
            ],
        }));

        await expect(run({ status: "VALIDATED", eventListFileId: "list" })).rejects.toMatch(/Unexpected response/);

        expect(posts).toEqual([]);
        expect(existing.size).toBe(2);
        expect(flagsSet).toEqual([]);
    });

    it("does not report success when the check after the delete holds an item without an id", async () => {
        let lookups = 0;
        const { flagsSet, run } = setup((existing, params) =>
            ++lookups === 1
                ? answerWith("trackedEntities")(existing, params)
                : { trackedEntities: [{ orgUnit: "orgUnit0001", enrollments: [{ program: PROGRAM }] }] }
        );

        await expect(run({ status: "VALIDATED", eventListFileId: "list" })).rejects.toMatch(/Unexpected response/);

        expect(flagsSet).toEqual([]);
    });

    it("succeeds, as before, when a valid answer shows that none of the listed records exist", async () => {
        const { existing, posts, flagsSet, run } = setup(answerWith("trackedEntities"));
        existing.clear();

        const summary = await run({ status: "VALIDATED", eventListFileId: "list" });

        expect(summary).toMatchObject({ status: "SUCCESS", importCount: { deleted: 0, total: 0 } });
        expect(posts).toEqual([]);
        expect(flagsSet).toEqual(["deleted"]);
    });

    it("never returns SUCCESS when only some of the records are deleted", async () => {
        const { existing, flagsSet, run } = setup(answerWith("trackedEntities"), {
            stuck: new Set<Id>([IDS[1] as Id]),
        });

        const summary = await run({ status: "VALIDATED", eventListFileId: "list" });

        expect(summary.status).toBe("ERROR");
        expect(summary.importCount).toMatchObject({ deleted: 1, ignored: 1, total: 2 });
        expect(existing).toEqual(new Set<Id>([IDS[1] as Id]));
        expect(flagsSet).toEqual([]);
    });

    it("keeps the data-deleted flag unset and the records in place for a VALIDATED upload with no list", async () => {
        const { existing, posts, flagsSet, run } = setup(answerWith("trackedEntities"));

        const summary = await run({ status: "VALIDATED" });

        expect(summary.status).toBe("ERROR");
        expect(posts).toEqual([]);
        expect(existing.size).toBe(2);
        expect(flagsSet).toEqual([]);
    });

    it("cleans up an UPLOADED upload with no list, whatever the case of its status", async () => {
        for (const status of ["UPLOADED", "uploaded"]) {
            const { flagsSet, run } = setup(answerWith("trackedEntities"));

            const summary = await run({ status: status as never });

            expect(summary.status).toBe("SUCCESS");
            expect(flagsSet).toEqual(["deleted"]);
        }
    });
});
