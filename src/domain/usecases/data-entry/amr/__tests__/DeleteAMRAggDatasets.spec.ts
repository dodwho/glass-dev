import { describe, expect, it, vi } from "vitest";
import { Future, FutureData } from "../../../../entities/Future";
import { RISData } from "../../../../entities/data-entry/amr-external/RISData";
import { SampleData } from "../../../../entities/data-entry/amr-external/SampleData";
import { DataValue } from "../../../../entities/data-entry/DataValue";
import { DataValuesSaveSummary, ImportStrategy } from "../../../../entities/data-entry/DataValuesSaveSummary";
import { DEFAULT_CATEGORY_COMBO_ID } from "../../../../entities/GlassMetadataReferences";
import { GlassModule } from "../../../../entities/GlassModule";
import { GlassUploads, GlassUploadsStatus } from "../../../../entities/GlassUploads";
import { CategoryCombo } from "../../../../entities/metadata/CategoryCombo";
import { DataSet } from "../../../../entities/metadata/DataSet";
import { GlassDocumentsRepository } from "../../../../repositories/GlassDocumentsRepository";
import { GlassModuleRepository } from "../../../../repositories/GlassModuleRepository";
import { GlassUploadsRepository } from "../../../../repositories/GlassUploadsRepository";
import { MetadataRepository } from "../../../../repositories/MetadataRepository";
import { DataValuesRepository } from "../../../../repositories/data-entry/DataValuesRepository";
import { RISDataRepository } from "../../../../repositories/data-entry/RISDataRepository";
import { SampleDataRepository } from "../../../../repositories/data-entry/SampleDataRepository";
import { AMR_SPECIMEN_GENDER_AGE_ORIGIN_CC_ID } from "../../utils/getCategoryOptionCombo";
import { AMR_BATCHID_CC_ID, AMR_DATA_PATHOGEN_ANTIBIOTIC_BATCHID_CC_ID } from "../amrAggMetadataIds";
import { DeleteRISDataset } from "../DeleteRISDataset";
import { DeleteSampleDataset } from "../DeleteSampleDataset";
import { ImportRISFile } from "../ImportRISFile";
import { ImportSampleFile } from "../ImportSampleFile";
import { importWithImportedStatusFirst } from "../importWithImportedStatusFirst";

// The app and the background deletion server (cliAsyncDeletions) delete an AMR aggregate upload's data by reading
// its file again. Values its import wrote but the delete misses are left behind as orphans, so a delete must send
// exactly the values the import of the same file sent; except cells another live upload's file also holds, which
// are that upload's data too (CAN 2019, TCD 2023 and mislabelled batches lost data that way on PROD).

const option = (code: string) => ({ id: `opt-${code}`, code });

const demography: CategoryCombo = {
    id: AMR_SPECIMEN_GENDER_AGE_ORIGIN_CC_ID,
    name: "Specimen, gender, origin, age group",
    categories: [],
    categoryOptionCombos: [
        {
            id: "coc-blood-m",
            name: "",
            categoryOptions: [option("BLOOD"), option("M"), option("UNKO"), option("15-24")],
        },
        { id: "coc-urine-f", name: "", categoryOptions: [option("URINE"), option("F"), option("A"), option("25-34")] },
        {
            id: "coc-blood-f",
            name: "",
            categoryOptions: [option("BLOOD"), option("F"), option("UNKO"), option("15-24")],
        },
    ],
};

const pathogenAntibioticBatch: CategoryCombo = {
    id: AMR_DATA_PATHOGEN_ANTIBIOTIC_BATCHID_CC_ID,
    name: "Pathogen, antibiotic, batch",
    categories: [
        { id: "cat-p", code: "PATHOGEN" },
        { id: "cat-a", code: "ANTIBIOTIC" },
        { id: "cat-b", code: "BATCHIDDS" },
    ],
    categoryOptionCombos: [
        { id: "aoc-escc-amp-ds1", name: "", categoryOptions: [option("ESCCOL"), option("AMP"), option("DS1")] },
        { id: "aoc-escc-cip-ds1", name: "", categoryOptions: [option("ESCCOL"), option("CIP"), option("DS1")] },
        { id: "aoc-escc-amp-ds2", name: "", categoryOptions: [option("ESCCOL"), option("AMP"), option("DS2")] },
    ],
};

const risDataSet: DataSet = {
    id: "ris-ds",
    name: "RIS",
    categoryCombo: AMR_DATA_PATHOGEN_ANTIBIOTIC_BATCHID_CC_ID,
    dataElements: [
        {
            id: "de-res",
            name: "Resistant",
            code: "RESISTANT",
            categoryCombo: { id: AMR_SPECIMEN_GENDER_AGE_ORIGIN_CC_ID },
        },
        {
            id: "de-int",
            name: "Intermediate",
            code: "INTERMEDIATE",
            categoryCombo: { id: AMR_SPECIMEN_GENDER_AGE_ORIGIN_CC_ID },
        },
        {
            id: "de-sus",
            name: "Susceptible",
            code: "SUSCEPTIBLE",
            categoryCombo: { id: AMR_SPECIMEN_GENDER_AGE_ORIGIN_CC_ID },
        },
        { id: "de-abc", name: "AB class", code: "ABCLASS", categoryCombo: { id: DEFAULT_CATEGORY_COMBO_ID } },
    ],
};

const batch: CategoryCombo = {
    id: AMR_BATCHID_CC_ID,
    name: "Batch",
    categories: [{ id: "cat-b", code: "BATCHIDDS" }],
    categoryOptionCombos: [{ id: "aoc-ds1", name: "", categoryOptions: [option("DS1")] }],
};

