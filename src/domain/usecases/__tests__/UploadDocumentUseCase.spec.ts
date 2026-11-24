import { vi } from "vitest";
import { Future } from "../../entities/Future";
import { DataSubmissionStatusTypes, GlassDataSubmission } from "../../entities/GlassDataSubmission";
import { GlassDataSubmissionsRepository } from "../../repositories/GlassDataSubmissionRepository";
import { GlassDocumentsRepository } from "../../repositories/GlassDocumentsRepository";
import { GlassUploadsRepository } from "../../repositories/GlassUploadsRepository";
import { UploadDocumentUseCase } from "../UploadDocumentUseCase";

const data = {
    batchId: "DS1",
    fileType: "RIS",
    dataSubmission: "submission",
    moduleId: "amr",
    moduleName: "AMR",
    period: "2024",
    orgUnitId: "ou",
    orgUnitCode: "FRA",
    rows: 5,
    specimens: [],
};

function build(statuses: string[]) {
    const saveDocument = vi.fn(() => Future.success("file-1"));
    const saveUpload = vi.fn(() => Future.success(undefined));
    const getSpecificDataSubmission = vi.fn(() =>
        Future.success(
            statuses.map(
                (status, index): GlassDataSubmission => ({
                    id: `s${index}`,
                    module: "amr",
                    orgUnit: "ou",
                    period: "2024",
                    status: status as DataSubmissionStatusTypes,
                    statusHistory: [],
                })
            )
        )
    );
    const useCase = new UploadDocumentUseCase(
        { save: saveDocument } as unknown as GlassDocumentsRepository,
        { save: saveUpload } as unknown as GlassUploadsRepository,
        { getSpecificDataSubmission } as unknown as GlassDataSubmissionsRepository
    );
    const run = () => useCase.execute({ file: new File(["x"], "ris.csv"), data }).toPromise();
    return { run, saveDocument, saveUpload, getSpecificDataSubmission };
}

describe("UploadDocumentUseCase", () => {
    it.each(["NOT_COMPLETED", "COMPLETE", "REJECTED", "UPDATE_REQUEST_ACCEPTED"])(
        "saves the file and the upload when the submission is %s",
        async status => {
            const { run, saveDocument, saveUpload, getSpecificDataSubmission } = build([status]);

            await run();

            expect(getSpecificDataSubmission).toHaveBeenCalledWith("amr", "ou", "2024");
            expect(saveDocument).toHaveBeenCalled();
            expect(saveUpload).toHaveBeenCalledWith(expect.objectContaining({ fileId: "file-1", status: "UPLOADED" }));
        }
    );

    it.each([
        ["PENDING_APPROVAL"],
        ["APPROVED"],
        ["PENDING_UPDATE_APPROVAL"],
        ["SOMETHING_NEW"],
        ["NOT_COMPLETED", "APPROVED"],
    ])("saves nothing when the submission is %s", async (...statuses) => {
        const { run, saveDocument, saveUpload } = build(statuses);

        await expect(run()).rejects.toContain("Upload refused: the data submission");
        expect(saveDocument).not.toHaveBeenCalled();
        expect(saveUpload).not.toHaveBeenCalled();
    });

    it("saves nothing when there is no submission", async () => {
        const { run, saveDocument } = build([]);

        await expect(run()).rejects.toBe("Upload refused: no data submission found. Please reload the page.");
        expect(saveDocument).not.toHaveBeenCalled();
    });
});
