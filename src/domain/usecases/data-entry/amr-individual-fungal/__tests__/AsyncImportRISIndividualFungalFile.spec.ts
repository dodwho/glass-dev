import { vi } from "vitest";
import { TrackerImportResult } from "../../../../entities/data-entry/TrackerImportResult";
import { AsyncUploadProgress, ASYNC_UPLOAD_STALE_AFTER_MS } from "../../../../entities/AsyncUploadProgress";
import { CustomDataColumns } from "../../../../entities/data-entry/amr-individual-fungal-external/RISIndividualFungalData";
import { ImportSummary } from "../../../../entities/data-entry/ImportSummary";
import { Future, FutureData } from "../../../../entities/Future";
import { GlassModule } from "../../../../entities/GlassModule";
import { GlassUploads } from "../../../../entities/GlassUploads";
import {
    AMC_MODULE_ID,
    AMR_FUNGAL_MODULE_ID,
    AMR_INDIVIDUAL_MODULE_ID,
} from "../../../../entities/GlassMetadataReferences";
import { Id } from "../../../../entities/Ref";
import { TrackerPostRequest, TrackerTrackedEntity } from "../../../../entities/TrackedEntityInstance";
import { AsyncUploadProgressRepository, KeyWriters } from "../../../../repositories/AsyncUploadProgressRepository";
import { GlassDocumentsRepository } from "../../../../repositories/GlassDocumentsRepository";
import { GlassUploadsRepository } from "../../../../repositories/GlassUploadsRepository";
import { MetadataRepository } from "../../../../repositories/MetadataRepository";
import { TrackerRepository } from "../../../../repositories/TrackerRepository";
import { RISIndividualFungalDataRepository } from "../../../../repositories/data-entry/RISIndividualFungalDataRepository";
import { recoverInterruptedAsyncUploads } from "../../utils/AsyncUploadProgressTracker";
import { noDataRowsError } from "../../utils/requireDataRows";
import { AsyncImportRISIndividualFungalFile } from "../AsyncImportRISIndividualFungalFile";
import consoleLogger from "../../../../../utils/consoleLogger";
import { JobTimer } from "../../../../utils/jobTiming";

const ORG_UNIT = "countryOu01";
const UPLOAD_ID = "uploadId001";
/** The account the upload server runs as, as GET /api/me answers it. */
const SERVER_ACCOUNT = "server.account";

const programMetadata = {
    programAttributes: [
        { id: "qKWPfeSgTnc", name: "Patient id", code: "PATIENT_ID", valueType: "TEXT" },
        { id: "uSGcLbT5gJJ", name: "Patient counter", code: "PATIENTCOUNTER", valueType: "NUMBER" },
        {
            id: "hcfTypeAttr",
            name: "HCF type",
            code: "HCF_TYPE",
            valueType: "TEXT",
            optionSetValue: true,
            optionSet: { options: [{ code: "PRCARE" }, { code: "SECARE" }] },
        },
    ],
    programStageDataElements: [{ id: "Xtn5zEL9mGx", name: "Sample date", code: "SAMPLE_DATE", valueType: "DATE" }],
};

function row(index: number, hcfType = "SECARE"): CustomDataColumns {
    return [
        { key: "COUNTRY", type: "string", value: "CPV" },
        { key: "YEAR", type: "number", value: 2024 },
        { key: "PATIENT_ID", type: "string", value: `patient-${index}` },
        { key: "PATIENTCOUNTER", type: "number", value: index },
        { key: "HCF_TYPE", type: "string", value: hcfType },
        { key: "SAMPLE_DATE", type: "string", value: "2024-03-01" },
    ];
}

/** In-memory DHIS2: tracked entities by id with their org unit. */
class FakeDhis2 implements Partial<TrackerRepository> {
    trackedEntities = new Map<Id, Id>();
    importCalls = 0;
    rejectImportCall?: number;
    failImportCall?: number;
    failDeletes = false;
    /** A tracked entity DHIS2 commits only after the first lookup, as when an import request is still committing. */
    lateTrackedEntity?: { id: Id; orgUnit: Id };
    lookups = 0;
    deleteRequests = 0;
    /** A record the first lookup returns although it was not asked for, as when DHIS2 ignores the id filter. */
    unrequestedOnFirstLookup?: Id;

