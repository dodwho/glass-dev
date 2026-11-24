import { vi } from "vitest";
import { Future, FutureData } from "../../../entities/Future";
import { TrackerImportResult } from "../../../entities/data-entry/TrackerImportResult";
import { CustomDataColumns } from "../../../entities/data-entry/amr-individual-fungal-external/RISIndividualFungalData";
import { ImportSummary } from "../../../entities/data-entry/ImportSummary";
import { EncryptionRepository } from "../../../repositories/EncryptionRepository";
import { EventsRepository } from "../../../repositories/EventsRepository";
import { ExcelRepository } from "../../../repositories/ExcelRepository";
import { GlassATCRepository } from "../../../repositories/GlassATCRepository";
import { GlassDocumentsRepository } from "../../../repositories/GlassDocumentsRepository";
import { GlassModuleRepository } from "../../../repositories/GlassModuleRepository";
import { GlassUploadsRepository } from "../../../repositories/GlassUploadsRepository";
import { InstanceRepository } from "../../../repositories/InstanceRepository";
import { MetadataRepository } from "../../../repositories/MetadataRepository";
import { TrackerRepository } from "../../../repositories/TrackerRepository";
import { AMCProductDataRepository } from "../../../repositories/data-entry/AMCProductDataRepository";
import { AMCSubstanceDataRepository } from "../../../repositories/data-entry/AMCSubstanceDataRepository";
import { RISIndividualFungalDataRepository } from "../../../repositories/data-entry/RISIndividualFungalDataRepository";
import { ProgramRulesMetadataRepository } from "../../../repositories/program-rules/ProgramRulesMetadataRepository";
import { ImportBLTemplateEventProgram } from "../ImportBLTemplateEventProgram";
import { ImportEGASPFile } from "../egasp/ImportEGASPFile";
import { ImportAMCSubstanceLevelData } from "../amc/ImportAMCSubstanceLevelData";
import { ImportAMCProductLevelData } from "../amc/ImportAMCProductLevelData";
import { ImportRISIndividualFungalFile } from "../amr-individual-fungal/ImportRISIndividualFungalFile";
import { noUploadIdMessage } from "../utils/requireUploadId";

/*
 * B-05. Every browser tab shares one localStorage, so an upload id kept there is the id of whichever tab stored a file
 * last. Each import that records what it wrote (EGASP, AMC product, AMC substance, Individual, Fungal) must save that
 * list on the upload it is given, never on one read from shared storage; and without an upload id it must refuse
 * before writing anything, because the data it wrote could then not be found or deleted.
 *
 * The AMR aggregate RIS and SAMPLE imports write data values only and never take an upload id: their upload id is used
 * by the page (status, error list), so their tests are in the page's tests.
 */

// The template reader has its own code; here it hands back an empty data package so the use cases get past it.
vi.mock("../../../utils/ExcelReader", () => ({
    ExcelReader: class {
        readTemplate() {
            return Promise.resolve({ type: "programs", dataEntries: [] });
        }
    },
}));

const THIS_TAB_UPLOAD = "uploadThisTab";
const OTHER_TAB_UPLOAD = "uploadOtherTab";

const importResult = (type: "EVENT" | "TRACKED_ENTITY", uids: string[]) =>
    ({
        status: "OK",
        message: "",
        stats: { created: uids.length, updated: 0, deleted: 0, ignored: 0, total: uids.length },
        validationReport: { errorReports: [], warningReports: [] },
        bundleReport: {
            typeReportMap: {
                EVENT: { objectReports: type === "EVENT" ? uids.map(uid => ({ uid })) : [] },
                TRACKED_ENTITY: { objectReports: type === "TRACKED_ENTITY" ? uids.map(uid => ({ uid })) : [] },
            },
        },
    } as unknown as TrackerImportResult);

/** Records which upload got an id list, and every write to DHIS2. */
function writes() {
    const saved: string[] = [];
    const linked: { uploadId: string; fileId: string }[] = [];
    const imported: unknown[] = [];
    return {
        saved,
        linked,
        imported,
        documents: {
            save: (file: File) => {
                saved.push(file.name);
                return Future.success("idListFile");
            },
        } as unknown as GlassDocumentsRepository,
        uploads: {
            getById: (id: string) => Future.success({ id }),
            setEventListFileId: (uploadId: string, fileId: string) => {
                linked.push({ uploadId, fileId });
                return Future.success(undefined);
            },
        } as unknown as GlassUploadsRepository,
    };
}