const sampleDataSet: DataSet = {
    id: "sample-ds",
    name: "SAMPLE",
    categoryCombo: AMR_BATCHID_CC_ID,
    dataElements: [
        {
            id: "de-sampled",
            name: "Sampled",
            code: "NUMSAMPLEDPATIENTS",
            categoryCombo: { id: AMR_SPECIMEN_GENDER_AGE_ORIGIN_CC_ID },
        },
        {
            id: "de-infected",
            name: "Infected",
            code: "NUMINFECTED",
            categoryCombo: { id: AMR_SPECIMEN_GENDER_AGE_ORIGIN_CC_ID },
        },
    ],
};

function risRow(overrides: Partial<RISData> = {}): RISData {
    return {
        line: 2,
        COUNTRY: "KOR",
        YEAR: 2025,
        SPECIMEN: "BLOOD",
        GENDER: "M",
        ORIGIN: "UNK",
        AGEGROUP: "15-24",
        BATCHIDDS: "DS1",
        PATHOGEN: "ESCCOL",
        ANTIBIOTIC: "AMP",
        RESISTANT: 3,
        INTERMEDIATE: 0,
        NONSUSCEPTIBLE: 3,
        SUSCEPTIBLE: 10,
        UNKNOWN_NO_AST: 0,
        UNKNOWN_NO_BREAKPOINTS: 0,
        ABCLASS: "ABCLASS Missing",
        ...overrides,
    };
}

function sampleRow(overrides: Partial<SampleData> = {}): SampleData {
    return {
        line: 2,
        COUNTRY: "KOR",
        YEAR: 2025,
        SPECIMEN: "BLOOD",
        GENDER: "M",
        ORIGIN: "UNK",
        AGEGROUP: "15-24",
        BATCHIDDS: "DS1",
        NUMINFECTED: 12,
        NUMSAMPLEDPATIENTS: 400,
        ...overrides,
    };
}

const risRows = [
    risRow(),
    risRow({ ANTIBIOTIC: "CIP", RESISTANT: 1, SUSCEPTIBLE: 0 }),
    risRow({ SPECIMEN: "URINE", GENDER: "F", ORIGIN: "A", AGEGROUP: "25-34", INTERMEDIATE: 2 }),
];
const sampleRows = [
    sampleRow(),
    sampleRow({ SPECIMEN: "URINE", GENDER: "F", ORIGIN: "A", AGEGROUP: "25-34", NUMINFECTED: 0 }),
    sampleRow({ GENDER: "F", NUMINFECTED: 5 }),
];

/**
 * A data values repository that records every save and answers with the count of values it was given. `stored` is
 * what DHIS2 holds now (getStored); `events` lists every read and save in the order they happened.
 */
function recordingRepository(
    options: {
        stored?: (orgUnit: string, period: string) => FutureData<DataValue[]>;
    } = {}
) {
    const events: string[] = [];
    const getStored = vi.fn((_dataSetId: string, orgUnit: string, period: string) => {
        events.push(`read ${orgUnit} ${period}`);
        return options.stored ? options.stored(orgUnit, period) : Future.success<DataValue[], string>([]);
    });
    const save = vi.fn((values: DataValue[], action: ImportStrategy, _dryRun: boolean) => {
        events.push(`${action} ${values.length}`);
        return Future.success<DataValuesSaveSummary, string>({
            status: "SUCCESS",
            description: "",
            importCount: {
                imported: action === "DELETE" ? 0 : values.length,
                updated: 0,
                ignored: 0,
                deleted: action === "DELETE" ? values.length : 0,
            },
            importTime: new Date("2026-10-24T10:00:00Z"),
        });
    });
    return { save, getStored, events, repository: { save, getStored } as unknown as DataValuesRepository };
}

function metadataRepository(dataSet: DataSet, dataSetCombo: CategoryCombo, orgUnits = [{ id: "ou-kor", code: "KOR" }]) {
    return {
        getDataSet: () => Future.success(dataSet),
        getCategoryCombination: (id: string) => Future.success(id === dataSetCombo.id ? dataSetCombo : demography),
        getOrgUnitsByCode: () => Future.success(orgUnits),
        getValidationsDataSet: () => Future.success([]),
        getValidationRuleInstructions: () => Future.success([]),
    } as unknown as MetadataRepository;
}

const sentValues = (save: ReturnType<typeof recordingRepository>["save"]) => save.mock.calls.flatMap(call => call[0]);

const cellKey = (value: DataValue) =>
    [value.orgUnit, value.period, value.dataElement, value.categoryOptionCombo, value.attributeOptionCombo].join("|");

function upload(overrides: Partial<GlassUploads> = {}): GlassUploads {
    return {
        id: "upload-deleted",
        fileId: "file-0",
        fileName: "RIS_KOR_2025_DS1.csv",
        fileType: "RIS",
        module: "module-amr",
        orgUnit: "ou-kor",
        period: "2025",
        status: "COMPLETED",
        ...overrides,
    } as GlassUploads;
}

type OtherUpload = { status: GlassUploadsStatus; fileType?: string; fileId: string; module?: string };

/**
 * The deleted upload plus `others` for the same country and year. A stored file "file-N" downloads as an N-byte
 * buffer, so the data repositories can tell the files apart; "file-unreadable" fails to download; "file-dropped-1"
 * drops the connection once, then downloads as "file-1".
 */
function uploadsAndFiles(others: OtherUpload[], fileType = "RIS") {
    let dropped = false;
    const glassUploadsRepository = {
        getUploadsByModuleOUPeriod: () =>
            Future.success([
                upload({ fileType }),
                ...others.map((other, index) =>
                    upload({
                        id: `upload-${index}`,
                        fileName: `other-${index}.csv`,
                        fileType,
                        ...other,
                    })
                ),
            ]),
    } as unknown as GlassUploadsRepository;
    const glassDocumentsRepository = {
        download: (fileId: string) => {
            if (fileId === "file-unreadable") return Future.error("404 Not Found");
            if (fileId === "file-dropped-1" && !dropped) {
                dropped = true;
                return Future.error("socket hang up");
            }
            return Future.success({
                arrayBuffer: () => Promise.resolve(new ArrayBuffer(Number(fileId.split("-").pop()))),
            } as unknown as Blob);
        },
    } as unknown as GlassDocumentsRepository;
    const glassModuleRepository = {
        getAll: () =>
            Future.success([
                { id: "module-amr", name: "AMR" },
                { id: "module-individual", name: "AMR - Individual" },
            ]),
    } as unknown as GlassModuleRepository;
    return { glassUploadsRepository, glassDocumentsRepository, glassModuleRepository };
}

