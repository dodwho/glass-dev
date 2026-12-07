import { Future, FutureData } from "../../../entities/Future";
import { ImportStrategy } from "../../../entities/data-entry/DataValuesSaveSummary";
import { getDefaultErrorImportSummary, ImportSummary } from "../../../entities/data-entry/ImportSummary";
import { GlassDocumentsRepository } from "../../../repositories/GlassDocumentsRepository";
import { GlassUploadsRepository } from "../../../repositories/GlassUploadsRepository";
import { TrackerRepository } from "../../../repositories/TrackerRepository";
import { RISIndividualFungalDataRepository } from "../../../repositories/data-entry/RISIndividualFungalDataRepository";
import { mapToImportSummary } from "../ImportBLTemplateEventProgram";
import { saveIdListBeforeImport } from "../utils/saveIdListBeforeImport";
import { MetadataRepository } from "../../../repositories/MetadataRepository";
import { GlassModuleRepository } from "../../../repositories/GlassModuleRepository";
import { CustomDataColumns } from "../../../entities/data-entry/amr-individual-fungal-external/RISIndividualFungalData";
import { DeleteRISIndividualFungalFile } from "./DeleteRISIndividualFungalFile";
import { Country } from "../../../entities/Country";
import { getLineNumbersByTrackerId, mapIndividualFungalDataItemsToEntities } from "./common";
import { validateRISIndividualFungalRows } from "./validateRISIndividualFungalRows";
import { noDataRowsError } from "../utils/requireDataRows";
import { createDuplicateResultChecker } from "./checkDuplicateResults";
import {
    AMR_DATA_PROGRAM_STAGE_ID,
    AMR_FUNGAL_PROGRAM_STAGE_ID,
    AMR_GLASS_AMR_TET_PATIENT,
    AMR_INDIVIDUAL_PROGRAM_ID,
} from "../../../entities/GlassMetadataReferences";
import { Id } from "../../../entities/Ref";
import { Maybe } from "../../../../utils/ts-utils";
import { noUploadIdMessage } from "../utils/requireUploadId";

export { AMR_GLASS_AMR_TET_PATIENT };
export const AMRIProgramID = AMR_INDIVIDUAL_PROGRAM_ID;
export const AMRDataProgramStageId = AMR_DATA_PROGRAM_STAGE_ID;
export const AMRCandidaProgramStageId = AMR_FUNGAL_PROGRAM_STAGE_ID;

export class ImportRISIndividualFungalFile {
    constructor(
        private risIndividualFungalRepository: RISIndividualFungalDataRepository,
        private trackerRepository: TrackerRepository,
        private glassDocumentsRepository: GlassDocumentsRepository,
        private glassUploadsRepository: GlassUploadsRepository,
        private metadataRepository: MetadataRepository,
        private moduleRepository: GlassModuleRepository
    ) {}

    public importRISIndividualFungalFile(
        inputFile: File,
        action: ImportStrategy,
        orgUnit: string,
        countryCode: string,
        period: string,
        _eventListId: string | undefined, // Unused since a delete reads the upload record's own list
        program:
            | {
                  id: string;
                  programStageId: string;
              }
            | undefined,
        moduleName: string,
        dataColumns: CustomDataColumns,
        allCountries: Country[],
        uploadId: Maybe<Id>
    ): FutureData<ImportSummary> {
        if (action === "CREATE_AND_UPDATE") {
            if (!uploadId) return Future.error(noUploadIdMessage());

            const programId = program ? program.id : AMRIProgramID;
            const programStageId = program
                ? program.programStageId
                : moduleName === "AMR - Individual"
                ? AMRDataProgramStageId
                : AMRCandidaProgramStageId;

            return Future.joinObj({
                fileRows: this.risIndividualFungalRepository.get(dataColumns, inputFile),
                module: this.moduleRepository.getByName(moduleName),
                programMetadata: this.trackerRepository.getProgramMetadata(programId, programStageId),
            }).flatMap(({ fileRows, module, programMetadata }) => {
                if (fileRows.rows.length === 0) {
                    return Future.success(getDefaultErrorImportSummary({ blockingErrors: [noDataRowsError()] }));
                }

                return validateRISIndividualFungalRows(fileRows, {
                    countryCode,
                    period,
                    programStageId,
                    programMetadata,
                    specimenPathogen: module.consistencyChecks?.specimenPathogen,
                    checkDuplicateResults: createDuplicateResultChecker(),
                }).flatMap(blockingErrors => {
                    if (blockingErrors.length > 0) {
                        return Future.success(getDefaultErrorImportSummary({ blockingErrors }));
                    }

                    return mapIndividualFungalDataItemsToEntities(
                        fileRows.rows,
                        orgUnit,
                        programId,
                        programStageId,
                        countryCode,
                        period,
                        allCountries,
                        programMetadata
                    ).flatMap(trackedEntities =>
                        saveIdListBeforeImport({
                            uploadId,
                            recordIds: trackedEntities.map(({ trackedEntity }) => trackedEntity),
                            moduleName,
                            glassDocumentsRepository: this.glassDocumentsRepository,
                            glassUploadsRepository: this.glassUploadsRepository,
                            postRecords: () =>
                                this.trackerRepository.import({ trackedEntities }, { action: action, async: true }),
                            summarise: response =>
                                mapToImportSummary(response, "trackedEntity", this.metadataRepository, {
                                    eventIdLineNoMap: getLineNumbersByTrackerId(trackedEntities, fileRows.lines),
                                }).map(({ importSummary }) => importSummary),
                        })
                    );
                });
            });
        } else if (action === "DELETE") {
            // The deletion server's scope-checked delete, from the upload record's own id list
            if (!uploadId) return Future.error("No upload id was given, so nothing was deleted");
            return this.glassUploadsRepository.getById(uploadId).flatMap(upload =>
                new DeleteRISIndividualFungalFile({
                    trackerRepository: this.trackerRepository,
                    glassDocumentsRepository: this.glassDocumentsRepository,
                    metadataRepository: this.metadataRepository,
                    glassUploadsRepository: this.glassUploadsRepository,
                }).delete(upload, program?.id, moduleName, undefined)
            );
        } else {
            return Future.error(`Action ${action} is not supported for ${moduleName} files`);
        }
    }
}