const metadata = { getD2Ids: () => Future.success([]) } as unknown as MetadataRepository;

/** EGASP and AMC substance share the event-program import; its reading and checking have their own tests. */
function stubEventProgramSteps() {
    vi.spyOn(ImportBLTemplateEventProgram.prototype as any, "buildEventsPayload").mockReturnValue(
        Future.success([{ event: "2" }]) as never
    );
    vi.spyOn(ImportBLTemplateEventProgram.prototype as any, "validateEvents").mockReturnValue(
        Future.success({ blockingErrors: [], nonBlockingErrors: [], events: [{ event: "2" }] }) as never
    );
}

function eventProgramRepositories(w: ReturnType<typeof writes>) {
    return {
        excel: { loadTemplate: () => Future.success("template") } as unknown as ExcelRepository,
        instance: { getProgram: () => Future.success({ dataElements: [] }) } as unknown as InstanceRepository,
        events: {
            import: (request: unknown) => {
                w.imported.push(request);
                return Future.success(importResult("EVENT", ["event1", "event2"]));
            },
        } as unknown as EventsRepository,
    };
}

type Run = (uploadId: string) => FutureData<ImportSummary>;

const importPaths: { name: string; setup: (w: ReturnType<typeof writes>) => Run }[] = [
    {
        name: "EGASP",
        setup: w => {
            stubEventProgramSteps();
            const { excel, instance, events } = eventProgramRepositories(w);
            const useCase = new ImportEGASPFile(
                events,
                excel,
                w.documents,
                w.uploads,
                {} as ProgramRulesMetadataRepository,
                metadata,
                instance,
                {} as GlassATCRepository,
                { getEncryptionData: () => Future.success(undefined) } as unknown as EncryptionRepository
            );
            return uploadId =>
                useCase.importEGASPFile(
                    new File([], "egasp.xlsx"),
                    "CREATE_AND_UPDATE",
                    undefined,
                    "EGASP",
                    "countryOu01",
                    "Country",
                    "2024",
                    uploadId
                );
        },
    },
    {
        name: "AMC substance",
        setup: w => {
            stubEventProgramSteps();
            const { excel, instance, events } = eventProgramRepositories(w);
            const useCase = new ImportAMCSubstanceLevelData(
                excel,
                instance,
                w.documents,
                w.uploads,
                events,
                metadata,
                {} as ProgramRulesMetadataRepository,
                {} as GlassATCRepository
            );
            return uploadId =>
                useCase.import(
                    new File([], "substance.xlsx"),
                    "CREATE_AND_UPDATE",
                    undefined,
                    "AMC",
                    "countryOu01",
                    "Country",
                    "2024",
                    uploadId
                );
        },
    },
    {
        name: "AMC product",
        setup: w => {
            vi.spyOn(
                ImportAMCProductLevelData.prototype as any,
                "getTrackedEntitiesFromAMCProductData"
            ).mockReturnValue(Future.success({ teis: [{ id: "product1" }], lines: [2] }) as never);
            vi.spyOn(ImportAMCProductLevelData.prototype as any, "validateTEIsAndEvents").mockReturnValue(
                Future.success({ blockingErrors: [], nonBlockingErrors: [], teis: [{ id: "product1" }] }) as never
            );
            const useCase = new ImportAMCProductLevelData(
                { loadTemplate: () => Future.success("template") } as unknown as ExcelRepository,
                { getProgram: () => Future.success({ dataElements: [] }) } as unknown as InstanceRepository,
                {
                    import: (request: unknown) => {
                        w.imported.push(request);
                        return Future.success(importResult("TRACKED_ENTITY", ["product1"]));
                    },
                } as unknown as TrackerRepository,
                w.documents,
                w.uploads,
                metadata,
                {} as ProgramRulesMetadataRepository,
                {} as GlassATCRepository,
                { checkTeiIdIntegrity: () => Future.success([]) } as unknown as AMCProductDataRepository,
                {} as AMCSubstanceDataRepository
            );
            return uploadId =>
                useCase.importAMCProductFile(
                    new File([], "product.xlsx"),
                    "CREATE_AND_UPDATE",
                    undefined,
                    "countryOu01",
                    "Country",
                    "AMC",
                    "2024",
                    uploadId,
                    []
                );
        },
    },
    ...(["AMR - Individual", "AMR - Fungal"] as const).map(moduleName => ({
        name: moduleName,
        setup: (w: ReturnType<typeof writes>): Run => {
            const row: CustomDataColumns = [
                { key: "COUNTRY", type: "string", value: "CPV" },
                { key: "YEAR", type: "number", value: 2024 },
                { key: "PATIENT_ID", type: "string", value: "patient-1" },
                { key: "PATIENTCOUNTER", type: "number", value: 1 },
            ];
            const useCase = new ImportRISIndividualFungalFile(
                {
                    get: () => Future.success({ rows: [row], lines: [2] }),
                } as unknown as RISIndividualFungalDataRepository,
                {
                    getProgramMetadata: () =>
                        Future.success({
                            programAttributes: [
                                { id: "qKWPfeSgTnc", name: "Patient id", code: "PATIENT_ID", valueType: "TEXT" },
                                { id: "uSGcLbT5gJJ", name: "Counter", code: "PATIENTCOUNTER", valueType: "NUMBER" },
                            ],
                            programStageDataElements: [],
                        }),
                    import: (request: unknown) => {
                        w.imported.push(request);
                        return Future.success(importResult("TRACKED_ENTITY", ["patient1"]));
                    },
                } as unknown as TrackerRepository,
                w.documents,
                w.uploads,
                metadata,
                { getByName: () => Future.success({ name: moduleName }) } as unknown as GlassModuleRepository
            );
            return uploadId =>
                useCase.importRISIndividualFungalFile(
                    new File([], "file.csv"),
                    "CREATE_AND_UPDATE",
                    "countryOu01",
                    "CPV",
                    "2024",
                    undefined,
                    undefined,
                    moduleName,
                    [],
                    [],
                    uploadId
                );
        },
    })),
];

