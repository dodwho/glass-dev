import { Future, FutureData } from "../../../entities/Future";
import { DataValue } from "../../../entities/data-entry/DataValue";
import {
    ConsistencyError,
    getDefaultErrorImportSummary,
    ImportSummary,
} from "../../../entities/data-entry/ImportSummary";
import { GlassUploads } from "../../../entities/GlassUploads";
import { MetadataRepository } from "../../../repositories/MetadataRepository";
import { GlassDocumentsRepository } from "../../../repositories/GlassDocumentsRepository";
import { GlassUploadsRepository } from "../../../repositories/GlassUploadsRepository";
import { GlassModuleRepository } from "../../../repositories/GlassModuleRepository";
import { DataValuesRepository } from "../../../repositories/data-entry/DataValuesRepository";
import { AMR_SPECIMEN_GENDER_AGE_ORIGIN_CC_ID } from "../utils/getCategoryOptionCombo";
import { mapDataValuesToImportSummary } from "../utils/mapDhis2Summary";
import { SampleDataRepository } from "../../../repositories/data-entry/SampleDataRepository";
import { AMR_AMR_DS_Input_files_Sample_DS_ID, AMR_BATCHID_CC_ID } from "./amrAggMetadataIds";
import { Maybe } from "../../../../utils/ts-utils";
import { deleteDataValues } from "../utils/deleteDataValues";
import { mapSampleDataToDataValues } from "./mapAMRAggFileToDataValues";
import { excludeValuesOfOtherUploads } from "./excludeValuesOfOtherUploads";
import { getInvalidPeriodRefusal, getValuesOfUploadScope, nothingToDelete, refuseDeletion } from "../utils/scopeGuard";
import {
    orgUnitPeriodPairs,
    preflightSampleDelete,
    refusalErrors,
    unreadableErrors,
    validStoredValues,
} from "./preflightSampleDelete";
import { retryAsync } from "../../../../utils/promises";
import consoleLogger from "../../../../utils/consoleLogger";

/**
 * Removes the values of the upload's own country and year that its file maps to (mapSampleDataToDataValues), except
 * those another live upload holds, and only if DHIS2 still holds, for every one of them, the count the file says
 * (preflightSampleDelete). If any cell cannot be shown to, nothing is deleted and the result is an ERROR, so every
 * caller keeps the upload record.
 */
export class DeleteSampleDataset {
    constructor(
        private options: {
            sampleDataRepository: SampleDataRepository;
            metadataRepository: MetadataRepository;
            dataValuesRepository: DataValuesRepository;
            glassUploadsRepository: GlassUploadsRepository;
            glassDocumentsRepository: GlassDocumentsRepository;
            glassModuleRepository: GlassModuleRepository;
        }
    ) {}

    public delete(
        upload: GlassUploads,
        arrayBuffer: ArrayBuffer,
        asyncDeleteChunkSize: Maybe<number>
    ): FutureData<ImportSummary> {
        const periodRefusal = getInvalidPeriodRefusal(upload);
        if (periodRefusal) return refuseDeletion(upload.id, periodRefusal);

        const mapFile = (file: ArrayBuffer) => this.mapFileToDataValues(file);

        return mapFile(arrayBuffer).flatMap(fileValues => {
            // Only values of the upload's country and year are removed: the file is named by the upload record's
            // pointer. With none left (e.g. a file of another year never imported), DHIS2 is not called.
            const ownValues = getValuesOfUploadScope(fileValues, upload);
            if (ownValues.length === 0) return Future.success(nothingToDelete());

            return excludeValuesOfOtherUploads(upload, ownValues, mapFile, this.options)
                .flatMap(candidates => this.preflight(candidates))
                .flatMap(preflight => {
                    if (preflight.kind === "refused") return Future.success(preflight.summary);

                    return deleteDataValues(
                        preflight.toDelete,
                        asyncDeleteChunkSize,
                        this.options.dataValuesRepository
                    ).map(saveSummary => {
                        const importSummary = mapDataValuesToImportSummary(saveSummary, "DELETE");

                        return {
                            ...importSummary,
                            importTime: saveSummary.importTime,
                        };
                    });
                });
        });
    }

    /**
     * Reads what DHIS2 holds for every organisation unit and period of the candidates, all of it before the first
     * delete request, and checks every candidate. No save of any kind happens here.
     */
    private preflight(
        candidates: DataValue[]
    ): FutureData<{ kind: "safe"; toDelete: DataValue[] } | { kind: "refused"; summary: ImportSummary }> {
        const refuse = (blockingErrors: ConsistencyError[]) => {
            consoleLogger.error(blockingErrors.map(({ error }) => error).join(" | "));
            return { kind: "refused" as const, summary: getDefaultErrorImportSummary({ blockingErrors }) };
        };
        // One read after the other: the request starts only when the Future runs, so a failed read stops the rest and
        // no later read is left without a handler. A dropped connection is retried before the delete is refused, as for
        // the other uploads' files.
        const readStored = (orgUnit: string, period: string) =>
            Future.success<undefined, string>(undefined).flatMap(() =>
                Future.fromPromise(
                    retryAsync(() =>
                        this.options.dataValuesRepository
                            .getStored(AMR_AMR_DS_Input_files_Sample_DS_ID, orgUnit, period)
                            .toPromise()
                    )
                )
            );

        return Future.sequential(orgUnitPeriodPairs(candidates).map(pair => readStored(pair.orgUnit, pair.period)))
            .map(responses => responses.map(validStoredValues))
            .map(stored => {
                if (stored.some(values => values === undefined)) {
                    return refuse(unreadableErrors("DHIS2 answered with values the app cannot interpret"));
                }
                const result = preflightSampleDelete(
                    candidates,
                    stored.flatMap(values => values ?? [])
                );
                return result.kind === "refused"
                    ? refuse(refusalErrors(result.problems, candidates.length))
                    : { kind: "safe" as const, toDelete: result.toDelete };
            })
            .flatMapError(error => Future.success(refuse(unreadableErrors(error))));
    }

    private mapFileToDataValues(arrayBuffer: ArrayBuffer): FutureData<DataValue[]> {
        return this.options.sampleDataRepository
            .getFromArrayBuffer(arrayBuffer)
            .flatMap(sampleDataItems => {
                return Future.joinObj({
                    sampleDataItems: Future.success(sampleDataItems),
                    dataSet: this.options.metadataRepository.getDataSet(AMR_AMR_DS_Input_files_Sample_DS_ID),
                    dataSet_CC: this.options.metadataRepository.getCategoryCombination(AMR_BATCHID_CC_ID),
                    dataElement_CC: this.options.metadataRepository.getCategoryCombination(
                        AMR_SPECIMEN_GENDER_AGE_ORIGIN_CC_ID
                    ),
                    orgUnits: this.options.metadataRepository.getOrgUnitsByCode([
                        ...new Set(sampleDataItems.map(item => item.COUNTRY)),
                    ]),
                });
            })
            .map(
                ({ sampleDataItems, dataSet, dataSet_CC, dataElement_CC, orgUnits }) =>
                    mapSampleDataToDataValues(sampleDataItems, { dataSet, dataSet_CC, dataElement_CC, orgUnits })
                        .dataValues
            );
    }
}
