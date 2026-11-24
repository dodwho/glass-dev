import { UseCase } from "../UseCase";
import { generateUid } from "../../utils/uid";
import { Future, FutureData } from "../entities/Future";
import { GlassUploads } from "../entities/GlassUploads";
import { GlassDataSubmissionsRepository } from "../repositories/GlassDataSubmissionRepository";
import { GlassDocumentsRepository } from "../repositories/GlassDocumentsRepository";
import { GlassUploadsRepository } from "../repositories/GlassUploadsRepository";
import { ensureEditMode } from "./ensureEditMode";

type UploadType = {
    file: File;
    data: {
        batchId: string;
        fileType: string;
        dataSubmission: string;
        moduleId: string;
        moduleName: string;
        period: string;
        orgUnitId: string;
        orgUnitCode: string;
        rows: number;
        specimens: string[];
    };
};

export class UploadDocumentUseCase implements UseCase {
    constructor(
        private glassDocumentsRepository: GlassDocumentsRepository,
        private glassUploadsRepository: GlassUploadsRepository,
        private glassDataSubmissionRepository: GlassDataSubmissionsRepository
    ) {}

    /** Refused, before the file is saved, unless the submission is in edit mode. */
    public execute({ file, data }: UploadType): FutureData<string> {
        const key = { module: data.moduleId, orgUnit: data.orgUnitId, period: data.period };
        return ensureEditMode(this.glassDataSubmissionRepository, [key], "Upload")
            .flatMap(() => this.glassDocumentsRepository.save(file, data.moduleName))
            .flatMap(fileId => {
                const upload: GlassUploads = {
                    id: generateUid(),
                    batchId: data.batchId,
                    dataSubmission: data.dataSubmission,
                    countryCode: data.orgUnitCode,
                    fileId,
                    fileName: file.name,
                    fileType: data.fileType,
                    inputLineNb: 0,
                    outputLineNb: 0,
                    module: data.moduleId,
                    period: data.period,
                    specimens: data.specimens,
                    status: "UPLOADED",
                    uploadDate: new Date().toISOString(),
                    orgUnit: data.orgUnitId,
                    rows: data.rows,
                    correspondingRisUploadId: "",
                };
                return this.glassUploadsRepository.save(upload).flatMap(() => Future.success(upload.id));
            });
    }
}
