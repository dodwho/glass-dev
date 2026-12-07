import { vi } from "vitest";
import { Future, FutureData } from "../../../../entities/Future";
import { ImportSummary } from "../../../../entities/data-entry/ImportSummary";
import { TrackerImportResult } from "../../../../entities/data-entry/TrackerImportResult";
import { ExcelRepository } from "../../../../repositories/ExcelRepository";
import { GlassATCRepository } from "../../../../repositories/GlassATCRepository";
import { GlassDocumentsRepository } from "../../../../repositories/GlassDocumentsRepository";
import { GlassUploadsRepository } from "../../../../repositories/GlassUploadsRepository";
import { InstanceRepository } from "../../../../repositories/InstanceRepository";
import { MetadataRepository } from "../../../../repositories/MetadataRepository";
import { TrackerRepository } from "../../../../repositories/TrackerRepository";
import { AMCProductDataRepository } from "../../../../repositories/data-entry/AMCProductDataRepository";
import { AMCSubstanceDataRepository } from "../../../../repositories/data-entry/AMCSubstanceDataRepository";
import { ProgramRulesMetadataRepository } from "../../../../repositories/program-rules/ProgramRulesMetadataRepository";
import { DeleteAMCProductLevelData } from "../DeleteAMCProductLevelData";
import { ImportAMCProductLevelData } from "../ImportAMCProductLevelData";
import { readTemplate } from "../../ImportBLTemplateEventProgram";
import { DataPackage } from "../../../../entities/data-entry/DataPackage";
import {
    TrackedEntityInstance,
    TrackerEnrollment,
    TrackerTrackedEntity,
} from "../../../../entities/TrackedEntityInstance";
import { AMR_GLASS_AMC_TEA_PRODUCT_ID } from "../../../../entities/data-entry/amc/amcProgramIds";
import { ProgramRuleValidationForBLEventProgram } from "../../../program-rules-processing/ProgramRuleValidationForBLEventProgram";

// Reading the Excel template and the scope-checked deletion have their own code and tests; here they are replaced, to
// test what this use case does around them.
vi.mock("../DeleteAMCProductLevelData", () => ({ DeleteAMCProductLevelData: vi.fn() }));
vi.mock("../../ImportBLTemplateEventProgram", async importOriginal => ({
    ...(await importOriginal<typeof import("../../ImportBLTemplateEventProgram")>()),
    readTemplate: vi.fn(),
}));

const summary = (
    status: ImportSummary["status"],
    deleted: number,
    extra: Partial<ImportSummary> = {}
): ImportSummary => ({
    status,
    importCount: { imported: 0, updated: 0, ignored: 0, deleted, total: deleted },
    nonBlockingErrors: [],
    blockingErrors: [],
    ...extra,
});

const substanceDeleteResult = (status: TrackerImportResult["status"], deleted: number) =>
    ({
        status,
        message: "",
        stats: { created: 0, updated: 0, deleted, ignored: 0, total: deleted },
        validationReport: { errorReports: [], warningReports: [] },
        bundleReport: { typeReportMap: { EVENT: { objectReports: [] }, TRACKED_ENTITY: { objectReports: [] } } },
    } as TrackerImportResult);

