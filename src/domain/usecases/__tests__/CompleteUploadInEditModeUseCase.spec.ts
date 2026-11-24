import { vi } from "vitest";
import { Future } from "../../entities/Future";
import { DataSubmissionStatusTypes, GlassDataSubmission } from "../../entities/GlassDataSubmission";
import { GlassUploads } from "../../entities/GlassUploads";
import { GlassDataSubmissionsRepository } from "../../repositories/GlassDataSubmissionRepository";
import { GlassUploadsRepository } from "../../repositories/GlassUploadsRepository";
import { CompleteUploadInEditModeUseCase } from "../CompleteUploadInEditModeUseCase";

/** statuses: the stored statuses of the upload's submission key (amr, ou, 2024). */
function build(statuses: string[]) {
    const uploads = [{ id: "u1", module: "amr", orgUnit: "ou", period: "2024" } as GlassUploads];
    const setStatus = vi.fn(() => Future.success(undefined));
    const uploadsRepository = {
        getByIds: (ids: string[]) => Future.success(uploads.filter(upload => ids.includes(upload.id))),
        setStatus,
    } as unknown as GlassUploadsRepository;
    const getSpecificDataSubmission = vi.fn((module: string, orgUnit: string, period: string) =>
        Future.success(
            statuses.map(
                (status, index): GlassDataSubmission => ({
                    id: `s${index}`,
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
    const useCase = new CompleteUploadInEditModeUseCase(uploadsRepository, submissionsRepository);
    return { run: (id: string) => useCase.execute(id).toPromise(), setStatus, getSpecificDataSubmission };
}

describe("CompleteUploadInEditModeUseCase", () => {
    it.each(["NOT_COMPLETED", "COMPLETE", "REJECTED", "UPDATE_REQUEST_ACCEPTED"])(
        "sets the upload COMPLETED when the submission is %s",
        async status => {
            const { run, setStatus, getSpecificDataSubmission } = build([status]);

            await run("u1");

            expect(getSpecificDataSubmission).toHaveBeenCalledWith("amr", "ou", "2024");
            expect(setStatus).toHaveBeenCalledWith("u1", "COMPLETED");
        }
    );

    it.each(["PENDING_APPROVAL", "APPROVED", "PENDING_UPDATE_APPROVAL", "SOMETHING_NEW"])(
        "refuses and writes nothing when the submission is %s",
        async status => {
            const { run, setStatus } = build([status]);

            await expect(run("u1")).rejects.toBe(
                `Complete refused: the data submission s0 is ${status}, not open for changes. Please reload the page.`
            );
            expect(setStatus).not.toHaveBeenCalled();
        }
    );

    it("refuses when one of duplicate entries is locked", async () => {
        const { run, setStatus } = build(["NOT_COMPLETED", "APPROVED"]);

        await expect(run("u1")).rejects.toContain("s1 is APPROVED");
        expect(setStatus).not.toHaveBeenCalled();
    });

    it("refuses when the submission cannot be found", async () => {
        const { run, setStatus } = build([]);

        await expect(run("u1")).rejects.toContain("no data submission found");
        expect(setStatus).not.toHaveBeenCalled();
    });

    it("refuses when the upload cannot be found", async () => {
        const { run, setStatus } = build(["NOT_COMPLETED"]);

        await expect(run("u2")).rejects.toBe("Complete refused: upload u2 not found");
        expect(setStatus).not.toHaveBeenCalled();
    });
});