describe("DeleteRISDataset", () => {
    const metadata = metadataRepository(risDataSet, pathogenAntibioticBatch);
    // file-0: the deleted upload's file; file-1: repeats its first row; file-2: the same row, but under batch DS2
    const filesBySize: Record<number, RISData[]> = { 0: risRows, 1: [risRow()], 2: [risRow({ BATCHIDDS: "DS2" })] };
    const risRepository = {
        get: () => Future.success(risRows),
        getFromArrayBuffer: (arrayBuffer: ArrayBuffer) => Future.success(filesBySize[arrayBuffer.byteLength]),
    } as unknown as RISDataRepository;
    const module = {
        consistencyChecks: { specimenPathogen: { BLOOD: [{ ESCCOL: ["AMP", "CIP"] }], URINE: [{ ESCCOL: ["AMP"] }] } },
    } as unknown as GlassModule;

    async function imported(): Promise<DataValue[]> {
        const { save, repository } = recordingRepository();
        const moduleRepository = { getByName: () => Future.success(module) } as unknown as GlassModuleRepository;
        const summary = await new ImportRISFile(risRepository, metadata, repository, moduleRepository)
            .importRISFile({} as File, "DS1", "2025", "CREATE_AND_UPDATE", "ou-kor", "KOR", false)
            .toPromise();
        expect(summary.blockingErrors).toEqual([]);
        return sentValues(save);
    }

    const deleter = (
        repository: DataValuesRepository,
        others: OtherUpload[] = [],
        repositories = uploadsAndFiles(others)
    ) =>
        new DeleteRISDataset({
            risDataRepository: risRepository,
            metadataRepository: metadata,
            dataValuesRepository: repository,
            ...repositories,
        });

    it("deletes exactly the values the import of the same file wrote", async () => {
        const { save, repository } = recordingRepository();
        const summary = await deleter(repository).delete(upload(), new ArrayBuffer(0), undefined).toPromise();
        expect(sentValues(save)).toEqual(await imported());
        expect(save.mock.calls.map(call => [call[1], call[2]])).toEqual([["DELETE", false]]);
        expect(summary.importCount.deleted).toBe(risRows.length * risDataSet.dataElements.length);
    });

    it("deletes in chunks of the module's delete chunk size, sending every value once", async () => {
        const { save, repository } = recordingRepository();
        const summary = await deleter(repository).delete(upload(), new ArrayBuffer(0), 5).toPromise();
        expect(save.mock.calls.map(call => call[0].length)).toEqual([5, 5, 2]);
        expect(sentValues(save)).toEqual(await imported());
        expect(summary.importCount.deleted).toBe(12);
    });

    it("keeps the cells another live upload's file also holds and deletes the rest", async () => {
        const { save, repository } = recordingRepository();
        await deleter(repository, [{ status: "COMPLETED", fileId: "file-1" }])
            .delete(upload(), new ArrayBuffer(0), undefined)
            .toPromise();

        const all = await imported();
        // The first row's 4 cells, including the AB class cell it shares with the third row (same pathogen/antibiotic)
        const held = new Set(all.slice(0, risDataSet.dataElements.length).map(cellKey));
        const expected = all.filter(value => !held.has(cellKey(value)));
        expect(expected).toHaveLength(7);
        expect(sentValues(save)).toEqual(expected);
    });

    it("counts IMPORTED and VALIDATED uploads as live too, and compares the rows' batch, not the upload's", async () => {
        const { save, repository } = recordingRepository();
        await deleter(repository, [
            { status: "IMPORTED", fileId: "file-1" },
            { status: "VALIDATED", fileId: "file-2" },
        ])
            .delete(upload(), new ArrayBuffer(0), undefined)
            .toPromise();

        expect(sentValues(save)).toHaveLength(7);
    });

    it("ignores uploads that hold no data, other file types and the deleted upload itself", async () => {
        const { save, repository } = recordingRepository();
        await deleter(repository, [
            { status: "UPLOADED", fileId: "file-1" },
            { status: "COMPLETED", fileType: "SAMPLE", fileId: "file-1" },
            { status: "COMPLETED", fileType: "RIS Individual", fileId: "file-1", module: "module-individual" },
        ])
            .delete(upload({ status: "UPLOADED" }), new ArrayBuffer(0), undefined)
            .toPromise();

        expect(sentValues(save)).toEqual(await imported());
    });

    it("retries a download whose connection dropped, then keeps that upload's cells", async () => {
        const { save, repository } = recordingRepository();
        await deleter(repository, [{ status: "COMPLETED", fileId: "file-dropped-1" }])
            .delete(upload(), new ArrayBuffer(0), undefined)
            .toPromise();

        expect(sentValues(save)).toHaveLength(7);
    });

    it("deletes nothing when another live upload's file cannot be read", async () => {
        const { save, repository } = recordingRepository();
        const result = await deleter(repository, [{ status: "COMPLETED", fileId: "file-unreadable" }])
            .delete(upload(), new ArrayBuffer(0), undefined)
            .runAsync();

        expect(result.error).toContain("Nothing was deleted");
        expect(result.error).toContain("other-0.csv");
        expect(save).not.toHaveBeenCalled();
    });
});

