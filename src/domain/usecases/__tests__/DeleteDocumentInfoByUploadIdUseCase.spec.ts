import { vi } from "vitest";
import { Future } from "../../entities/Future";
import { DataSubmissionStatusTypes, GlassDataSubmission } from "../../entities/GlassDataSubmission";
import { GlassUploads } from "../../entities/GlassUploads";
import { GlassDataSubmissionsRepository } from "../../repositories/GlassDataSubmissionRepository";
import { GlassDocumentsRepository } from "../../repositories/GlassDocumentsRepository";
import { GlassModuleRepository } from "../../repositories/GlassModuleRepository";
import { GlassUploadsRepository } from "../../repositories/GlassUploadsRepository";
import { InstanceRepository } from "../../repositories/InstanceRepository";
import { DeleteDocumentInfoByUploadIdUseCase } from "../DeleteDocumentInfoByUploadIdUseCase";

function upload(id: string, status: string, module = "amcModuleId"): GlassUploads {
    return { id, status, module, orgUnit: "ou1", period: "2024", fileId: `file-${id}` } as GlassUploads;
}

function setup(options: {
    deleted: GlassUploads;
    left?: GlassUploads[];
    submissionStatus?: DataSubmissionStatusTypes;
    moduleName?: string;
    changeStatusFails?: boolean;
    getByIdFails?: boolean;
}) {
    const submission: GlassDataSubmission = {
        id: "ds1",
        module: options.deleted.module,
        orgUnit: "ou1",
        period: "2024",
        status: options.submissionStatus ?? "COMPLETE",
        statusHistory: [],
    };
    const deleteUpload = vi.fn(() =>
        Future.success({
            fileId: options.deleted.fileId,
            eventListFileId: undefined,
            calculatedEventListFileId: undefined,
        })
    );
    const changeStatus = vi.fn(() =>
        options.changeStatusFails ? Future.error<string, void>("network down") : Future.success<void, string>(undefined)
    );
    const uploadsRepository = {
        getById: () => (options.getByIdFails ? Future.error("not found") : Future.success(options.deleted)),
        delete: deleteUpload,
        getUploadsByModuleOUPeriod: () => Future.success([options.deleted, ...(options.left ?? [])]),
    } as unknown as GlassUploadsRepository;
    const documentsRepository = {
        delete: () => Future.success("documentId"),
        deleteDocumentApi: () => Future.success(undefined),
    } as unknown as GlassDocumentsRepository;
    const submissionsRepository = {
        getSpecificDataSubmission: () => Future.success([submission]),
        changeStatus,
    } as unknown as GlassDataSubmissionsRepository;
    const moduleRepository = {
        getById: () => Future.success({ id: options.deleted.module, name: options.moduleName ?? "AMC" }),
    } as unknown as GlassModuleRepository;
    const instanceRepository = {
        getCurrentUser: () => Future.success({ id: "user1", username: "country.user" }),
    } as unknown as InstanceRepository;

    const useCase = new DeleteDocumentInfoByUploadIdUseCase(
        documentsRepository,
        uploadsRepository,
        submissionsRepository,
        moduleRepository,
        instanceRepository
    );
    return { run: () => useCase.execute(options.deleted.id).runAsync(), deleteUpload, changeStatus };
}

describe("DeleteDocumentInfoByUploadIdUseCase: status after deleting the last completed upload", () => {
    it("puts a COMPLETE AMC submission back to NOT_COMPLETED, in the deleting user's name", async () => {
        const { run, changeStatus } = setup({ deleted: upload("u1", "COMPLETED") });

        expect((await run()).error).toBeUndefined();
        expect(changeStatus).toHaveBeenCalledWith(
            "ds1",
            { from: ["COMPLETE", "REJECTED", "UPDATE_REQUEST_ACCEPTED"], to: "NOT_COMPLETED" },
            { id: "user1", username: "country.user" }
        );
    });

    it("does the same for EGASP", async () => {
        const { run, changeStatus } = setup({ deleted: upload("u1", "COMPLETED"), moduleName: "EGASP" });
        await run();
        expect(changeStatus).toHaveBeenCalledTimes(1);
    });

    it("leaves the status when another completed upload is left", async () => {
        const { run, changeStatus } = setup({
            deleted: upload("u1", "COMPLETED"),
            left: [upload("u2", "COMPLETED")],
        });
        await run();
        expect(changeStatus).not.toHaveBeenCalled();
    });

    it.each<DataSubmissionStatusTypes>(["PENDING_APPROVAL", "APPROVED", "PENDING_UPDATE_APPROVAL", "NOT_COMPLETED"])(
        "never changes a %s submission",
        async submissionStatus => {
            const { run, changeStatus } = setup({ deleted: upload("u1", "COMPLETED"), submissionStatus });
            await run();
            expect(changeStatus).not.toHaveBeenCalled();
        }
    );

    it("leaves modules that complete by questionnaire (AMR) alone", async () => {
        const { run, changeStatus } = setup({ deleted: upload("u1", "COMPLETED", "amrModuleId"), moduleName: "AMR" });
        await run();
        expect(changeStatus).not.toHaveBeenCalled();
    });

    it("does nothing to the status when the deleted upload was not completed", async () => {
        const { run, changeStatus } = setup({ deleted: upload("u1", "VALIDATED") });
        await run();
        expect(changeStatus).not.toHaveBeenCalled();
    });

    it("returns no warning when the reset is done or not needed", async () => {
        for (const options of [{ deleted: upload("u1", "COMPLETED") }, { deleted: upload("u1", "VALIDATED") }]) {
            const { run } = setup(options);
            expect(await run()).toEqual({ data: { statusWarning: undefined } });
        }
    });

    it("deletes, and warns with what identifies the submission, when the status reset fails (B-18)", async () => {
        const { run, deleteUpload } = setup({ deleted: upload("u1", "COMPLETED"), changeStatusFails: true });

        const { data, error } = await run();

        expect(error).toBeUndefined();
        expect(deleteUpload).toHaveBeenCalledWith("u1");
        expect(data?.statusWarning).toBe(
            "Upload u1 was deleted, but the status of its data submission (module amcModuleId, org unit ou1, period 2024) was not reset to NOT_COMPLETED: network down. If no completed upload is left, set it to NOT_COMPLETED by hand."
        );
    });

    it("still deletes when the upload cannot be read first, and warns that the status was not checked", async () => {
        const { run, deleteUpload, changeStatus } = setup({ deleted: upload("u1", "COMPLETED"), getByIdFails: true });

        const { data, error } = await run();

        expect(error).toBeUndefined();
        expect(deleteUpload).toHaveBeenCalledWith("u1");
        expect(changeStatus).not.toHaveBeenCalled();
        expect(data?.statusWarning).toContain("Upload u1 was deleted, but it could not be read first (not found)");
    });
});
