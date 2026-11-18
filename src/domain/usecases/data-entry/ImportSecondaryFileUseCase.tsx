import { UseCase } from "../../UseCase";
import { Future, FutureData } from "../../entities/Future";
import { MetadataRepository } from "../../repositories/MetadataRepository";
import { DataValuesRepository } from "../../repositories/data-entry/DataValuesRepository";
import { SampleDataRepository } from "../../repositories/data-entry/SampleDataRepository";
import { ImportSummary } from "../../entities/data-entry/ImportSummary";
import { ImportStrategy } from "../../entities/data-entry/DataValuesSaveSummary";
import { ImportSampleFile } from "./amr/ImportSampleFile";
import { ImportAMCSubstanceLevelData } from "./amc/ImportAMCSubstanceLevelData";
import { ExcelRepository } from "../../repositories/ExcelRepository";
import { GlassUploadsRepository } from "../../repositories/GlassUploadsRepository";
import { EventsRepository } from "../../repositories/EventsRepository";
import { ProgramRulesMetadataRepository } from "../../repositories/program-rules/ProgramRulesMetadataRepository";
import { GlassATCRepository } from "../../repositories/GlassATCRepository";
import { GlassDocumentsRepository } from "../../repositories/GlassDocumentsRepository";
import { InstanceRepository } from "../../repositories/InstanceRepository";
import { Id } from "../../entities/Ref";
import { Maybe } from "../../../utils/ts-utils";

export class ImportSecondaryFileUseCase implements UseCase {
    constructor(
        private sampleDataRepository: SampleDataRepository,
        private metadataRepository: MetadataRepository,
        private dataValuesRepository: DataValuesRepository,
        private excelRepository: ExcelRepository,
        private instanceRepository: InstanceRepository,
        private glassDocumentsRepository: GlassDocumentsRepository,
        private glassUploadsRepository: GlassUploadsRepository,
        private dhis2EventsDefaultRepository: EventsRepository,
        private programRulesMetadataRepository: ProgramRulesMetadataRepository,
        private glassAtcRepository: GlassATCRepository
    ) {}

    public execute(
        inputFile: File,
        batchId: string,
        moduleName: string,
        year: string,
        action: ImportStrategy,
        orgUnitId: string,
        orgUnitName: string,
        countryCode: string,
        dryRun: boolean,
        eventListId: string | undefined,
        // The upload this file belongs to, from the page that stored it (SAMPLE files record no id list).
        uploadId: Maybe<Id>,
        calculatedEventListFileId?: string
    ): FutureData<ImportSummary> {
        switch (moduleName) {
            case "AMR":
            case "AMR - Individual": {
                const importSampleFile = new ImportSampleFile(
                    this.sampleDataRepository,
                    this.metadataRepository,
                    this.dataValuesRepository
                );

                return importSampleFile.import(inputFile, batchId, year, action, orgUnitId, countryCode, dryRun);
            }
            case "AMC": {
                const importRawSubstanceData = new ImportAMCSubstanceLevelData(
                    this.excelRepository,
                    this.instanceRepository,
                    this.glassDocumentsRepository,
                    this.glassUploadsRepository,
                    this.dhis2EventsDefaultRepository,
                    this.metadataRepository,
                    this.programRulesMetadataRepository,
                    this.glassAtcRepository
                );
                return importRawSubstanceData.import(
                    inputFile,
                    action,
                    eventListId,
                    moduleName,
                    orgUnitId,
                    orgUnitName,
                    year,
                    uploadId,
                    calculatedEventListFileId
                );
            }

            default:
                return Future.error("Unknown module type");
        }
    }
}
