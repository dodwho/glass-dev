import { TrackerImportResult } from "../../../../entities/data-entry/TrackerImportResult";
import { CustomDataColumns } from "../../../../entities/data-entry/amr-individual-fungal-external/RISIndividualFungalData";
import { Future, FutureData } from "../../../../entities/Future";
import { GlassDocumentsRepository } from "../../../../repositories/GlassDocumentsRepository";
import { GlassModuleRepository } from "../../../../repositories/GlassModuleRepository";
import { GlassUploadsRepository } from "../../../../repositories/GlassUploadsRepository";
import { MetadataRepository } from "../../../../repositories/MetadataRepository";
import { TrackerRepository } from "../../../../repositories/TrackerRepository";
import { RISIndividualFungalDataRepository } from "../../../../repositories/data-entry/RISIndividualFungalDataRepository";
import { noDataRowsError } from "../../utils/requireDataRows";
import { ImportRISIndividualFungalFile } from "../ImportRISIndividualFungalFile";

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

/** DHIS2 stand-in that rejects the first import with an error on the first tracked entity's enrolment. */
function setup(rows: CustomDataColumns[], lines: number[], rejectImport = false) {
    const imported: number[] = [];
    const calls: string[] = [];
    const trackerRepository = {
        getProgramMetadata: () => Future.success(programMetadata),
        import: (request: { trackedEntities?: { enrollments: { enrollment: string }[] }[] }) => {
            imported.push(request.trackedEntities?.length ?? 0);
            calls.push("import data");
            const result = {
                status: rejectImport ? "ERROR" : "OK",
                validationReport: {
                    errorReports: rejectImport
                        ? [
                              {
                                  message: "Value `X` is not valid",
                                  errorCode: "E1125",
                                  trackerType: "ENROLLMENT",
                                  uid: request.trackedEntities?.[1]?.enrollments[0]?.enrollment,
                              },
                          ]
                        : [],
                    warningReports: [],
                },
                stats: { created: 0, updated: 0, deleted: 0, ignored: rejectImport ? rows.length : 0, total: 0 },
                bundleReport: { typeReportMap: { TRACKED_ENTITY: { objectReports: [] } } },
            } as unknown as TrackerImportResult;
            return Future.success(result) as FutureData<TrackerImportResult>;
        },
    } as unknown as TrackerRepository;

    const useCase = new ImportRISIndividualFungalFile(
        { get: () => Future.success({ rows, lines }) } as unknown as RISIndividualFungalDataRepository,
        trackerRepository,
        {
            save: () => {
                calls.push("save id list");
                return Future.success("idListDoc");
            },
        } as unknown as GlassDocumentsRepository,
        {
            getById: () => Future.success({ id: "up1" }),
            setEventListFileId: () => {
                calls.push("link id list to upload");
                return Future.success(undefined);
            },
        } as unknown as GlassUploadsRepository,
        { getD2Ids: () => Future.success([]) } as unknown as MetadataRepository,
        { getByName: () => Future.success({ name: "AMR - Individual" }) } as unknown as GlassModuleRepository
    );

    const run = () =>
        useCase
            .importRISIndividualFungalFile(
                new File([], "file.csv"),
                "CREATE_AND_UPDATE",
                "countryOu01",
                "CPV",
                "2024",
                undefined,
                undefined,
                "AMR - Individual",
                [],
                [],
                "upload0001"
            )
            .runAsync();

    return { run, imported, calls };
}

describe("ImportRISIndividualFungalFile (browser import)", () => {
    beforeEach(() => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        vi.spyOn(console, "debug").mockImplementation(() => {});
    });
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("reports the real file lines of blocked rows when the file has blank lines, and sends nothing", async () => {
        // Blank lines after the first and second rows: the rows sit on lines 2, 4 and 6.
        const { run, imported } = setup([row(1, "SECCARE"), row(2), row(3, "SECCARE")], [2, 4, 6]);

        const { data } = await run();

        expect(data?.blockingErrors).toEqual([expect.objectContaining({ count: 2, lines: [2, 6] })]);
        expect(imported).toEqual([]);
    });

    it("blocks a result that repeats an earlier row and sends nothing (WP2-31)", async () => {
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
        const { run, imported } = setup([result(1, "a"), result(2, "b"), result(3, "a")], [2, 3, 5]);

        const { data } = await run();

        expect(data?.blockingErrors).toEqual([expect.objectContaining({ count: 1, lines: [5] })]);
        expect(imported).toEqual([]);
    });

    it("blocks a file with no data rows and sends nothing (WP2-16)", async () => {
        const { run, imported } = setup([], []);

        const { data } = await run();

        expect(data?.blockingErrors).toEqual([noDataRowsError()]);
        expect(imported).toEqual([]);
    });

    it("reports the real file line of a row DHIS2 rejects", async () => {
        // The second row sits on line 4 because of a blank line above it.
        const { run, imported, calls } = setup([row(1), row(2), row(3)], [2, 4, 5], true);

        const { data } = await run();

        expect(imported).toEqual([3]);
        expect(calls).toEqual(["save id list", "link id list to upload", "import data"]);
        expect(data?.blockingErrors).toEqual([{ error: "Value `X` is not valid", count: 1, lines: [4] }]);
    });
});
