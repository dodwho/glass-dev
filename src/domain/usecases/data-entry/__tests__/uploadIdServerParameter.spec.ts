import { vi } from "vitest";
import { Future } from "../../../entities/Future";
import { ExcelRepository } from "../../../repositories/ExcelRepository";
import { GlassATCRepository } from "../../../repositories/GlassATCRepository";
import { GlassDocumentsRepository } from "../../../repositories/GlassDocumentsRepository";
import { GlassUploadsRepository } from "../../../repositories/GlassUploadsRepository";
import { InstanceRepository } from "../../../repositories/InstanceRepository";
import { MetadataRepository } from "../../../repositories/MetadataRepository";
import { TrackerRepository } from "../../../repositories/TrackerRepository";
import { EventsRepository } from "../../../repositories/EventsRepository";
import { AMCProductDataRepository } from "../../../repositories/data-entry/AMCProductDataRepository";
import { AMCSubstanceDataRepository } from "../../../repositories/data-entry/AMCSubstanceDataRepository";
import { ProgramRulesMetadataRepository } from "../../../repositories/program-rules/ProgramRulesMetadataRepository";
import { ImportBLTemplateEventProgram } from "../ImportBLTemplateEventProgram";
import { ImportAMCSubstanceLevelData } from "../amc/ImportAMCSubstanceLevelData";
import { ImportAMCProductLevelData } from "../amc/ImportAMCProductLevelData";
import { noUploadIdMessage } from "../utils/requireUploadId";

/*
 * B-05 follow-up. The server (cron and script) import variants take the upload id as a parameter too. An empty id used
 * to skip saving the id list silently, so the data could not be found or deleted later. They now fail closed: a logged
 * error, and nothing read or written.
 */

const reads = { template: vi.fn(), integrity: vi.fn(), program: vi.fn(), written: vi.fn() };

const excel = {
    loadTemplateFromArrayBuffer: (...args: unknown[]) => {
        reads.template(...args);
        return Future.success("template");
    },
} as unknown as ExcelRepository;
const instance = {
    getProgram: (...args: unknown[]) => {
        reads.program(...args);
        return Future.success({ dataElements: [] });
    },
} as unknown as InstanceRepository;
const events = {
    import: (...args: unknown[]) => {
        reads.written(...args);
        return Future.success({});
    },
} as unknown as EventsRepository;
const documents = { save: reads.written } as unknown as GlassDocumentsRepository;
const uploads = { setEventListFileId: reads.written } as unknown as GlassUploadsRepository;
const metadata = {} as MetadataRepository;
const rules = {} as ProgramRulesMetadataRepository;
const atc = {} as GlassATCRepository;
const buffer = new ArrayBuffer(0);

const paths = [
    {
        name: "event program (EGASP, AMC substance) importAsBuffer",
        run: (uploadId: string) =>
            new ImportBLTemplateEventProgram(
                excel,
                instance,
                documents,
                uploads,
                events,
                metadata,
                rules,
                atc
            ).importAsBuffer(buffer, "CREATE_AND_UPDATE", undefined, "AMC", "ou", "Country", "2024", "prog", uploadId),
    },
    {
        name: "AMC substance importAsBuffer",
        run: (uploadId: string) =>
            new ImportAMCSubstanceLevelData(
                excel,
                instance,
                documents,
                uploads,
                events,
                metadata,
                rules,
                atc
            ).importAsBuffer(buffer, "CREATE_AND_UPDATE", undefined, "AMC", "ou", "Country", "2024", uploadId),
    },
    {
        name: "AMC product importAMCProductFileAsBuffer",
        run: (uploadId: string) =>
            new ImportAMCProductLevelData(
                excel,
                instance,
                {
                    import: reads.written,
                    getProgramMetadata: reads.program,
                } as unknown as TrackerRepository,
                documents,
                uploads,
                metadata,
                rules,
                atc,
                {
                    checkTeiIdIntegrityFromArrayBuffer: (...args: unknown[]) => {
                        reads.integrity(...args);
                        return Future.success([]);
                    },
                } as unknown as AMCProductDataRepository,
                {} as AMCSubstanceDataRepository
            ).importAMCProductFileAsBuffer(
                buffer,
                "CREATE_AND_UPDATE",
                undefined,
                "ou",
                "Country",
                "AMC",
                "2024",
                uploadId,
                []
            ),
    },
];

describe.each(paths)("$name without an upload id (B-05 follow-up)", ({ run }) => {
    let consoleError: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        vi.spyOn(console, "log").mockImplementation(() => {});
        consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
        Object.values(reads).forEach(fn => fn.mockClear());
    });

    afterEach(() => vi.restoreAllMocks());

    it("refuses with a logged error and reads and writes nothing", async () => {
        const { data, error } = await run("").runAsync();

        expect(data).toBeUndefined();
        expect(error).toBe(noUploadIdMessage());
        expect(consoleError).toHaveBeenCalledTimes(1);
        expect(String(consoleError.mock.calls[0]?.[0])).toMatch(/upload id/i);
        expect(reads.template).not.toHaveBeenCalled();
        expect(reads.integrity).not.toHaveBeenCalled();
        expect(reads.program).not.toHaveBeenCalled();
        expect(reads.written).not.toHaveBeenCalled();
    });
});