function setup(
    options: {
        integrityErrors?: { error: string; count: number }[];
        productDelete?: ImportSummary;
        dataPackage?: DataPackage;
        existingProductIds?: string[];
        importResult?: FutureData<TrackerImportResult>;
        saveIdListError?: string;
        storedRecord?: object;
    } = {}
) {
    const {
        integrityErrors = [],
        productDelete = summary("SUCCESS", 3),
        dataPackage = { type: "trackerPrograms" } as never,
        existingProductIds = [],
    } = options;

    const checkedDelete = vi.fn((_upload: unknown, _chunkSize: unknown) => Future.success(productDelete));
    vi.mocked(DeleteAMCProductLevelData).mockImplementation(function () {
        return { delete: checkedDelete } as unknown as DeleteAMCProductLevelData;
    });
    vi.mocked(readTemplate).mockReset();
    vi.mocked(readTemplate).mockReturnValue(Future.success(dataPackage));

    const loadTemplate = vi.fn((_buffer: ArrayBuffer, _programId: string) => Future.success("template"));
    const deleteCalculated = vi.fn((_ids: string[]) => Future.success(substanceDeleteResult("OK", 2)));
    const calls: string[] = [];
    const saveIdList = vi.fn((_file: File, _moduleName: string) => {
        calls.push("save id list");
        return Future.success("idListDoc");
    });
    const trackerImport = vi.fn((..._args: unknown[]) => {
        calls.push("import data");
        return options.importResult ?? Future.success({} as TrackerImportResult);
    });

    const useCase = new ImportAMCProductLevelData(
        {
            loadTemplateFromArrayBuffer: loadTemplate,
            loadTemplate: () => Future.success("template"),
        } as unknown as ExcelRepository,
        { getProgram: () => Future.success({}) } as unknown as InstanceRepository,
        {
            import: trackerImport,
            getProgramMetadata: () =>
                Future.success({
                    programAttributes: [{ id: AMR_GLASS_AMC_TEA_PRODUCT_ID, valueType: "TEXT", optionSetValue: false }],
                    programStageDataElements: [{ id: "quantity" }],
                }),
        } as unknown as TrackerRepository,
        {
            download: () => Future.success(new Blob([JSON.stringify(["calc-1", "calc-2"])])),
            save: (file: File, moduleName: string) =>
                options.saveIdListError ? Future.error(options.saveIdListError) : saveIdList(file, moduleName),
        } as unknown as GlassDocumentsRepository,
        {
            getById: (id: string) => Future.success(options.storedRecord ?? { id }),
            setEventListFileId: () => {
                calls.push("link id list to upload");
                return Future.success(undefined);
            },
        } as unknown as GlassUploadsRepository,
        { getD2Ids: () => Future.success([]) } as unknown as MetadataRepository,
        {} as ProgramRulesMetadataRepository,
        {
            getCurrentAtcVersion: () => Future.success({ atcs: [], combinations: [], changes: [] }),
        } as unknown as GlassATCRepository,
        {
            checkTeiIdIntegrityFromArrayBuffer: () => Future.success(integrityErrors),
            getTrackedEntityProductIdsByOUAndPeriod: () => Future.success(existingProductIds),
            checkTeiIdIntegrity: () => Future.success(integrityErrors),
        } as unknown as AMCProductDataRepository,
        { deleteCalculatedSubstanceConsumptionDataById: deleteCalculated } as unknown as AMCSubstanceDataRepository
    );
    const run = (action: "CREATE_AND_UPDATE" | "DELETE" | "CREATE", calculatedEventListFileId?: string) =>
        useCase
            .importAMCProductFileAsBuffer(
                new ArrayBuffer(8),
                action,
                "event-list-file",
                "orgUnit1",
                "Korea",
                "AMC",
                "2023",
                "upload0001",
                [],
                calculatedEventListFileId
            )
            .runAsync();
    const runInBrowser = (action: "CREATE_AND_UPDATE" | "DELETE" = "CREATE_AND_UPDATE", uploadId = "upload0001") =>
        useCase
            .importAMCProductFile(
                new File([], "products.xlsx"),
                action,
                "event-list-file",
                "orgUnit1",
                "Korea",
                "AMC",
                "2023",
                uploadId || undefined,
                []
            )
            .runAsync();
    return { run, runInBrowser, loadTemplate, deleteCalculated, checkedDelete, trackerImport, saveIdList, calls };
}

/** The upload record as stored: its own list pointers, which may differ from what the caller passes. */
const RECORD_TO_DELETE = {
    id: "upload0001",
    orgUnit: "orgUnit1",
    eventListFileId: "products-of-the-record",
    calculatedEventListFileId: "calculated-of-the-record",
};

