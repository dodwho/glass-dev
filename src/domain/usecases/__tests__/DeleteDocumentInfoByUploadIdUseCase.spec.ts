import { vi } from "vitest";
import { Future } from "../../entities/Future";
import {
    DataSubmissionStatusTypes,
    GlassDataSubmission,
    statusChangeFailureOf,
    statusChangeNotSavedMessage,
    statusChangeUnconfirmedMessage,
} from "../../entities/GlassDataSubmission";
import { GlassUploads } from "../../entities/GlassUploads";
import { GlassDataSubmissionsRepository } from "../../repositories/GlassDataSubmissionRepository";
import { GlassDocumentsRepository } from "../../repositories/GlassDocumentsRepository";
import { GlassModuleRepository } from "../../repositories/GlassModuleRepository";
import { GlassUploadsRepository } from "../../repositories/GlassUploadsRepository";
import { InstanceRepository } from "../../repositories/InstanceRepository";
import { DeleteDocumentInfoByUploadIdUseCase, isUploadDeletedFilesLeft } from "../DeleteDocumentInfoByUploadIdUseCase";

function upload(id: string, status: string, module = "amcModuleId"): GlassUploads {
    return { id, status, module, orgUnit: "ou1", period: "2024", fileId: `file-${id}` } as GlassUploads;
}