describe.each(importPaths)("$name browser import: upload id passed as a parameter (B-05)", ({ setup }) => {
    let getItem: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        vi.spyOn(console, "log").mockImplementation(() => {});
        vi.spyOn(console, "debug").mockImplementation(() => {});
        vi.spyOn(console, "error").mockImplementation(() => {});
        // Another tab stored a file last: its id is what shared storage holds.
        localStorage.setItem("primaryUploadId", OTHER_TAB_UPLOAD);
        localStorage.setItem("secondaryUploadId", OTHER_TAB_UPLOAD);
        getItem = vi.spyOn(Storage.prototype, "getItem");
    });

    afterEach(() => {
        localStorage.clear();
        vi.restoreAllMocks();
    });

    it("saves the list of what it wrote on its own upload, not on the upload another tab stored", async () => {
        const w = writes();

        const { data, error } = await setup(w)(THIS_TAB_UPLOAD).runAsync();

        expect(error).toBeUndefined();
        expect(data?.status).not.toBe("ERROR");
        expect(w.linked).toEqual([{ uploadId: THIS_TAB_UPLOAD, fileId: "idListFile" }]);
        expect(w.saved).toEqual([`${THIS_TAB_UPLOAD}_eventIdsFile`]);
        expect(getItem).not.toHaveBeenCalled();
    });

    it("two tabs importing at once each save on their own upload", async () => {
        const w = writes();
        const run = setup(w);

        await Promise.all([run("uploadTabA").runAsync(), run("uploadTabB").runAsync()]);

        expect(w.linked.map(link => link.uploadId).sort()).toEqual(["uploadTabA", "uploadTabB"]);
        expect(getItem).not.toHaveBeenCalled();
    });

    it("without an upload id it refuses before writing anything, and does not fall back to shared storage", async () => {
        const w = writes();

        const { data, error } = await setup(w)("").runAsync();

        expect(data).toBeUndefined();
        expect(error).toBe(noUploadIdMessage());
        expect(error).toMatch(/delete it from the list of uploads/);
        expect(w.imported).toEqual([]);
        expect(w.saved).toEqual([]);
        expect(w.linked).toEqual([]);
        expect(getItem).not.toHaveBeenCalled();
    });
});