function productDataPackage(): DataPackage {
    const product: TrackedEntityInstance = {
        program: { id: "program" },
        id: "P1",
        line: 6,
        orgUnit: { id: "orgUnit1" },
        disabled: false,
        attributeValues: [{ attribute: { id: AMR_GLASS_AMC_TEA_PRODUCT_ID, valueType: "TEXT" }, value: "P1" }],
        enrollment: { enrollmentDate: "2023-01-01", incidentDate: "2023-01-01" },
        relationships: [],
        geometry: { type: "none" },
    };
    const consumption = {
        dataForm: "program",
        orgUnit: "orgUnit1",
        period: "2023",
        trackedEntityInstance: "P1",
        dataValues: [{ dataElement: "quantity", value: "10" }],
    };
    return { type: "trackerPrograms", trackedEntityInstances: [product], dataEntries: [consumption, consumption] };
}

describe("ImportAMCProductLevelData.importAMCProductFileAsBuffer", () => {
    it("returns the problems with the product ids in the file as blocking errors, reading and sending nothing", async () => {
        const integrityErrors = [{ error: "Product id is blank", count: 2 }];
        const { run, loadTemplate, trackerImport } = setup({ integrityErrors });

        const { data } = await run("CREATE_AND_UPDATE");

        expect(data).toEqual(summary("ERROR", 0, { blockingErrors: integrityErrors }));
        expect(loadTemplate).not.toHaveBeenCalled();
        expect(trackerImport).not.toHaveBeenCalled();
    });

    it("reports the file line of each product, also after a skipped row, to the checks and to the program rules", async () => {
        const product = (id: string, line: number, orgUnit: string): TrackedEntityInstance => ({
            program: { id: "program" },
            id,
            line,
            orgUnit: { id: orgUnit },
            disabled: false,
            attributeValues: [{ attribute: { id: AMR_GLASS_AMC_TEA_PRODUCT_ID, valueType: "TEXT" }, value: id }],
            enrollment: { enrollmentDate: "2023-01-01", incidentDate: "2023-01-01" },
            relationships: [],
            geometry: { type: "none" },
        });
        const consumption = (tei: string) => ({
            dataForm: "program",
            orgUnit: "orgUnit1",
            period: "2023",
            trackedEntityInstance: tei,
            dataValues: [{ dataElement: "quantity", value: "10" }],
        });
        // Line 8 of the product sheet is empty, so the reader skipped it.
        const dataPackage: DataPackage = {
            type: "trackerPrograms",
            trackedEntityInstances: [product("P1", 6, "orgUnit1"), product("P2", 9, "ITA")],
            dataEntries: [consumption("P1"), consumption("P2")],
        };
        const rules = vi
            .spyOn(ProgramRuleValidationForBLEventProgram.prototype, "getValidatedTeisAndEvents")
            .mockImplementation((_programId, _events, teis) =>
                Future.success({ teis, blockingErrors: [], nonBlockingErrors: [] })
            );
        const { run, trackerImport } = setup({ dataPackage });

        const { data } = await run("CREATE_AND_UPDATE");

        expect(data?.blockingErrors).toEqual([
            {
                error: "Selected Country is incorrect: Selected country : Korea, country in file: ITA",
                count: 1,
                lines: [9],
            },
        ]);
        expect(trackerImport).not.toHaveBeenCalled();
        // A rule error reports parseInt(event.event) (see ProgramRuleValidationForBLEventProgram.spec): each event
        // carries its product's line. The products keep an empty id, so the rules' ASSIGN actions stay off as before.
        const teisForRules = rules.mock.calls[0]?.[2] ?? [];
        expect(
            teisForRules.map(tei => [tei.trackedEntity, tei.enrollments?.flatMap(e => e.events.map(ev => ev.event))])
        ).toEqual([
            ["", ["6"]],
            ["", ["9"]],
        ]);
        rules.mockRestore();
    });

    // One duplicate refuses the whole file: the valid products next to it are not imported either (no partial batch).
    // The duplicate check reads the stored ids, then the import is a separate call; DHIS2 gives no lock across the
    // two, so this proves the refusal, not that two simultaneous uploads cannot both pass.
    it("refuses the whole file, importing none of its valid products, when one product id is already stored", async () => {
        const product = (id: string, line: number): TrackedEntityInstance => ({
            program: { id: "program" },
            id,
            line,
            orgUnit: { id: "orgUnit1" },
            disabled: false,
            attributeValues: [{ attribute: { id: AMR_GLASS_AMC_TEA_PRODUCT_ID, valueType: "TEXT" }, value: id }],
            enrollment: { enrollmentDate: "2023-01-01", incidentDate: "2023-01-01" },
            relationships: [],
            geometry: { type: "none" },
        });
        const consumption = (tei: string) => ({
            dataForm: "program",
            orgUnit: "orgUnit1",
            period: "2023",
            trackedEntityInstance: tei,
            dataValues: [{ dataElement: "quantity", value: "10" }],
        });
        const dataPackage: DataPackage = {
            type: "trackerPrograms",
            trackedEntityInstances: [product("P-NEW", 6), product("P-OLD", 7)],
            dataEntries: [consumption("P-NEW"), consumption("P-OLD")],
        };
        const rules = vi
            .spyOn(ProgramRuleValidationForBLEventProgram.prototype, "getValidatedTeisAndEvents")
            .mockImplementation((_programId, _events, teis) =>
                Future.success({ teis, blockingErrors: [], nonBlockingErrors: [] })
            );
        const { run, trackerImport } = setup({ dataPackage, existingProductIds: ["P-OLD"] });

        const { data } = await run("CREATE_AND_UPDATE");

        expect(data?.status).toBe("ERROR");
        expect(data?.importCount).toMatchObject({ imported: 0, total: 0 });
        expect(data?.blockingErrors).toMatchObject([{ lines: [7], count: 1 }]);
        expect(trackerImport).not.toHaveBeenCalled();
        rules.mockRestore();
    });

    it("sends the products to DHIS2 without the temporary ids the checks used", async () => {
        const product: TrackedEntityInstance = {
            program: { id: "program" },
            id: "P1",
            line: 6,
            orgUnit: { id: "orgUnit1" },
            disabled: false,
            attributeValues: [{ attribute: { id: AMR_GLASS_AMC_TEA_PRODUCT_ID, valueType: "TEXT" }, value: "P1" }],
            enrollment: { enrollmentDate: "2023-01-01", incidentDate: "2023-01-01" },
            relationships: [],
            geometry: { type: "none" },
        };
        const consumption = {
            dataForm: "program",
            orgUnit: "orgUnit1",
            period: "2023",
            trackedEntityInstance: "P1",
            dataValues: [{ dataElement: "quantity", value: "10" }],
        };
        const dataPackage: DataPackage = {
            type: "trackerPrograms",
            trackedEntityInstances: [product],
            dataEntries: [consumption, consumption],
        };
        const rules = vi
            .spyOn(ProgramRuleValidationForBLEventProgram.prototype, "getValidatedTeisAndEvents")
            .mockImplementation((_programId, _events, teis) =>
                Future.success({ teis, blockingErrors: [], nonBlockingErrors: [] })
            );
        const { run, trackerImport } = setup({ dataPackage });

        await run("CREATE_AND_UPDATE");

        const sent = (trackerImport.mock.calls[0] as unknown[] | undefined)?.[0] as {
            trackedEntities: TrackerTrackedEntity[];
        };
        expect(
            sent.trackedEntities.map(tei => [
                tei.trackedEntity,
                tei.enrollments?.map(e => [e.enrollment, e.events.map(ev => [ev.event, ev.trackedEntity])]),
            ])
        ).toEqual([
            [
                "",
                [
                    [
                        "",
                        [
                            ["", ""],
                            ["", ""],
                        ],
                    ],
                ],
            ],
        ]);
        rules.mockRestore();
    });

    describe("browser import: the id list is saved before the products (B-15)", () => {
        const passRules = () =>
            vi
                .spyOn(ProgramRuleValidationForBLEventProgram.prototype, "getValidatedTeisAndEvents")
                .mockImplementation((_programId, _events, teis) =>
                    Future.success({ teis, blockingErrors: [], nonBlockingErrors: [] })
                );
        afterEach(() => vi.restoreAllMocks());

        it("gives every product, enrolment and event an id, saves the list of product ids, links it, and only then sends the products", async () => {
            passRules();
            const { runInBrowser, trackerImport, saveIdList, calls } = setup({ dataPackage: productDataPackage() });

            const { error } = await runInBrowser();

            expect(error).toBeUndefined();
            expect(calls).toEqual(["save id list", "link id list to upload", "import data"]);
            const sent = (trackerImport.mock.calls[0] as unknown[])[0] as { trackedEntities: TrackerTrackedEntity[] };
            const tei = sent.trackedEntities[0] as TrackerTrackedEntity;
            const enrollment = tei.enrollments?.[0] as TrackerEnrollment;
            const ids = [tei.trackedEntity, enrollment.enrollment, ...enrollment.events.map(ev => ev.event)];
            expect(ids.every(id => /^[A-Za-z][A-Za-z0-9]{10}$/.test(id))).toBe(true);
            expect(new Set(ids).size).toBe(ids.length);
            expect(enrollment.events.every(ev => ev.enrollment === enrollment.enrollment)).toBe(true);
            expect(enrollment.events.every(ev => ev.trackedEntity === tei.trackedEntity)).toBe(true);
            const [file, moduleName] = saveIdList.mock.calls[0] as [File, string];
            expect(moduleName).toBe("AMC");
            expect(JSON.parse(await file.text())).toEqual([tei.trackedEntity]);
        });

        it("sends no products when the id list cannot be saved", async () => {
            passRules();
            const { runInBrowser, trackerImport, calls } = setup({
                dataPackage: productDataPackage(),
                saveIdListError: "DHIS2 is down",
            });

            const { data, error } = await runInBrowser();

            expect(data).toBeUndefined();
            expect(error).toContain("could not be saved");
            expect(trackerImport).not.toHaveBeenCalled();
            expect(calls).toEqual([]);
        });

        it("does not report success when DHIS2 rejects the products after the list was saved", async () => {
            passRules();
            const { runInBrowser, calls } = setup({
                dataPackage: productDataPackage(),
                importResult: Future.error("network error"),
            });

            const { data, error } = await runInBrowser();

            expect(data).toBeUndefined();
            expect(error).toContain("network error");
            expect(calls).toEqual(["save id list", "link id list to upload", "import data"]);
        });
    });

    describe("when deleting", () => {
        it.each([
            ["a file (operator scripts)", "buffer"],
            ["the browser", "browser"],
        ])(
            "deletes from %s through the scope-checked deletion, with the upload record it reads",
            async (_name, entry) => {
                const { run, runInBrowser, checkedDelete, deleteCalculated, loadTemplate, trackerImport } = setup({
                    storedRecord: RECORD_TO_DELETE,
                });

                const { data } =
                    entry === "buffer" ? await run("DELETE", "calculated-list-file") : await runInBrowser("DELETE");

                expect(checkedDelete).toHaveBeenCalledWith(RECORD_TO_DELETE, undefined);
                expect(data?.status).toBe("SUCCESS");
                expect(deleteCalculated).not.toHaveBeenCalled();
                expect(loadTemplate).not.toHaveBeenCalled();
                expect(trackerImport).not.toHaveBeenCalled();
            }
        );

        // The ids of the file are only a check for imports: a deletion works from the upload's saved lists.
        it("does not check the ids of the file", async () => {
            const { run } = setup({ integrityErrors: [{ error: "Product id is blank", count: 2 }] });

            const { data } = await run("DELETE");

            expect(data?.status).toBe("SUCCESS");
        });

        it("passes on the checked deletion's refusal", async () => {
            const refused = summary("ERROR", 0, { blockingErrors: [{ error: "Nothing was deleted: …", count: 1 }] });
            const { run } = setup({ productDelete: refused });

            const { data } = await run("DELETE");

            expect(data).toEqual(refused);
        });

        it("refuses a DELETE from the browser without an upload id", async () => {
            const { runInBrowser, checkedDelete } = setup();

            const { error } = await runInBrowser("DELETE", "");

            expect(error).toBeDefined();
            expect(checkedDelete).not.toHaveBeenCalled();
        });

        it("deletes nothing for an action that is neither an import nor a delete", async () => {
            const { run, checkedDelete, trackerImport } = setup();

            const { error } = await run("CREATE");

            expect(error).toBeDefined();
            expect(checkedDelete).not.toHaveBeenCalled();
            expect(trackerImport).not.toHaveBeenCalled();
        });
    });
});
