import { Future } from "../../entities/Future";
import { GlassAsyncDeletion } from "../../entities/GlassAsyncDeletions";
import { GlassAsyncUpload } from "../../entities/GlassAsyncUploads";
import { StatusChange } from "../../entities/GlassDataSubmission";
import { GlassUploads } from "../../entities/GlassUploads";
import { GlassAsyncDeletionsRepository } from "../../repositories/GlassAsyncDeletionsRepository";
import { GlassAsyncUploadsRepository } from "../../repositories/GlassAsyncUploadsRepository";
import { GlassDataSubmissionsRepository } from "../../repositories/GlassDataSubmissionRepository";
import { GlassUploadsRepository } from "../../repositories/GlassUploadsRepository";
import { queuedWorkMessage, SUBMIT, SubmitDataSubmissionUseCase } from "../SubmitDataSubmissionUseCase";

const KEY = { module: "indModule1", orgUnit: "FRA", period: "2024" };
const CHANGED_BY = { id: "user1", username: "fra.user" };

function setup(params: {
    uploadIds: string[];
    imports?: Partial<GlassAsyncUpload>[];
    deletions?: Partial<GlassAsyncDeletion>[];
    queueReadFails?: boolean;
}) {
    const statusChanges: StatusChange[] = [];
    const uploadReads: unknown[] = [];
    const glassDataSubmissionRepository = {
        changeStatus: (_id: string, change: StatusChange) => {
            statusChanges.push(change);
            return Future.success(undefined);
        },
    } as unknown as GlassDataSubmissionsRepository;
    const glassUploadsRepository = {
        getUploadsByModuleOUPeriod: (props: unknown) => {
            uploadReads.push(props);
            return Future.success(params.uploadIds.map(id => ({ id } as GlassUploads)));
        },
    } as unknown as GlassUploadsRepository;
    const glassAsyncUploadsRepository = {
        getAsyncUploads: () =>
            params.queueReadFails
                ? Future.error("queue read failed")
                : Future.success((params.imports ?? []) as GlassAsyncUpload[]),
    } as unknown as GlassAsyncUploadsRepository;
    const glassAsyncDeletionsRepository = {
        getAsyncDeletions: () => Future.success((params.deletions ?? []) as GlassAsyncDeletion[]),
    } as unknown as GlassAsyncDeletionsRepository;

    const useCase = new SubmitDataSubmissionUseCase({
        glassDataSubmissionRepository,
        glassUploadsRepository,
        glassAsyncUploadsRepository,
        glassAsyncDeletionsRepository,
    });
    const submit = () => useCase.execute("submission1", KEY, CHANGED_BY).runAsync();
    return { submit, statusChanges, uploadReads };
}

describe("SubmitDataSubmissionUseCase", () => {
    it("sends the submission when nothing of it is queued (entries of other submissions do not count)", async () => {
        const { submit, statusChanges, uploadReads } = setup({
            uploadIds: ["u1"],
            imports: [{ uploadId: "otherCountryUpload", status: "PENDING" }],
            deletions: [{ uploadId: "otherCountryUpload2", status: "PENDING" }],
        });
        expect((await submit()).error).toBeUndefined();
        expect(statusChanges).toEqual([SUBMIT]);
        expect(uploadReads).toEqual([{ moduleId: "indModule1", orgUnit: "FRA", period: "2024" }]);
    });

    it("refuses while a file of the submission is waiting to be imported, and writes nothing", async () => {
        const { submit, statusChanges } = setup({
            uploadIds: ["u1"],
            imports: [{ uploadId: "u1", status: "PENDING" }],
        });
        expect((await submit()).error).toBe(queuedWorkMessage(1, 0));
        expect(statusChanges).toEqual([]);
    });

    it("refuses while an import of the submission is running", async () => {
        const { submit, statusChanges } = setup({
            uploadIds: ["u1"],
            imports: [{ uploadId: "u1", status: "UPLOADING" }],
        });
        expect((await submit()).error).toBe(queuedWorkMessage(1, 0));
        expect(statusChanges).toEqual([]);
    });

    it("refuses while a deletion of the submission is queued (the server would refuse it once locked)", async () => {
        const { submit, statusChanges } = setup({
            uploadIds: ["u1", "u2"],
            deletions: [
                { uploadId: "u1", status: "PENDING" },
                { uploadId: "u2", status: "DELETING" },
            ],
        });
        expect((await submit()).error).toBe(queuedWorkMessage(0, 2));
        expect(statusChanges).toEqual([]);
    });

    it("fails closed, without writing, when a queue cannot be read", async () => {
        const { submit, statusChanges } = setup({ uploadIds: ["u1"], queueReadFails: true });
        expect((await submit()).error).toBe("queue read failed");
        expect(statusChanges).toEqual([]);
    });

    it("only ever asks for the country's own submit transition", () => {
        expect(SUBMIT).toEqual({ from: ["COMPLETE", "UPDATE_REQUEST_ACCEPTED"], to: "PENDING_APPROVAL" });
    });
});