    import(req: TrackerPostRequest, options: { action: string }): FutureData<TrackerImportResult> {
        const entities = req.trackedEntities ?? [];
        if (options.action === "DELETE") {
            this.deleteRequests++;
            if (this.failDeletes) return Future.error("network error while deleting");
            entities.forEach(({ trackedEntity }) => this.trackedEntities.delete(trackedEntity));
            return Future.success(response("OK", { deleted: entities.length }));
        }

        this.importCalls++;
        if (this.importCalls === this.failImportCall) return Future.error("socket hang up");
        if (this.importCalls === this.rejectImportCall) {
            return Future.success(
                response("ERROR", { ignored: entities.length }, [
                    {
                        message: "Value `X` is not valid",
                        errorCode: "E1125",
                        trackerType: "ENROLLMENT",
                        uid: enrollmentId(entities[0]),
                    },
                ])
            );
        }
        entities.forEach(entity => this.trackedEntities.set(entity.trackedEntity, entity.orgUnit));
        return Future.success(response("OK", { created: entities.length }, [], entities));
    }

    getExistingTrackedEntities(ids: Id[]): FutureData<{ trackedEntity: Id; orgUnit: Id }[]> {
        if (++this.lookups === 2 && this.lateTrackedEntity) {
            this.trackedEntities.set(this.lateTrackedEntity.id, this.lateTrackedEntity.orgUnit);
        }
        const asked =
            this.lookups === 1 && this.unrequestedOnFirstLookup ? [...ids, this.unrequestedOnFirstLookup] : ids;
        return Future.success(
            asked.flatMap(id => {
                const orgUnit = this.trackedEntities.get(id);
                return orgUnit ? [{ trackedEntity: id, orgUnit }] : [];
            })
        );
    }

    getProgramMetadata(): FutureData<any> {
        return Future.success(programMetadata);
    }
}

function enrollmentId(entity: TrackerTrackedEntity | undefined): Id {
    return entity?.enrollments[0]?.enrollment ?? "";
}

function response(
    status: "OK" | "ERROR",
    stats: Partial<TrackerImportResult["stats"]>,
    errorReports: object[] = [],
    created: TrackerTrackedEntity[] = []
): TrackerImportResult {
    return {
        status,
        validationReport: { errorReports, warningReports: [] },
        stats: { created: 0, updated: 0, deleted: 0, ignored: 0, total: 0, ...stats },
        bundleReport: {
            typeReportMap: { TRACKED_ENTITY: { objectReports: created.map(e => ({ uid: e.trackedEntity })) } },
        },
    } as unknown as TrackerImportResult;
}

class FakeProgressRepository implements AsyncUploadProgressRepository {
    records = new Map<Id, AsyncUploadProgress>();
    ids = new Map<string, Id[]>();
    /** Who wrote each upload's keys, when not the server account alone. */
    writers = new Map<Id, KeyWriters>();
    failWriters = false;

    getCurrentUsername() {
        return Future.success<string, string>(SERVER_ACCOUNT);
    }
    getKeyWriters(progress: AsyncUploadProgress) {
        if (this.failWriters) return Future.error<string, KeyWriters[]>("HTTP 500");
        const writers = this.writers.get(progress.uploadId) ?? {
            createdBy: SERVER_ACCOUNT,
            lastUpdatedBy: SERVER_ACCOUNT,
        };
        // The progress key and one key per id list.
        return Future.success<KeyWriters[], string>(Array.from({ length: 1 + progress.savedIdChunks }, () => writers));
    }
    get(uploadId: Id) {
        return Future.success<AsyncUploadProgress | undefined, string>(this.records.get(uploadId));
    }
    getAll() {
        return Future.success<AsyncUploadProgress[], string>(Array.from(this.records.values()));
    }
    save(progress: AsyncUploadProgress) {
        this.records.set(progress.uploadId, progress);
        return Future.success<void, string>(undefined);
    }
    saveTrackedEntityIds(uploadId: Id, chunkIndex: number, ids: Id[]) {
        this.ids.set(`${uploadId}-${chunkIndex}`, ids);
        return Future.success<void, string>(undefined);
    }
    getTrackedEntityIds(uploadId: Id, chunkIndex: number) {
        return Future.success<Id[], string>(this.ids.get(`${uploadId}-${chunkIndex}`) ?? []);
    }
    remove(progress: AsyncUploadProgress) {
        this.records.delete(progress.uploadId);
        Array.from(this.ids.keys())
            .filter(key => key.startsWith(progress.uploadId))
            .forEach(key => this.ids.delete(key));
        return Future.success<void, string>(undefined);
    }
}

