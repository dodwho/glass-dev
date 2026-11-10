import { Future, FutureData } from "../../entities/Future";
import { MetadataRepository } from "../../repositories/MetadataRepository";
import { DataValuesRepository } from "../../repositories/data-entry/DataValuesRepository";
import { RISDataRepository } from "../../repositories/data-entry/RISDataRepository";
import { ImportSummary } from "../../entities/data-entry/ImportSummary";
import { EventsRepository } from "../../repositories/EventsRepository";
import { ExcelRepository } from "../../repositories/ExcelRepository";
import { GlassDocumentsRepository } from "../../repositories/GlassDocumentsRepository";
import { TrackerRepository } from "../../repositories/TrackerRepository";
import { AMCSubstanceDataRepository } from "../../repositories/data-entry/AMCSubstanceDataRepository";
import { GlassUploadsRepository } from "../../repositories/GlassUploadsRepository";
import { GlassModuleRepository } from "../../repositories/GlassModuleRepository";
import { InstanceRepository } from "../../repositories/InstanceRepository";
import { UseCase } from "../../UseCase";
import { GlassModule, GlassModuleName, MODULE_NAMES } from "../../entities/GlassModule";
import { Maybe } from "../../../utils/ts-utils";
import { GlassUploads } from "../../entities/GlassUploads";
import { DeleteAMCProductLevelData } from "./amc/DeleteAMCProductLevelData";
import { DeleteRISIndividualFungalFile } from "./amr-individual-fungal/DeleteRISIndividualFungalFile";
import { DeleteRISDataset } from "./amr/DeleteRISDataset";
import { DeleteEGASPDataset } from "./egasp/DeleteEGASPDataset";

/**
 * Whether deleting the data of a module's primary file needs the file itself. AMR and EGASP read its rows to know
 * which values to remove. AMR - Individual, AMR - Fungal and AMC delete by the ids saved when the data was
 * imported (and the AMC product-level delete reads the stored events), so downloading the file only costs
 * memory, and a failed download used to fail a deletion that did not need it.
 */
export function primaryDeleteReadsFile(moduleName: GlassModuleName): boolean {
    return moduleName === MODULE_NAMES.AMR || moduleName === MODULE_NAMES.EGASP;
}

export class DeletePrimaryFileDataUseCase implements UseCase {
    constructor(
        private options: {
            risDataRepository: RISDataRepository;
            metadataRepository: MetadataRepository;
            dataValuesRepository: DataValuesRepository;
            dhis2EventsDefaultRepository: EventsRepository;
            excelRepository: ExcelRepository;
            glassDocumentsRepository: GlassDocumentsRepository;
            instanceRepository: InstanceRepository;
            glassUploadsRepository: GlassUploadsRepository;
            trackerRepository: TrackerRepository;
            amcSubstanceDataRepository: AMCSubstanceDataRepository;
            glassModuleRepository: GlassModuleRepository;
        }
    ) {}

    public execute(
        currentModule: GlassModule,
        upload: GlassUploads,
        arrayBuffer: Maybe<ArrayBuffer>,
        isAsyncDeletion: boolean
    ): FutureData<ImportSummary> {
        const { name: currentModuleName } = currentModule;
        const asyncDeleteChunkSize = isAsyncDeletion ? currentModule.asyncDeleteChunkSizes?.primaryUpload : undefined;

        const fileMissing = Future.error<string, ImportSummary>(
            `The file of upload ${upload.id} is needed to delete its ${currentModuleName} data`
        );

        switch (currentModuleName) {
            case "AMR": {
                return arrayBuffer
                    ? new DeleteRISDataset(this.options).delete(upload, arrayBuffer, asyncDeleteChunkSize)
                    : fileMissing;
            }

            case "EGASP": {
                return arrayBuffer
                    ? new DeleteEGASPDataset(this.options).delete(arrayBuffer, upload, asyncDeleteChunkSize)
                    : fileMissing;
            }

            case "AMR - Individual":
            case "AMR - Fungal": {
                const programId = currentModule.programs !== undefined ? currentModule.programs.at(0)?.id : undefined;
                return new DeleteRISIndividualFungalFile(this.options).delete(
                    upload,
                    programId,
                    currentModuleName,
                    asyncDeleteChunkSize
                );
            }

            case "AMC": {
                return new DeleteAMCProductLevelData(this.options).delete(upload, asyncDeleteChunkSize);
            }

            default: {
                return Future.error(`Primary upload async deletion for module ${currentModuleName} not found`);
            }
        }
    }
}
