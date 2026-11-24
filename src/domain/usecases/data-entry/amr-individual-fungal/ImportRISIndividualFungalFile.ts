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
import { downloadIdsAndDeleteTrackedEntities } from "../utils/downloadIdsAndDeleteTrackedEntities";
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
        eventListId: string | undefined,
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
                            importRecords: () =>
                                this.trackerRepository
                                    .import({ trackedEntities }, { action: action, async: true })
                                    .flatMap(response =>
                                        mapToImportSummary(response, "trackedEntity", this.metadataRepository, {
                                            eventIdLineNoMap: getLineNumbersByTrackerId(
                                                trackedEntities,
                                                fileRows.lines
                                            ),
                                        })
                                    )
                                    .map(({ importSummary }) => importSummary),
                        })
                    );
                });
            });
        } else {
            // NOTICE: check also DeleteRISIndividualFungalFileUseCase.ts that contains same code adapted for node environment (only DELETE)
            return downloadIdsAndDeleteTrackedEntities(
                eventListId,
                orgUnit,
                action,
                AMR_GLASS_AMR_TET_PATIENT,
                this.glassDocumentsRepository,
                this.trackerRepository,
                this.metadataRepository
            );
        }
    }
}