function setup(
    rows: CustomDataColumns[],
    lines = rows.map((_row, index) => index + 2),
    malformedLines: number[] = [],
    /** Rows per chunk the fake reader hands over, instead of the size the use case asks for. */
    readChunkSize?: number
) {
    const dhis2 = new FakeDhis2();
    const progress = new FakeProgressRepository();
    const saved: { summaries?: ImportSummary[]; eventListFileId?: Id } = {};
    /** Upload records by id, as the uploads program holds them. */
    const uploads = new Map<Id, Partial<GlassUploads>>([
        [UPLOAD_ID, { id: UPLOAD_ID, orgUnit: ORG_UNIT, module: AMR_INDIVIDUAL_MODULE_ID }],
    ]);
    /** Uploads the app deleted: DHIS2 soft-deletes the event, so only a read with includeDeleted still finds it. */
    const softDeletedUploads = new Map<Id, Partial<GlassUploads>>();
    const getByIdIncludingDeleted = vi.fn((id: Id) =>
        Future.success<Partial<GlassUploads> | undefined, string>(uploads.get(id) ?? softDeletedUploads.get(id))
    );

    const repositories = {
        risIndividualFungalRepository: {
            getFromBlobInChunks: (_columns: unknown, _blob: unknown, requestedChunkSize: number, onChunk: any) => {
                const chunkSize = readChunkSize ?? requestedChunkSize;
                const run = (start: number): FutureData<void> =>
                    start >= rows.length
                        ? Future.success(undefined)
                        : onChunk({
                              rows: rows.slice(start, start + chunkSize),
                              lines: lines.slice(start, start + chunkSize),
                              malformedLines: malformedLines.filter(line =>
                                  lines.slice(start, start + chunkSize).includes(line)
                              ),
                          }).flatMap((next: boolean) => (next ? run(start + chunkSize) : Future.success(undefined)));
                return run(0);
            },
        } as unknown as RISIndividualFungalDataRepository,
        trackerRepository: dhis2 as unknown as TrackerRepository,
        glassDocumentsRepository: {
            saveBuffer: () => Future.success("eventListFile"),
        } as unknown as GlassDocumentsRepository,
        glassUploadsRepository: {
            saveImportSummaries: ({ importSummaries }: { importSummaries: ImportSummary[] }) => {
                saved.summaries = importSummaries;
                return Future.success(undefined);
            },
            setEventListFileId: (_id: Id, fileId: Id) => {
                saved.eventListFileId = fileId;
                return Future.success(undefined);
            },
            getImportSummaries: () => Future.success({ asyncImportSummaries: saved.summaries }),
            getById: (id: Id) => {
                const upload = uploads.get(id);
                return upload ? Future.success(upload) : Future.error("Upload not found");
            },
            getByIdIncludingDeleted,
        } as unknown as GlassUploadsRepository,
        metadataRepository: { getD2Ids: () => Future.success([]) } as unknown as MetadataRepository,
        asyncUploadProgressRepository: progress,
    };

    const run = (timer?: JobTimer) =>
        new AsyncImportRISIndividualFungalFile(repositories)
            .asyncImportRISIndividualFungalFile({
                uploadId: UPLOAD_ID,
                inputBlob: new Blob([]),
                glassModule: { name: "AMR - Individual" } as GlassModule,
                uploadChunkSize: 2,
                maxConcurrency: 1,
                orgUnitId: ORG_UNIT,
                countryCode: "CPV",
                period: "2024",
                program: undefined,
                dataColumns: [],
                allCountries: [],
                timer,
            })
            .runAsync();

    return { dhis2, progress, saved, uploads, softDeletedUploads, getByIdIncludingDeleted, repositories, run };
}

const sixRows = [1, 2, 3, 4, 5, 6].map(index => row(index));

