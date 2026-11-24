import { vi } from "vitest";
import { Future } from "../../entities/Future";
import { DataSubmissionStatusTypes, GlassDataSubmission } from "../../entities/GlassDataSubmission";
import { GlassUploads } from "../../entities/GlassUploads";
import { GlassDataSubmissionsRepository } from "../../repositories/GlassDataSubmissionRepository";
import { GlassUploadsRepository } from "../../repositories/GlassUploadsRepository";
import { RequestUploadDeletionInEditModeUseCase } from "../RequestUploadDeletionInEditModeUseCase";

const upload = (id: string, period: string) => ({ id, module: "amr", orgUnit: "ou", period } as GlassUploads);

/** statuses: the stored statuses for each period (the key's module and org unit are fixed). */
function build(uploads: GlassUploads[], statuses: Record<string, string[]>) {
    const requestDeletion = vi.fn(() => Future.success(undefined));
    const uploadsRepository = {
        getByIds: (ids: string[]) => Future.success(uploads.filter(upload => ids.includes(upload.id))),
        requestDeletion,
    } as unknown as GlassUploadsRepository;
    const getSpecificDataSubmission = vi.fn((module: string, orgUnit: string, period: string) =>
        Future.success(
            (statuses[period] ?? []).map(
                (status, index): GlassDataSubmission => ({
                    id: `${period}-${index}`,
                    module,
                    orgUnit,
                    period,
                    status: status as DataSubmissionStatusTypes,
                    statusHistory: [],
                })
            )
        )
    );
    const submissionsRepository = { getSpecificDataSubmission } as unknown as GlassDataSubmissionsRepository;
    const useCase = new RequestUploadDeletionInEditModeUseCase(uploadsRepository, submissionsRepository);
    const run = (uploadIds: string[]) =>
        useCase.execute({ uploadIds, requestedBy: "some.user", reason: "wrong file" }).toPromise();
    return { run, requestDeletion, getSpecificDataSubmission };
}

describe("RequestUploadDeletionInEditModeUseCase", () => {
    it.each(["NOT_COMPLETED", "COMPLETE", "REJECTED", "UPDATE_REQUEST_ACCEPTED"])(
        "records the request when the submission is %s",
        async status => {
            const { run, requestDeletion } = build([upload("u1", "2024")], { "2024": [status] });

            await run(["u1"]);

            expect(requestDeletion).toHaveBeenCalledWith("u1", expect.objectContaining({ reason: "wrong file" }));
        }
    );

    it.each(["PENDING_APPROVAL", "APPROVED", "PENDING_UPDATE_APPROVAL", "SOMETHING_NEW"])(
        "refuses and writes nothing when the submission is %s",
        async status => {
            const { run, requestDeletion } = build([upload("u1", "2024")], { "2024": [status] });

            await expect(run(["u1"])).rejects.toBe(
                `Deletion refused: the data submission 2024-0 is ${status}, not open for changes. Please reload the page.`
            );
            expect(requestDeletion).not.toHaveBeenCalled();
        }
    );

    it("refuses when the upload's submission cannot be found", async () => {
        const { run, requestDeletion } = build([upload("u1", "2024")], {});

        await expect(run(["u1"])).rejects.toContain("no data submission found");
        expect(requestDeletion).not.toHaveBeenCalled();
    });

    it("refuses when an upload cannot be found", async () => {
        const { run, requestDeletion } = build([upload("u1", "2024")], { "2024": ["NOT_COMPLETED"] });

        await expect(run(["u1", "u2"])).rejects.toBe("Deletion refused: upload u2 not found");
        expect(requestDeletion).not.toHaveBeenCalled();
    });

    it("checks the submission of each upload, read from the upload, once per key", async () => {
        const { run, requestDeletion, getSpecificDataSubmission } = build(
            [upload("ris", "2024"), upload("sample", "2024"), upload("other", "2023")],
            { "2024": ["NOT_COMPLETED"], "2023": ["APPROVED"] }
        );

        await expect(run(["ris", "sample", "other"])).rejects.toContain("2023-0 is APPROVED");
        expect(getSpecificDataSubmission.mock.calls).toEqual([
            ["amr", "ou", "2024"],
            ["amr", "ou", "2023"],
        ]);
        expect(requestDeletion).not.toHaveBeenCalled();
    });
});
