import { FutureData } from "../entities/Future";
import { DeletionRequest, GlassUploads, GlassUploadsStatus } from "../entities/GlassUploads";
import { Id } from "../entities/Ref";
import { Maybe } from "../../utils/ts-utils";
import { ImportSummary, ImportSummaryErrors } from "../entities/data-entry/ImportSummary";

/* TODO: change setStatus, setBatchId, updateSampleUploadWithRisId, setEventListFileId, saveImportSummaryErrorsOfFilesInUploads,
 * setCalculatedEventListFileId, setEventListDataDeleted, setCalculatedEventListDataDeleted, setMultipleErrorAsyncDeleting,
 * setMultipleErrorAsyncUploading, saveImportSummaries functions to return and receive entities, not primitives, to avoid bussiness rules in repository
 */
export type UploadImportSummaries = {
    importSummary?: ImportSummaryErrors;
    asyncImportSummaries?: ImportSummary[];
};

/**
 * No read of an upload (getById, getByIds, the lists) downloads its summary files, so a missing or unreadable file
 * cannot fail a list, a status change or a deletion run. getImportSummaries is the only read of them and fails when a
 * file cannot be read: the caller decides what that means (the screen shows no summary; the import server must not
 * guess, because it sets the upload status from the summaries).
 */
export interface GlassUploadsRepository {
    getById(id: Id): FutureData<GlassUploads>;
    /** Also finds an upload the app deleted (its event is soft-deleted). Undefined: no such upload at all. */
    getByIdIncludingDeleted(id: Id): FutureData<Maybe<GlassUploads>>;
    getByIds(ids: Id[], options?: { chunkSize: number }): FutureData<GlassUploads[]>;
    getImportSummaries(id: Id): FutureData<UploadImportSummaries>;
    save(upload: GlassUploads): FutureData<void>;
    setStatus(id: Id, status: GlassUploadsStatus): FutureData<void>;
    setBatchId(id: string, batchId: string): FutureData<void>;
    delete(id: string): FutureData<{
        fileId: string;
        eventListFileId: string | undefined;
        calculatedEventListFileId: string | undefined;
    }>;
    requestDeletion(id: Id, request: DeletionRequest): FutureData<void>;
    withdrawDeletionRequest(id: Id): FutureData<void>;
    getDeletedUploadsByModuleOU(module: Id, orgUnit: Id): FutureData<GlassUploads[]>;
    getUploadsByModuleOU(module: string, orgUnit: string): FutureData<GlassUploads[]>;
    getUploadsByModuleOUPeriod(props: GetUploadsByModuleOuParams): FutureData<GlassUploads[]>;
    updateSampleUploadWithRisId(sampleUploadId: string, risUploadId: string): FutureData<void>;
    setEventListFileId(id: string, eventListFileId: string): FutureData<void>;
    saveImportSummaryErrorsOfFilesInUploads(params: {
        primaryUploadId: Id;
        primaryImportSummaryErrors: ImportSummaryErrors;
        secondaryUploadId?: Id;
        secondaryImportSummaryErrors?: ImportSummaryErrors;
    }): FutureData<void>;
    getUploadsByDataSubmission(dataSubmissionId: Id): FutureData<GlassUploads[]>;
    getByDataSubmissionIds(dataSubmissionIds: Id[]): FutureData<GlassUploads[]>;
    /**
     * The SAMPLE upload linked to a RIS upload, searched only in the given country. Undefined: there is none; an
     * error: the read failed or more than one upload of the country claims to be the partner.
     */
    getByCorrespondingRisUploadId(correspondingRisUploadId: Id, orgUnit: Id): FutureData<Maybe<GlassUploads>>;
    getEventListFileIdByUploadId(id: string): FutureData<string>;
    setCalculatedEventListFileId(uploadId: string, calculatedEventListFileId: string): FutureData<void>;
    setEventListDataDeleted(id: string): FutureData<void>;
    setCalculatedEventListDataDeleted(id: string): FutureData<void>;
    setMultipleErrorAsyncDeleting(ids: Id[]): FutureData<void>;
    setMultipleErrorAsyncUploading(ids: Id[]): FutureData<void>;
    saveImportSummaries(params: { uploadId: Id; importSummaries: ImportSummary[] }): FutureData<void>;
}

export type UploadFilters = {
    moduleIds: string[];
    fileTypes: string[];
};

export type GetUploadsByModuleOuParams = {
    moduleId: string;
    orgUnit: string;
    period: string;
    additionalFilters?: UploadFilters;
};