describe("AsyncImportRISIndividualFungalFile", () => {
    beforeEach(() => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        vi.spyOn(console, "debug").mockImplementation(() => {});
        vi.spyOn(console, "log").mockImplementation(() => {});
    });
    afterEach(() => vi.restoreAllMocks());

    it("imports a valid file and keeps a COMPLETED record until the final status is saved", async () => {
        const { dhis2, progress, saved, run } = setup(sixRows);

        const { data, error } = await run();

        expect(error).toBeUndefined();
        expect(dhis2.trackedEntities.size).toBe(6);
        expect(data?.every(summary => summary.blockingErrors.length === 0)).toBe(true);
        expect(saved.eventListFileId).toBe("eventListFile");
        expect(progress.records.get(UPLOAD_ID)?.state).toBe("COMPLETED");
    });

    it("sends nothing when a row is blocked, and reports every blocked line", async () => {
        const { dhis2, progress, run } = setup([row(1, "SECCARE"), row(2), row(3, "SECCARE")]);

        const { data } = await run();

        expect(dhis2.importCalls).toBe(0);
        expect(progress.records.size).toBe(0);
        expect(data?.[0]?.blockingErrors).toEqual([expect.objectContaining({ count: 2, lines: [2, 4] })]);
    });

    // WP2-14: rows with more or fewer values than the header hold shifted values, so the file is blocked whole.
    it("sends nothing when rows have the wrong number of values, and reports their lines across chunks", async () => {
        // Chunks of 2 rows by line: [2,3] [4,5] [6,7]; the malformed lines 3 and 6 sit in different chunks.
        const { dhis2, saved, run } = setup(sixRows, undefined, [3, 6]);

        const { data } = await run();

        expect(dhis2.importCalls).toBe(0);
        expect(saved.eventListFileId).toBeUndefined();
        expect(data?.[0]?.blockingErrors).toEqual([
            expect.objectContaining({
                error: expect.stringContaining("different number of values"),
                count: 2,
                lines: [3, 6],
            }),
        ]);
    });

    // WP2-31: the same isolate and antibiotic twice in a file would be imported as two records.
    it("sends nothing when a result repeats an earlier row, even when the repeat is in a later chunk", async () => {
        // Same patient, specimen, pathogen, antibiotic and date on every row; only the isolate tells them apart.
        const result = (index: number, isolate: string): CustomDataColumns => [
            ...row(index).filter(item => item.key !== "PATIENT_ID"),
            { key: "PATIENT_ID", type: "string", value: "patient-1" },
            { key: "AGE", type: "number", value: 40 },
            { key: "GENDER", type: "string", value: "F" },
            { key: "SPECIMEN", type: "string", value: "BLOOD" },
            { key: "PATHOGEN", type: "string", value: "ESCCOL" },
            { key: "ANTIBIOTIC", type: "string", value: "AMP" },
            { key: "ISOLATEID", type: "string", value: isolate },
        ];
        // Lines 2-7; the reader hands over 2 rows at a time, so line 7 (isolate "a") repeats line 2 two chunks later.
        const rows = [result(1, "a"), result(2, "b"), result(3, "c"), result(4, "d"), result(5, "e"), result(6, "a")];
        const { dhis2, saved, run } = setup(rows, undefined, [], 2);

        const { data } = await run();

        expect(dhis2.importCalls).toBe(0);
        expect(saved.eventListFileId).toBeUndefined();
        expect(data?.[0]?.blockingErrors).toEqual([expect.objectContaining({ count: 1, lines: [7] })]);
    });

    // A file that reads as zero rows used to finish as VALIDATED with nothing imported (WP2-16).
    it("blocks a file with no data rows instead of finishing with nothing imported", async () => {
        const { dhis2, progress, saved, run } = setup([]);

        const { data, error } = await run();

        expect(error).toBeUndefined();
        expect(dhis2.importCalls).toBe(0);
        expect(progress.records.size).toBe(0);
        expect(saved.eventListFileId).toBeUndefined();
        expect(data?.[0]?.blockingErrors).toEqual([noDataRowsError()]);
    });

    it("reports the real file lines of blocked rows when the file has blank lines", async () => {
        // Blank lines after the first and second rows: the rows sit on lines 2, 4 and 6.
        const { run } = setup([row(1, "SECCARE"), row(2), row(3, "SECCARE")], [2, 4, 6]);

        const { data } = await run();

        expect(data?.[0]?.blockingErrors).toEqual([expect.objectContaining({ count: 2, lines: [2, 6] })]);
    });

    it("removes everything already imported when DHIS2 rejects a later chunk", async () => {
        const { dhis2, progress, saved, run } = setup(sixRows);
        dhis2.rejectImportCall = 3;

        const { data, error } = await run();

        expect(error).toBeUndefined();
        expect(dhis2.importCalls).toBe(3);
        expect(dhis2.trackedEntities.size).toBe(0);
        expect(progress.records.size).toBe(0);
        expect(saved.eventListFileId).toBeUndefined();
        expect(data).toEqual([
            expect.objectContaining({
                status: "ERROR",
                importCount: expect.objectContaining({ imported: 0 }),
                blockingErrors: [{ error: "Value `X` is not valid", count: 1, lines: [6] }],
            }),
        ]);
    });

    it("treats a request DHIS2 never answered as a technical failure: undone and retried later", async () => {
        const { dhis2, progress, saved, run } = setup(sixRows);
        dhis2.failImportCall = 2;

        const { data, error } = await run();

        expect(data).toBeUndefined();
        expect(error).toContain("DHIS2 could not be reached: socket hang up");
        expect(dhis2.trackedEntities.size).toBe(0);
        expect(progress.records.size).toBe(0);
        expect(saved.summaries).toBeUndefined();
    });

    it("keeps the record for a later retry when the undo itself fails, then recovers", async () => {
        const { dhis2, progress, repositories, run } = setup(sixRows);
        dhis2.rejectImportCall = 3;
        dhis2.failDeletes = true;

        const { error } = await run();

        expect(error).toBeDefined();
        expect(dhis2.trackedEntities.size).toBe(4);
        expect(progress.records.get(UPLOAD_ID)?.state).toBe("UNDO_REQUIRED");

        dhis2.failDeletes = false;
        const recovered = await recoverInterruptedAsyncUploads(repositories).toPromise();

        expect(recovered).toEqual([UPLOAD_ID]);
        expect(dhis2.trackedEntities.size).toBe(0);
        expect(progress.records.size).toBe(0);
    });

    it("deletes nothing if a recorded id exists in another org unit", async () => {
        const { dhis2, progress, repositories } = setup([]);
        dhis2.trackedEntities.set("mine0000001", ORG_UNIT);
        dhis2.trackedEntities.set("foreign0001", "otherOu0001");
        progress.ids.set(`${UPLOAD_ID}-0`, ["mine0000001", "foreign0001"]);
        progress.records.set(UPLOAD_ID, record({ state: "UNDO_REQUIRED" }));

        const recovered = await recoverInterruptedAsyncUploads(repositories).toPromise();

        expect(recovered).toEqual([]);
        expect(dhis2.trackedEntities.size).toBe(2);
        expect(progress.records.get(UPLOAD_ID)?.state).toBe("UNDO_REQUIRED");
    });

    it("deletes nothing if the lookup returns a tracked entity nobody asked for, even in the upload's own org unit", async () => {
        vi.spyOn(consoleLogger, "error").mockImplementation(() => {});
        vi.spyOn(consoleLogger, "debug").mockImplementation(() => {});
        const { dhis2, progress, repositories } = setup([]);
        dhis2.trackedEntities.set("mine0000001", ORG_UNIT);
        dhis2.trackedEntities.set("mine0000002", ORG_UNIT);
        dhis2.trackedEntities.set("unasked0001", ORG_UNIT);
        dhis2.unrequestedOnFirstLookup = "unasked0001";
        progress.ids.set(`${UPLOAD_ID}-0`, ["mine0000001", "mine0000002"]);
        progress.records.set(UPLOAD_ID, record({ state: "UNDO_REQUIRED" }));

        const recovered = await recoverInterruptedAsyncUploads(repositories).toPromise();

        expect(recovered).toEqual([]);
        expect(dhis2.deleteRequests).toBe(0);
        expect(dhis2.trackedEntities.size).toBe(3);
        expect(progress.records.get(UPLOAD_ID)?.state).toBe("UNDO_REQUIRED");
        expect(consoleLogger.error).toHaveBeenCalledWith(expect.stringContaining("stopped without deleting"));
    });

    it("keeps the record when a recorded tracked entity appears while the undo is deleting", async () => {
        const { dhis2, progress, repositories } = setup([]);
        dhis2.trackedEntities.set("mine0000001", ORG_UNIT);
        dhis2.lateTrackedEntity = { id: "late0000001", orgUnit: ORG_UNIT };
        progress.ids.set(`${UPLOAD_ID}-0`, ["mine0000001", "late0000001"]);
        progress.records.set(UPLOAD_ID, record({ state: "UNDO_REQUIRED" }));

        expect(await recoverInterruptedAsyncUploads(repositories).toPromise()).toEqual([]);
        expect(progress.records.get(UPLOAD_ID)?.state).toBe("UNDO_REQUIRED");

        expect(await recoverInterruptedAsyncUploads(repositories).toPromise()).toEqual([UPLOAD_ID]);
        expect(dhis2.trackedEntities.size).toBe(0);
        expect(progress.records.size).toBe(0);
    });

    it("undoes an import whose run stopped updating its record, but not one still running", async () => {
        const { dhis2, progress, repositories } = setup([]);
        dhis2.trackedEntities.set("crashed0001", ORG_UNIT);
        progress.ids.set(`${UPLOAD_ID}-0`, ["crashed0001"]);
        progress.records.set(UPLOAD_ID, record({ heartbeatAt: new Date().toISOString() }));

        expect(await recoverInterruptedAsyncUploads(repositories).toPromise()).toEqual([]);
        expect(dhis2.trackedEntities.size).toBe(1);

        const stale = new Date(Date.now() - ASYNC_UPLOAD_STALE_AFTER_MS - 1000).toISOString();
        progress.records.set(UPLOAD_ID, record({ heartbeatAt: stale }));

        expect(await recoverInterruptedAsyncUploads(repositories).toPromise()).toEqual([UPLOAD_ID]);
        expect(dhis2.trackedEntities.size).toBe(0);
    });

    it("refuses to import an upload another process is importing", async () => {
        const { dhis2, progress, run } = setup(sixRows);
        progress.records.set(UPLOAD_ID, record({ heartbeatAt: new Date().toISOString() }));

        const { error } = await run();

        expect(error).toContain("already being imported");
        expect(dhis2.importCalls).toBe(0);
    });

    it("does not import again an upload an earlier run completed", async () => {
        const { dhis2, run } = setup(sixRows);
        await run();
        const importCalls = dhis2.importCalls;

        const { data, error } = await run();

        expect(error).toBeUndefined();
        expect(dhis2.importCalls).toBe(importCalls);
        expect(dhis2.trackedEntities.size).toBe(6);
        expect(data?.length).toBeGreaterThan(0);
    });

    it("fails, rather than report no errors, when the summaries of an already completed upload cannot be read", async () => {
        const { repositories, run } = setup(sixRows);
        await run();
        Object.assign(repositories.glassUploadsRepository, {
            getImportSummaries: () => Future.error("HTTP 500"),
        });

        const { data, error } = await run();

        expect(data).toBeUndefined();
        expect(error).toBe("HTTP 500");
    });
});