describe("DeleteSampleDataset", () => {
    const orgUnits = [
        { id: "ou-kor", code: "KOR" },
        { id: "ou-xyz", code: "XYZ" },
    ];
    const metadata = metadataRepository(sampleDataSet, batch, orgUnits);
    const sampleRepositoryOf = (rows: SampleData[]) =>
        ({
            get: () => Future.success(rows),
            getFromArrayBuffer: () => Future.success(rows),
        } as unknown as SampleDataRepository);
    const sampleRepository = sampleRepositoryOf(sampleRows);

    async function importedFrom(rows: SampleData[]): Promise<DataValue[]> {
        const { save, repository } = recordingRepository();
        const summary = await new ImportSampleFile(sampleRepositoryOf(rows), metadata, repository)
            .import({} as File, "DS1", "2025", "CREATE_AND_UPDATE", "ou-kor", "KOR", false)
            .toPromise();
        expect(summary.blockingErrors).toEqual([]);
        return sentValues(save);
    }
    const imported = () => importedFrom(sampleRows);

    /** What DHIS2 returns for the data set, org unit and period asked for, as getSet does. */
    const storedFrom = (values: DataValue[]) => (orgUnit: string, period: string) =>
        Future.success<DataValue[], string>(values.filter(v => v.orgUnit === orgUnit && v.period === period));
    const withValue = (values: DataValue[], index: number, value: string) =>
        values.map((v, i) => (i === index ? { ...v, value } : v));
    const without = (values: DataValue[], ...indexes: number[]) => values.filter((_v, i) => !indexes.includes(i));

    // The cells of sampleRows, in order: [0] sampled and [1] infected of row 1 (400, 12), [2] and [3] of row 2
    // (400, 0), [4] and [5] of row 3 (400, 5).
    const deleter = (repository: DataValuesRepository, others: OtherUpload[] = [], rows = sampleRows) =>
        new DeleteSampleDataset({
            sampleDataRepository: sampleRepositoryOf(rows),
            metadataRepository: metadata,
            dataValuesRepository: repository,
            ...uploadsAndFiles(others, "SAMPLE"),
        });

    const sampleUpload = upload({ fileType: "SAMPLE" });
    const run = (repository: DataValuesRepository, chunkSize?: number, others: OtherUpload[] = [], rows = sampleRows) =>
        deleter(repository, others, rows).delete(sampleUpload, new ArrayBuffer(0), chunkSize).toPromise();

    /** The whole upload is refused: ERROR with a reason, nothing counted as deleted, no save of any kind. */
    function expectRefused(
        summary: Awaited<ReturnType<typeof run>>,
        save: ReturnType<typeof recordingRepository>["save"]
    ) {
        expect(save).not.toHaveBeenCalled();
        expect(summary.status).toBe("ERROR");
        expect(summary.importCount).toEqual({ imported: 0, updated: 0, ignored: 0, deleted: 0, total: 0 });
        expect(summary.blockingErrors.length).toBeGreaterThan(0);
        expect(summary.blockingErrors[0]?.error).toContain("Nothing was deleted");
    }

    describe("when every cell still holds the value of the file", () => {
        it("deletes exactly the values the import of the same file wrote, after reading what is stored", async () => {
            const { save, repository, events } = recordingRepository({ stored: storedFrom(await imported()) });
            const summary = await run(repository);
            expect(sentValues(save)).toEqual(await imported());
            expect(summary.status).toBe("SUCCESS");
            expect(summary.importCount.deleted).toBe(6);
            expect(events).toEqual(["read ou-kor 2025", "DELETE 6"]);
        });

        it("deletes a cell holding the real zero of the file", async () => {
            const { save, repository } = recordingRepository({ stored: storedFrom(await imported()) });
            await run(repository);
            expect(sentValues(save).map(v => v.value)).toEqual(["400", "12", "400", "0", "400", "5"]);
        });

        it("takes a stored 5.0 for the 5 of the file", async () => {
            const stored = withValue(await imported(), 5, "5.0");
            const { save, repository } = recordingRepository({ stored: storedFrom(stored) });
            const summary = await run(repository);
            expect(summary.status).toBe("SUCCESS");
            expect(sentValues(save)).toEqual(await imported());
        });

        it("deletes in chunks, sending every value once, only after all reads", async () => {
            const { save, repository, events } = recordingRepository({ stored: storedFrom(await imported()) });
            const summary = await run(repository, 4);
            expect(save.mock.calls.map(call => call[0].length)).toEqual([4, 2]);
            expect(summary.importCount.deleted).toBe(6);
            expect(events).toEqual(["read ou-kor 2025", "DELETE 4", "DELETE 2"]);
        });

        // The upload's own country and year only (getValuesOfUploadScope, before the preflight): a file that also holds
        // rows of another year or country is read for the upload's own organisation unit and period alone, and the
        // cells of the others are never read, checked or sent.
        it("reads only the organisation unit and period of the upload, before the first delete, when the file also holds rows of another year and country", async () => {
            const rows = [sampleRow(), sampleRow({ YEAR: 2024 }), sampleRow({ COUNTRY: "XYZ", NUMINFECTED: 4 })];
            const own = await importedFrom([sampleRow()]); // sampled 400 and infected 12 of one row
            const odd = withValue(own, 1, "99"); // the cells of the other rows do not hold the file's counts
            const stored = [
                ...own,
                ...odd.map(v => ({ ...v, period: "2024" })),
                ...odd.map(v => ({ ...v, orgUnit: "ou-xyz" })),
            ];
            const { save, repository, events } = recordingRepository({ stored: storedFrom(stored) });
            const summary = await run(repository, undefined, [], rows);
            expect(summary.status).toBe("SUCCESS");
            expect(events).toEqual(["read ou-kor 2025", "DELETE 2"]);
            expect(sentValues(save)).toEqual(own);
        });
    });

    describe("when a cell no longer holds the value of the file", () => {
        // Pre-patch reproduction: the file says X = 5, DHIS2 holds 7, no other live upload holds X. The old
        // code put X in its delete request; the guard must refuse the whole upload before any request.
        it("refuses the whole upload, deleting nothing, when one cell holds another count", async () => {
            const stored = withValue(await imported(), 5, "7");
            const { save, repository } = recordingRepository({ stored: storedFrom(stored) });
            const summary = await run(repository);
            expectRefused(summary, save);
            expect(summary.blockingErrors[1]?.error).toContain("file 5, DHIS2 7");
        });

        it("refuses the whole upload when one cell differs and the other five are exact", async () => {
            const stored = withValue(await imported(), 0, "401");
            const { save, repository } = recordingRepository({ stored: storedFrom(stored) });
            expectRefused(await run(repository), save);
        });

        it("refuses a real zero in the file against a stored 7", async () => {
            const stored = withValue(await imported(), 3, "7");
            const { save, repository } = recordingRepository({ stored: storedFrom(stored) });
            expectRefused(await run(repository), save);
        });

        it("refuses in chunked mode before the first chunk is sent, even if the odd cell is in the last chunk", async () => {
            const stored = withValue(await imported(), 5, "7");
            const { save, repository } = recordingRepository({ stored: storedFrom(stored) });
            expectRefused(await run(repository, 2), save);
        });

        it("is not blocked by an odd cell of another year or country, which is never read", async () => {
            const rows = [sampleRow(), sampleRow({ YEAR: 2024 }), sampleRow({ COUNTRY: "XYZ" })];
            const own = await importedFrom([sampleRow()]);
            const odd = withValue(own, 1, "99");
            const stored = [
                ...own,
                ...odd.map(v => ({ ...v, period: "2024" })),
                ...odd.map(v => ({ ...v, orgUnit: "ou-xyz" })),
            ];
            const { save, repository } = recordingRepository({ stored: storedFrom(stored) });
            const summary = await run(repository, undefined, [], rows);
            expect(summary.status).toBe("SUCCESS");
            expect(sentValues(save)).toEqual(own);
        });

        it("refuses an Individual SAMPLE upload the same way", async () => {
            const stored = withValue(await imported(), 5, "7");
            const { save, repository } = recordingRepository({ stored: storedFrom(stored) });
            const individual = upload({ fileType: "SAMPLE File", module: "module-individual" });
            const summary = await new DeleteSampleDataset({
                sampleDataRepository: sampleRepository,
                metadataRepository: metadata,
                dataValuesRepository: repository,
                ...uploadsAndFiles([], "SAMPLE File"),
            })
                .delete(individual, new ArrayBuffer(0), undefined)
                .toPromise();
            expectRefused(summary, save);
        });

        it("refuses a coordinate the file repeats with different values", async () => {
            const rows = [sampleRow({ NUMINFECTED: 3 }), sampleRow({ NUMINFECTED: 5 })];
            const stored = await importedFrom([rows[1] as SampleData]);
            const { save, repository } = recordingRepository({ stored: storedFrom(stored) });
            expectRefused(await run(repository, undefined, [], rows), save);
        });
    });

    describe("a cell that holds nothing", () => {
        it("does not send a cell DHIS2 does not hold, and still deletes the exact ones", async () => {
            const all = await imported();
            const { save, repository } = recordingRepository({ stored: storedFrom(without(all, 1)) });
            const summary = await run(repository);
            expect(summary.status).toBe("SUCCESS");
            expect(sentValues(save)).toEqual(without(all, 1));
        });

        it("does not send a zero of the file that DHIS2 does not hold (a missing value is not a zero)", async () => {
            const all = await imported();
            const { save, repository } = recordingRepository({ stored: storedFrom(without(all, 3)) });
            const summary = await run(repository);
            expect(summary.status).toBe("SUCCESS");
            expect(sentValues(save)).toEqual(without(all, 3));
            expect(sentValues(save).some(v => v.value === "0")).toBe(false);
        });

        it("sends nothing, and reports success, when DHIS2 holds none of the cells", async () => {
            const { save, repository } = recordingRepository({ stored: storedFrom([]) });
            const summary = await run(repository);
            expect(summary.status).toBe("SUCCESS");
            expect(sentValues(save)).toEqual([]);
        });
    });

    describe("a value that is not a count", () => {
        const sampleWith = (infected: number) => [sampleRow({ NUMINFECTED: infected })];

        it("refuses a file value that is not a count when DHIS2 holds the cell (the import could not have stored it)", async () => {
            const stored = await importedFrom(sampleWith(5));
            const { save, repository } = recordingRepository({ stored: storedFrom(stored) });
            expectRefused(await run(repository, undefined, [], sampleWith(Number.NaN)), save);
        });

        it("does not refuse a file value that is not a count when DHIS2 holds nothing there", async () => {
            const rows = sampleWith(Number.NaN);
            const stored = without(await importedFrom(sampleWith(5)), 1);
            const { save, repository } = recordingRepository({ stored: storedFrom(stored) });
            const summary = await run(repository, undefined, [], rows);
            expect(summary.status).toBe("SUCCESS");
            expect(sentValues(save)).toEqual(stored);
        });

        it.each(["abc", "2.5", "-3", "", "1e3", " "])("refuses a stored value %j", async value => {
            const stored = withValue(await imported(), 1, value);
            const { save, repository } = recordingRepository({ stored: storedFrom(stored) });
            expectRefused(await run(repository), save);
        });
    });

    // A blank count is missing, not 0 (SampleDataCSVDeafultRepository). An upload imported before that change may hold
    // a "0" that the import wrote for the blank cell; the file now says "missing", so that cell is refused.
    describe("a blank count of the file (missing, not 0)", () => {
        const blankInfected = [sampleRow({ NUMINFECTED: null })];

        it("refuses the upload when DHIS2 holds a 0 that an earlier import wrote for the blank", async () => {
            const stored = await importedFrom([sampleRow({ NUMINFECTED: 0 })]); // sampled 400 and infected "0"
            const { save, repository } = recordingRepository({ stored: storedFrom(stored) });
            expectRefused(await run(repository, undefined, [], blankInfected), save);
        });

        it("deletes the other cells and sends nothing for the blank when DHIS2 holds nothing for it", async () => {
            const stored = (await importedFrom([sampleRow({ NUMINFECTED: 0 })])).filter(v => v.value !== "0");
            const { save, repository } = recordingRepository({ stored: storedFrom(stored) });
            const summary = await run(repository, undefined, [], blankInfected);
            expect(summary.status).toBe("SUCCESS");
            expect(sentValues(save).map(v => v.value)).toEqual(["400"]);
        });

        it("still deletes a stored 0 against a real 0 of the file", async () => {
            const rows = [sampleRow({ NUMINFECTED: 0 })];
            const { save, repository } = recordingRepository({ stored: storedFrom(await importedFrom(rows)) });
            const summary = await run(repository, undefined, [], rows);
            expect(summary.status).toBe("SUCCESS");
            expect(sentValues(save).map(v => v.value)).toEqual(["400", "0"]);
        });
    });

    describe("a read that cannot establish the stored values", () => {
        it("refuses, with no delete, when the read fails", async () => {
            const { save, repository } = recordingRepository({ stored: () => Future.error("404 Not Found") });
            const summary = await run(repository);
            expectRefused(summary, save);
            expect(summary.blockingErrors[0]?.error).toContain("404 Not Found");
        });

        it("is not refused by a failing read for another year or country, which is never made", async () => {
            const rows = [sampleRow(), sampleRow({ YEAR: 2024 }), sampleRow({ COUNTRY: "XYZ" })];
            const own = await importedFrom([sampleRow()]);
            const { save, getStored, repository } = recordingRepository({
                stored: (orgUnit, period) =>
                    orgUnit === "ou-kor" && period === "2025"
                        ? storedFrom(own)(orgUnit, period)
                        : Future.error("404 Not Found"),
            });
            const summary = await run(repository, undefined, [], rows);
            expect(summary.status).toBe("SUCCESS");
            expect(getStored).toHaveBeenCalledTimes(1);
            expect(sentValues(save)).toEqual(own);
        });

        // Every read must be handled by the Future that waits for it: a read that fails after another one has already
        // failed must not become an unhandled rejection, which ends a Node server process.
        // After the own-scope filter a file has one organisation unit and period, so one read; the reads stay sequential
        // in preflight(), so two failing reads could never be pending at once.
        it("refuses once, with no delete and no unhandled rejection, when the read fails", async () => {
            const unhandled: unknown[] = [];
            const onUnhandled = (reason: unknown) => unhandled.push(reason);
            process.on("unhandledRejection", onUnhandled);
            try {
                const { save, getStored, repository } = recordingRepository({
                    stored: () => Future.error("404 Not Found"),
                });

                const summary = await run(repository);
                await new Promise(resolve => setTimeout(resolve, 50));

                expectRefused(summary, save);
                expect(getStored).toHaveBeenCalledTimes(1);
                expect(unhandled).toEqual([]);
            } finally {
                process.off("unhandledRejection", onUnhandled);
            }
        });

        const malformed: Array<[string, unknown]> = [
            ["no list", undefined],
            ["a text", "oops"],
            ["a value that is a number", [{ dataElement: "de-infected", value: 5 }]],
            ["a value that is missing", [{ dataElement: "de-infected" }]],
            ["a null entry", [null]],
        ];
        it.each(malformed)("refuses, with no delete, when the read returns %s", async (_name, response) => {
            const { save, repository } = recordingRepository({
                stored: () => Future.success(response as unknown as DataValue[]),
            });
            expectRefused(await run(repository), save);
        });

        it("refuses, with no delete, when DHIS2 returns the same coordinate twice", async () => {
            const all = await imported();
            const { save, repository } = recordingRepository({ stored: storedFrom([...all, ...all]) });
            expectRefused(await run(repository), save);
        });
    });

    // The clean-up after a failed import (ConsistencyChecks.removeImportedValues, amr_agg_bulk_upload) deletes the
    // values the import wrote. Its refusal is an ERROR: the caller treats it as a failed clean-up, the uploads stay
    // IMPORTED and nothing is deleted.
    describe("as the clean-up after a failed import", () => {
        it("keeps the upload IMPORTED, deletes nothing and reports the import's own error when the clean-up is refused", async () => {
            const stored = withValue(await imported(), 5, "7");
            const { save, repository } = recordingRepository({ stored: storedFrom(stored) });
            const statuses: string[] = [];

            const result = await importWithImportedStatusFirst({
                uploadIds: ["upload-deleted"],
                setStatus: (id, status) => {
                    statuses.push(`${id} ${status}`);
                    return Future.success(undefined);
                },
                runImport: () => Future.error<string, void>("the import failed"),
                removeImportedValues: () =>
                    deleter(repository)
                        .delete(sampleUpload, new ArrayBuffer(0), undefined)
                        .flatMap(summary =>
                            summary.status === "ERROR"
                                ? Future.error<string, void>("the SAMPLE values could not be deleted")
                                : Future.success(undefined)
                        ),
            }).runAsync();

            expect(result.error).toEqual({ error: "the import failed", dataMayRemain: true });
            expect(statuses).toEqual(["upload-deleted IMPORTED"]);
            expect(save).not.toHaveBeenCalled();
        });
    });

    describe("cells another live upload holds (existing protection)", () => {
        it("keeps the cells an AMR - Individual SAMPLE upload holds", async () => {
            const { save, repository } = recordingRepository({ stored: storedFrom(await imported()) });
            await run(repository, undefined, [
                { status: "COMPLETED", fileType: "SAMPLE File", fileId: "file-3", module: "module-individual" },
            ]);
            expect(sentValues(save)).toEqual([]);
        });

        it("keeps every cell when another live upload holds the same file (the same batch uploaded twice)", async () => {
            const { save, repository } = recordingRepository({ stored: storedFrom(await imported()) });
            await run(repository, undefined, [{ status: "COMPLETED", fileId: "file-3" }]);
            expect(sentValues(save)).toEqual([]);
        });

        it("does not read a cell another live upload holds as changed: it is not a candidate", async () => {
            const stored = withValue(await imported(), 5, "7");
            const { save, repository } = recordingRepository({ stored: storedFrom(stored) });
            const summary = await run(repository, undefined, [{ status: "COMPLETED", fileId: "file-3" }]);
            expect(summary.status).toBe("SUCCESS");
            expect(sentValues(save)).toEqual([]);
        });

        it("still refuses the whole upload when a cell that no other upload holds has changed", async () => {
            // file-4: another live upload whose file holds only the first row's two cells
            const all = await imported();
            const stored = withValue(all, 5, "7");
            const { save, repository } = recordingRepository({ stored: storedFrom(stored) });
            const other = { status: "COMPLETED" as const, fileId: "file-4" };
            const sampleRepositoryBySize = {
                get: () => Future.success(sampleRows),
                getFromArrayBuffer: (buffer: ArrayBuffer) =>
                    Future.success(buffer.byteLength === 4 ? [sampleRows[0] as SampleData] : sampleRows),
            } as unknown as SampleDataRepository;
            const summary = await new DeleteSampleDataset({
                sampleDataRepository: sampleRepositoryBySize,
                metadataRepository: metadata,
                dataValuesRepository: repository,
                ...uploadsAndFiles([other], "SAMPLE"),
            })
                .delete(sampleUpload, new ArrayBuffer(0), undefined)
                .toPromise();
            expectRefused(summary, save);
        });
    });
});