function setup(options: {
    deleted: GlassUploads;
    left?: GlassUploads[];
    submissionStatus?: DataSubmissionStatusTypes;
    moduleName?: string;
    changeStatusFails?: boolean;
    changeStatusError?: string;
    getByIdFails?: boolean;
    /** A read before the reset fails: nothing can be sent. */
    readFails?: "module" | "uploads" | "submission" | "user";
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
        options.changeStatusFails
            ? Future.error<string, void>(options.changeStatusError ?? "network down")
            : Future.success<void, string>(undefined)
    );
    const uploadsRepository = {
        getByIdIncludingDeleted: () =>
            options.getByIdFails ? Future.error("not found") : Future.success(options.deleted),
        delete: deleteUpload,
        getUploadsByModuleOUPeriod: () =>
            options.readFails === "uploads"
                ? Future.error("uploads read failed")
                : Future.success([options.deleted, ...(options.left ?? [])]),
    } as unknown as GlassUploadsRepository;
    const documentsRepository = {
        delete: () => Future.success("documentId"),
        deleteDocumentApi: () => Future.success(undefined),
    } as unknown as GlassDocumentsRepository;
    const submissionsRepository = {
        getSpecificDataSubmission: () =>
            options.readFails === "submission" ? Future.error("submission read failed") : Future.success([submission]),
        changeStatus,
    } as unknown as GlassDataSubmissionsRepository;
    const moduleRepository = {
        getById: () =>
            options.readFails === "module"
                ? Future.error("module read failed")
                : Future.success({ id: options.deleted.module, name: options.moduleName ?? "AMC" }),
    } as unknown as GlassModuleRepository;
    const instanceRepository = {
        getCurrentUser: () =>
            options.readFails === "user"
                ? Future.error("user read failed")
                : Future.success({ id: "user1", username: "country.user" }),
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

    it("A. a definite refusal of the reset: deleted, 'Submission status could not be reset', with what identifies it (B-18)", async () => {
        const { run, deleteUpload, changeStatus } = setup({
            deleted: upload("u1", "COMPLETED"),
            changeStatusFails: true,
            changeStatusError: statusChangeNotSavedMessage("ds1", "E1095 no write access"),
        });

        const { data, error } = await run();

        expect(error).toBeUndefined();
        expect(deleteUpload).toHaveBeenCalledWith("u1");
        expect(changeStatus).toHaveBeenCalledTimes(1);
        expect(data?.statusWarning).toBe(
            "Upload u1 was deleted. Submission status could not be reset: the reset of its data submission (module amcModuleId, org unit ou1, period 2024) to NOT_COMPLETED was refused (E1095 no write access). If no completed upload is left, set it to NOT_COMPLETED by hand."
        );
        expect(data?.statusWarning).not.toMatch(/could not be confirmed|NOT attempted/);
    });

    it("B. a reset that was sent and could not be confirmed: asked once, 'could not be confirmed', never 'could not be reset'", async () => {
        const { run, changeStatus } = setup({
            deleted: upload("u1", "COMPLETED"),
            changeStatusFails: true,
            changeStatusError: statusChangeUnconfirmedMessage("ds1", "the answer was lost (timeout)"),
        });

        const { data, error } = await run();

        expect(error).toBeUndefined();
        expect(changeStatus).toHaveBeenCalledTimes(1);
        expect(data?.statusWarning).toBe(
            "Upload u1 was deleted. Submission status reset could not be confirmed. Reload and verify the submission status before taking any further action. Do not repeat the reset until its current state is known. (its data submission (module amcModuleId, org unit ou1, period 2024): the answer was lost (timeout))"
        );
        expect(data?.statusWarning).not.toMatch(/could not be reset|NOT attempted|trying again/);
    });

    it.each(["module", "uploads", "submission", "user"] as const)(
        "C. the %s read before the reset fails: no reset is sent, and it says so (never 'could not be confirmed')",
        async readFails => {
            const { run, deleteUpload, changeStatus } = setup({ deleted: upload("u1", "COMPLETED"), readFails });

            const { data, error } = await run();

            expect(error).toBeUndefined();
            expect(deleteUpload).toHaveBeenCalledWith("u1");
            expect(changeStatus).not.toHaveBeenCalled();
            expect(data?.statusWarning).toMatch(
                /^Upload u1 was deleted\. The submission status reset was NOT attempted, because the current state of its data submission \(module amcModuleId, org unit ou1, period 2024\) could not be established \(\w+ read failed\)\. Nothing was sent\./
            );
            expect(data?.statusWarning).not.toMatch(/could not be confirmed|could not be reset/);
        }
    );

    it("C. the status change stops at its own check before writing (a conflict, a failed read): not attempted, nothing sent", async () => {
        const { run, changeStatus } = setup({
            deleted: upload("u1", "COMPLETED"),
            changeStatusFails: true,
            changeStatusError: "network down",
        });

        const { data } = await run();

        expect(changeStatus).toHaveBeenCalledTimes(1);
        expect(data?.statusWarning).toContain("The submission status reset was NOT attempted");
        expect(data?.statusWarning).toContain("(network down). Nothing was sent.");
    });

    it("the three texts are told apart only by the repository's own two messages", () => {
        expect(statusChangeFailureOf(statusChangeNotSavedMessage("ds1", "409 (x)"))).toEqual({
            kind: "SENT_REFUSED",
            reason: "409 (x)",
        });
        expect(statusChangeFailureOf(statusChangeUnconfirmedMessage("ds1", "lost (timeout)"))).toEqual({
            kind: "SENT_UNCONFIRMED",
            reason: "lost (timeout)",
        });
        expect(statusChangeFailureOf("The data submission is now APPROVED, so it cannot be changed")).toMatchObject({
            kind: "NOT_SENT",
        });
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

describe("DeleteDocumentInfoByUploadIdUseCase: retry after the record is deleted but a document delete failed", () => {
    function retrySetup() {
        const state = { recordDeleted: false, documentFailuresLeft: 1 };
        const stored = {
            ...upload("u1", "VALIDATED"),
            fileId: "file-u1",
            eventListFileId: "events-u1",
            calculatedEventListFileId: undefined,
        } as GlassUploads;
        const ids = { fileId: "file-u1", eventListFileId: "events-u1", calculatedEventListFileId: undefined };
        const deleteUpload = vi.fn(() => {
            if (state.recordDeleted) return Future.error<string, typeof ids>("Upload not found");
            state.recordDeleted = true;
            return Future.success<typeof ids, string>(ids);
        });
        const deleteDocumentApi = vi.fn((_id: string) => {
            if (state.documentFailuresLeft > 0) {
                state.documentFailuresLeft -= 1;
                return Future.error<string, void>("network down");
            }
            return Future.success<void, string>(undefined);
        });
        const uploadsRepository = {
            // The app deletes by soft-deleting the event, so getById no longer finds it.
            getById: () => (state.recordDeleted ? Future.error("Upload not found") : Future.success(stored)),
            getByIdIncludingDeleted: () => Future.success({ ...stored, deleted: state.recordDeleted }),
            delete: deleteUpload,
        } as unknown as GlassUploadsRepository;
        const useCase = new DeleteDocumentInfoByUploadIdUseCase(
            { deleteDocumentApi } as unknown as GlassDocumentsRepository,
            uploadsRepository,
            {} as GlassDataSubmissionsRepository,
            {} as GlassModuleRepository,
            {} as InstanceRepository
        );
        return { run: () => useCase.execute("u1").runAsync(), deleteUpload, deleteDocumentApi };
    }

    it("the first run fails on the document, the second finishes the documents without deleting the record again", async () => {
        const { run, deleteUpload, deleteDocumentApi } = retrySetup();

        const first = await run();
        expect(first.error).toBe("UPLOAD DELETED, FILES LEFT: upload u1: network down");
        expect(isUploadDeletedFilesLeft(first.error)).toBe(true);

        const second = await run();

        expect(second.error).toBeUndefined();
        expect(deleteUpload).toHaveBeenCalledTimes(1);
        expect(deleteDocumentApi).toHaveBeenCalledWith("file-u1");
        expect(deleteDocumentApi).toHaveBeenCalledWith("events-u1");
    });

    // Only a failure after the record is gone is tagged: the callers hand those documents to the deletion server.
    it("a failure of the record delete itself is not tagged as files left: the upload is still in the list", async () => {
        const { run, deleteUpload, deleteDocumentApi } = retrySetup();
        deleteUpload.mockImplementationOnce(() => Future.error("HTTP 500"));

        const result = await run();

        expect(result.error).toBe("HTTP 500");
        expect(isUploadDeletedFilesLeft(result.error)).toBe(false);
        expect(deleteDocumentApi).not.toHaveBeenCalled();
    });

    it("a failed id-list document after the country file is gone is tagged too", async () => {
        const { run, deleteDocumentApi } = retrySetup();
        deleteDocumentApi.mockImplementation((id: string) =>
            id === "events-u1" ? Future.error<string, void>("HTTP 503") : Future.success<void, string>(undefined)
        );

        expect(isUploadDeletedFilesLeft((await run()).error)).toBe(true);
    });
});