// W1 (B-02): anyone who can write the progress namespace could make the server delete the patients it lists.
describe("Undo of an async upload checks the upload record first", () => {
    beforeEach(() => {
        vi.spyOn(consoleLogger, "error").mockImplementation(() => {});
        vi.spyOn(consoleLogger, "debug").mockImplementation(() => {});
    });
    afterEach(() => vi.restoreAllMocks());

    /** A record that asks to undo `ids`, the tracked entities in DHIS2 being in `orgUnit`. */
    function interrupted(ids: Id[], orgUnit: Id, changes: Partial<AsyncUploadProgress> = {}) {
        const context = setup([]);
        ids.forEach(id => context.dhis2.trackedEntities.set(id, orgUnit));
        context.progress.ids.set(`${changes.uploadId ?? UPLOAD_ID}-0`, ids);
        context.progress.records.set(changes.uploadId ?? UPLOAD_ID, record({ state: "UNDO_REQUIRED", ...changes }));
        return context;
    }

    function expectRefusedAndLogged(context: ReturnType<typeof setup>, recovered: Id[] | undefined, kept: number) {
        expect(recovered).toEqual([]);
        expect(context.dhis2.trackedEntities.size).toBe(kept);
        expect(consoleLogger.error).toHaveBeenCalledWith(expect.stringContaining("stopped without deleting"));
    }

    it.each([
        ["AMR - Individual", AMR_INDIVIDUAL_MODULE_ID],
        ["AMR - Fungal", AMR_FUNGAL_MODULE_ID],
    ])("undoes a genuine interrupted %s upload: only its own tracked entities", async (_name, module) => {
        const context = interrupted(["mine0000001", "mine0000002"], ORG_UNIT);
        context.uploads.set(UPLOAD_ID, { id: UPLOAD_ID, orgUnit: ORG_UNIT, module });
        context.dhis2.trackedEntities.set("other000001", ORG_UNIT);

        const recovered = await recoverInterruptedAsyncUploads(context.repositories).toPromise();

        expect(recovered).toEqual([UPLOAD_ID]);
        expect(Array.from(context.dhis2.trackedEntities.keys())).toEqual(["other000001"]);
        expect(context.progress.records.size).toBe(0);
    });

    it("refuses a record naming another country than its upload record", async () => {
        // A real upload of ORG_UNIT; the record names otherOu0001 and lists that country's patients.
        const context = interrupted(["victim00001", "victim00002"], "otherOu0001", { orgUnit: "otherOu0001" });

        const recovered = await recoverInterruptedAsyncUploads(context.repositories).toPromise();

        expectRefusedAndLogged(context, recovered, 2);
        expect(context.progress.records.get(UPLOAD_ID)?.state).toBe("UNDO_REQUIRED");
    });

    it("refuses a record naming another tracked entity type", async () => {
        const context = interrupted(["victim00001"], ORG_UNIT, { trackedEntityType: "otherTet001" });

        const recovered = await recoverInterruptedAsyncUploads(context.repositories).toPromise();

        expectRefusedAndLogged(context, recovered, 1);
    });

    it("refuses a record whose upload is of a module that creates no tracked entities", async () => {
        const context = interrupted(["victim00001"], ORG_UNIT);
        context.uploads.set(UPLOAD_ID, { id: UPLOAD_ID, orgUnit: ORG_UNIT, module: AMC_MODULE_ID });

        const recovered = await recoverInterruptedAsyncUploads(context.repositories).toPromise();

        expectRefusedAndLogged(context, recovered, 1);
    });

    // B-02 lock-down: the keys are public read/write by default, so a user could write a record the server then acts on.
    describe("who wrote the progress keys", () => {
        it("refuses a record that was not created by the server account", async () => {
            const context = interrupted(["victim00001"], ORG_UNIT);
            context.progress.writers.set(UPLOAD_ID, { createdBy: "country.user", lastUpdatedBy: "country.user" });

            const recovered = await recoverInterruptedAsyncUploads(context.repositories).toPromise();

            expectRefusedAndLogged(context, recovered, 1);
            expect(context.progress.records.get(UPLOAD_ID)?.state).toBe("UNDO_REQUIRED");
        });

        it("refuses a record the server created but another account edited since", async () => {
            const context = interrupted(["victim00001"], ORG_UNIT);
            context.progress.writers.set(UPLOAD_ID, { createdBy: SERVER_ACCOUNT, lastUpdatedBy: "country.user" });

            const recovered = await recoverInterruptedAsyncUploads(context.repositories).toPromise();

            expectRefusedAndLogged(context, recovered, 1);
        });

        it("undoes a record the server created and never saw edited, when every other check passes", async () => {
            const context = interrupted(["mine0000001"], ORG_UNIT);
            context.progress.writers.set(UPLOAD_ID, { createdBy: SERVER_ACCOUNT, lastUpdatedBy: undefined });

            const recovered = await recoverInterruptedAsyncUploads(context.repositories).toPromise();

            expect(recovered).toEqual([UPLOAD_ID]);
            expect(context.dhis2.trackedEntities.size).toBe(0);
        });

        it("refuses when the creator cannot be determined", async () => {
            const context = interrupted(["victim00001"], ORG_UNIT);
            context.progress.writers.set(UPLOAD_ID, { createdBy: undefined, lastUpdatedBy: undefined });

            const recovered = await recoverInterruptedAsyncUploads(context.repositories).toPromise();

            expectRefusedAndLogged(context, recovered, 1);
        });

        it("refuses when the creator cannot be read at all", async () => {
            const context = interrupted(["victim00001"], ORG_UNIT);
            context.progress.failWriters = true;

            const recovered = await recoverInterruptedAsyncUploads(context.repositories).toPromise();

            expectRefusedAndLogged(context, recovered, 1);
        });
    });

    describe("an upload record that was deleted meanwhile", () => {
        it("is found with includeDeleted, the normal checks run and the undo goes ahead", async () => {
            const context = interrupted(["mine0000001"], ORG_UNIT);
            context.softDeletedUploads.set(UPLOAD_ID, context.uploads.get(UPLOAD_ID) ?? {});
            context.uploads.delete(UPLOAD_ID);

            const recovered = await recoverInterruptedAsyncUploads(context.repositories).toPromise();

            expect(context.getByIdIncludingDeleted).toHaveBeenCalledWith(UPLOAD_ID);
            expect(recovered).toEqual([UPLOAD_ID]);
            expect(context.dhis2.trackedEntities.size).toBe(0);
        });

        it("still runs the normal checks: a soft-deleted upload of another country refuses", async () => {
            const context = interrupted(["victim00001"], "otherOu0001", { orgUnit: "otherOu0001" });
            context.softDeletedUploads.set(UPLOAD_ID, context.uploads.get(UPLOAD_ID) ?? {});
            context.uploads.delete(UPLOAD_ID);

            const recovered = await recoverInterruptedAsyncUploads(context.repositories).toPromise();

            expectRefusedAndLogged(context, recovered, 1);
        });
    });

    describe("an upload record that is missing entirely", () => {
        it("undoes with the org unit and tracked entity type of a server-owned record", async () => {
            const context = interrupted(["mine0000001", "mine0000002"], ORG_UNIT, { uploadId: "noUpload001" });
            context.dhis2.trackedEntities.set("other000001", "otherOu0001");

            const recovered = await recoverInterruptedAsyncUploads(context.repositories).toPromise();

            expect(recovered).toEqual(["noUpload001"]);
            expect(Array.from(context.dhis2.trackedEntities.keys())).toEqual(["other000001"]);
            expect(context.progress.records.size).toBe(0);
        });

        it("still refuses when a recorded id exists outside the record's org unit", async () => {
            const context = interrupted(["victim00001"], "otherOu0001", { uploadId: "noUpload001" });

            const recovered = await recoverInterruptedAsyncUploads(context.repositories).toPromise();

            expectRefusedAndLogged(context, recovered, 1);
        });

        it("refuses a record that is not server-owned", async () => {
            const context = interrupted(["victim00001"], ORG_UNIT, { uploadId: "noUpload001" });
            context.progress.writers.set("noUpload001", { createdBy: "country.user", lastUpdatedBy: "country.user" });

            const recovered = await recoverInterruptedAsyncUploads(context.repositories).toPromise();

            expectRefusedAndLogged(context, recovered, 1);
        });

        it("refuses when the upload lookup itself fails", async () => {
            const context = interrupted(["victim00001"], ORG_UNIT);
            context.getByIdIncludingDeleted.mockReturnValue(Future.error("HTTP 500"));

            const recovered = await recoverInterruptedAsyncUploads(context.repositories).toPromise();

            expectRefusedAndLogged(context, recovered, 1);
        });
    });

    // Still open after the lock-down: a record the server wrote itself can list ids it did not create. createdBy and
    // createdAt cannot tell which upload made an entity (GLASS-knowledge implementation-log.md, "B-02 status - 17 Nov
    // 2026"). Permanent fix: backlog B-09, store the confirmed created ids in the upload record.
    it.todo(
        "refuses recorded ids the server account did not create after the upload started (needs the DEV read on createdBy)"
    );
});