// The file is named by the upload record's pointer, which its owner can edit, and the server's account may reach more
// than the upload's country: nothing is deleted unless every value of the file is of the upload's country and year.
/** Stands for a repository the delete must not use: every call fails. */
const unreadable = <T>(name: string): T =>
    new Proxy({}, { get: (_target, key) => () => Future.error(`${name}.${String(key)} must not be called`) }) as T;

describe("deleting an upload whose file names another country or year", () => {
    const twoCountries = (dataSet: DataSet, dataSetCombo: CategoryCombo) =>
        ({
            ...metadataRepository(dataSet, dataSetCombo),
            getOrgUnitsByCode: (codes: string[]) =>
                Future.success(
                    [
                        { id: "ou-kor", code: "KOR" },
                        { id: "ou-aaa", code: "AAA" },
                    ].filter(({ code }) => codes.includes(code))
                ),
        } as unknown as MetadataRepository);

    const risDeleter = (rows: RISData[], repository: DataValuesRepository) =>
        new DeleteRISDataset({
            risDataRepository: { getFromArrayBuffer: () => Future.success(rows) } as unknown as RISDataRepository,
            metadataRepository: twoCountries(risDataSet, pathogenAntibioticBatch),
            dataValuesRepository: repository,
            ...uploadsAndFiles([]),
        });

    const sampleDeleter = (rows: SampleData[], repository: DataValuesRepository) =>
        new DeleteSampleDataset({
            sampleDataRepository: { getFromArrayBuffer: () => Future.success(rows) } as unknown as SampleDataRepository,
            metadataRepository: twoCountries(sampleDataSet, batch),
            dataValuesRepository: repository,
            ...uploadsAndFiles([], "SAMPLE"),
        });

    const own = [risRow(), risRow({ ANTIBIOTIC: "CIP" })];
    const ownSample = [sampleRow(), sampleRow({ GENDER: "F" })];
    // PREPROD: 22 files of UPLOADED uploads hold such rows (RIS 15 another year, 2 another country; SAMPLE 4 and 1)
    const cases = [
        ["another country", { COUNTRY: "AAA" }],
        ["another year", { YEAR: 2024 }],
        ["a country code that is not an org unit", { COUNTRY: "ZZZ" }],
    ] as const;
    const uploaded = (fields: Partial<GlassUploads> = {}) => upload({ status: "UPLOADED", ...fields });

    // What DHIS2 holds for a SAMPLE upload that was imported and not changed since: the values the import wrote (the
    // preflight deletes a cell only when DHIS2 still holds the count of the file). The default fake holds nothing,
    // which is a real answer too (every cell already gone), and then nothing is sent.
    async function heldAfterImportOf(
        rows: SampleData[]
    ): Promise<(orgUnit: string, period: string) => FutureData<DataValue[]>> {
        const { save, repository } = recordingRepository();
        const summary = await new ImportSampleFile(
            {
                get: () => Future.success(rows),
                getFromArrayBuffer: () => Future.success(rows),
            } as unknown as SampleDataRepository,
            twoCountries(sampleDataSet, batch),
            repository
        )
            .import({} as File, "DS1", "2025", "CREATE_AND_UPDATE", "ou-kor", "KOR", false)
            .toPromise();
        expect(summary.blockingErrors).toEqual([]);
        const written = sentValues(save);
        return (orgUnit, period) =>
            Future.success<DataValue[], string>(written.filter(v => v.orgUnit === orgUnit && v.period === period));
    }

    function capturedLog() {
        const written: string[] = [];
        const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
            written.push(String(chunk));
            return true;
        });
        return { text: () => written.join(""), restore: () => stderr.mockRestore() };
    }

    it("deletes the values of the upload's own country and year (control)", async () => {
        const { save, repository } = recordingRepository();

        const summary = await risDeleter(own, repository).delete(upload(), new ArrayBuffer(0), undefined).toPromise();

        expect(summary.status).toBe("SUCCESS");
        expect(sentValues(save).length).toBe(own.length * risDataSet.dataElements.length);
    });

    it.each(cases)(
        "deletes only the upload's own rows from an RIS file that also holds rows of %s, and logs how many were left",
        async (_name, overrides) => {
            const { save, repository } = recordingRepository();
            const log = capturedLog();

            const summary = await risDeleter([...own, risRow(overrides)], repository)
                .delete(uploaded(), new ArrayBuffer(0), undefined)
                .toPromise()
                .finally(log.restore);

            expect(summary.status).toBe("SUCCESS");
            expect(summary.blockingErrors).toEqual([]);
            expect(sentValues(save).length).toBe(own.length * risDataSet.dataElements.length);
            sentValues(save).forEach(value => expect(value).toMatchObject({ orgUnit: "ou-kor", period: "2025" }));
            expect(log.text()).toContain(
                `${risDataSet.dataElements.length} of the ${3 * risDataSet.dataElements.length} values`
            );
        }
    );

    it.each(cases)(
        "removes nothing from DHIS2 and succeeds when every RIS row is of %s, without reading other uploads' files",
        async (_name, overrides) => {
            const { save, repository } = recordingRepository();
            const deleter = new DeleteRISDataset({
                risDataRepository: {
                    getFromArrayBuffer: () => Future.success([risRow(overrides)]),
                } as unknown as RISDataRepository,
                metadataRepository: twoCountries(risDataSet, pathogenAntibioticBatch),
                dataValuesRepository: repository,
                ...uploadsAndFiles([]),
                glassUploadsRepository: unreadable("glassUploadsRepository"),
                glassDocumentsRepository: unreadable("glassDocumentsRepository"),
            });

            const summary = await deleter.delete(uploaded(), new ArrayBuffer(0), 500).toPromise();

            expect(save).not.toHaveBeenCalled();
            expect(summary).toMatchObject({ status: "SUCCESS", blockingErrors: [], importCount: { deleted: 0 } });
        }
    );

    it("deletes the values of the upload's own country and year from a SAMPLE file (control)", async () => {
        const { save, repository } = recordingRepository({ stored: await heldAfterImportOf(ownSample) });

        const summary = await sampleDeleter(ownSample, repository)
            .delete(upload({ fileType: "SAMPLE" }), new ArrayBuffer(0), undefined)
            .toPromise();

        expect(summary.status).toBe("SUCCESS");
        expect(sentValues(save).length).toBe(ownSample.length * sampleDataSet.dataElements.length);
    });

    it.each(cases)(
        "deletes only the upload's own rows from a SAMPLE file that also holds rows of %s",
        async (_name, overrides) => {
            const { save, getStored, repository } = recordingRepository({ stored: await heldAfterImportOf(ownSample) });

            const summary = await sampleDeleter([...ownSample, sampleRow(overrides)], repository)
                .delete(uploaded({ fileType: "SAMPLE" }), new ArrayBuffer(0), undefined)
                .toPromise();

            expect(summary.status).toBe("SUCCESS");
            expect(sentValues(save).length).toBe(ownSample.length * sampleDataSet.dataElements.length);
            // Scope filter first, then the preflight: only the upload's own organisation unit and period are read.
            expect(getStored.mock.calls.map(([, orgUnit, period]) => `${orgUnit} ${period}`)).toEqual(["ou-kor 2025"]);
        }
    );

    it.each(cases)(
        "removes nothing from DHIS2 and succeeds when every SAMPLE row is of %s",
        async (_name, overrides) => {
            const { save, getStored, repository } = recordingRepository();

            const summary = await sampleDeleter([sampleRow(overrides)], repository)
                .delete(uploaded({ fileType: "SAMPLE" }), new ArrayBuffer(0), undefined)
                .toPromise();

            expect(save).not.toHaveBeenCalled();
            expect(getStored).not.toHaveBeenCalled();
            expect(summary).toMatchObject({ status: "SUCCESS", blockingErrors: [] });
        }
    );

    // Rule C needs the upload's year. A record with no period value reads as "" (GlassUploadsProgramRepository): with
    // no year nothing can be deleted, and a success would let the record and file go while every value stays (an orphan).
    const invalidPeriods = ["", "202", "20255", " 2025", "2025 ", "2025-01", "20a5", "２０２５"];

    it.each(invalidPeriods)("refuses a RIS deletion before any write when the upload's period is %j", async period => {
        const { save, repository } = recordingRepository();

        const summary = await risDeleter(own, repository)
            .delete(uploaded({ period }), new ArrayBuffer(0), undefined)
            .toPromise();

        expect(save).not.toHaveBeenCalled();
        expect(summary.status).toBe("ERROR");
        expect(summary.blockingErrors[0]?.error).toContain("its period is not a four-digit year");
    });

    it.each(invalidPeriods)(
        "refuses a SAMPLE deletion before any write when the upload's period is %j",
        async period => {
            const { save, getStored, repository } = recordingRepository();

            const summary = await sampleDeleter(ownSample, repository)
                .delete(uploaded({ fileType: "SAMPLE", period }), new ArrayBuffer(0), undefined)
                .toPromise();

            expect(save).not.toHaveBeenCalled();
            expect(getStored).not.toHaveBeenCalled();
            expect(summary.status).toBe("ERROR");
            expect(summary.blockingErrors[0]?.error).toContain("its period is not a four-digit year");
        }
    );

    it("refuses an upload without a period field at all", async () => {
        const { save, repository } = recordingRepository();

        const summary = await risDeleter(own, repository)
            .delete(uploaded({ period: undefined as unknown as string }), new ArrayBuffer(0), undefined)
            .toPromise();

        expect(save).not.toHaveBeenCalled();
        expect(summary.status).toBe("ERROR");
    });

    it("logs counts, not org units or country codes, for the rows left", async () => {
        const { repository } = recordingRepository();
        const log = capturedLog();

        await risDeleter([...own, risRow({ COUNTRY: "AAA" })], repository)
            .delete(uploaded(), new ArrayBuffer(0), undefined)
            .toPromise()
            .finally(log.restore);

        expect(log.text()).toMatch(/\d+ of the \d+ values/);
        ["ou-aaa", "ou-kor", "AAA", "KOR"].forEach(text => expect(log.text()).not.toContain(text));
    });
});