describe("AsyncImportRISIndividualFungalFile timing", () => {
    beforeEach(() => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        vi.spyOn(console, "debug").mockImplementation(() => {});
        vi.spyOn(console, "log").mockImplementation(() => {});
    });
    afterEach(() => vi.restoreAllMocks());

    const newTimer = () => new JobTimer({ kind: "import", uploadId: UPLOAD_ID });

    it("times every phase of a file read in several windows, and counts the windows", async () => {
        const timer = newTimer();
        const { run } = setup(sixRows, undefined, [], 2);

        const { error } = await run(timer);
        const timing = timer.finish("SUCCESS");

        expect(error).toBeUndefined();
        expect(Object.keys(timing.seconds).sort()).toEqual(
            [
                "dhis2 import",
                "map",
                "other",
                "parse",
                "program metadata",
                "progress record",
                "save results",
                "total",
                "validate",
            ].sort()
        );
        expect(timing.counts).toEqual({ "validation windows": 3, "import windows": 3 });
    });

    it("times a file that is blocked without a DHIS2 import or mapping phase", async () => {
        const timer = newTimer();
        const { run } = setup([row(1, "SECCARE")]);

        await run(timer);
        const { seconds, counts } = timer.finish("BLOCKED");

        expect(seconds).toEqual(expect.objectContaining({ parse: expect.any(Number), validate: expect.any(Number) }));
        expect(seconds).not.toHaveProperty("dhis2 import");
        expect(seconds).not.toHaveProperty("map");
        expect(counts).toEqual({ "validation windows": 1 });
    });

    it("keeps the times measured before a failure, including the undo", async () => {
        const timer = newTimer();
        const { dhis2, run } = setup(sixRows, undefined, [], 2);
        dhis2.failImportCall = 2;

        const { error } = await run(timer);
        const { seconds, counts } = timer.finish("ERROR");

        expect(error).toContain("DHIS2 could not be reached");
        expect(seconds).toEqual(
            expect.objectContaining({ "dhis2 import": expect.any(Number), undo: expect.any(Number) })
        );
        expect(seconds).not.toHaveProperty("save results");
        expect(counts["import windows"]).toBe(2);
    });

    it("times the undo and the saving of results when DHIS2 rejects a window", async () => {
        const timer = newTimer();
        const { dhis2, run } = setup(sixRows, undefined, [], 2);
        dhis2.rejectImportCall = 2;

        await run(timer);
        const { seconds } = timer.finish("BLOCKED");

        expect(seconds).toEqual(
            expect.objectContaining({ undo: expect.any(Number), "save results": expect.any(Number) })
        );
    });

    it("works without a timer, as the other callers do", async () => {
        const { run } = setup(sixRows);

        const { error } = await run();

        expect(error).toBeUndefined();
    });
});

function record(changes: Partial<AsyncUploadProgress>): AsyncUploadProgress {
    return {
        uploadId: UPLOAD_ID,
        runId: "run00000001",
        orgUnit: ORG_UNIT,
        trackedEntityType: "CcgnfemKr5U",
        state: "IN_PROGRESS",
        heartbeatAt: new Date(0).toISOString(),
        savedIdChunks: 1,
        ...changes,
    };
}
