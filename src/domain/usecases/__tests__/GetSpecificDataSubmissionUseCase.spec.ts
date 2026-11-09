import { vi } from "vitest";
import { Future } from "../../entities/Future";
import { GlassDataSubmission } from "../../entities/GlassDataSubmission";
import { GlassDataSubmissionsRepository } from "../../repositories/GlassDataSubmissionRepository";
import { GetSpecificDataSubmissionUseCase } from "../GetSpecificDataSubmissionUseCase";

function submission(id: string, historyLength: number): GlassDataSubmission {
    return {
        id,
        module: "amcModuleId",
        orgUnit: "ou1",
        period: "2024",
        status: "NOT_COMPLETED",
        statusHistory: Array.from({ length: historyLength }, () => ({
            to: "NOT_COMPLETED" as const,
            changedAt: "2024-01-01T00:00:00.000Z",
        })),
    };
}

function setup(stored: GlassDataSubmission[]) {
    const getOrCreate = vi.fn((candidate: GlassDataSubmission) => Future.success(candidate));
    const repository = {
        getSpecificDataSubmission: () => Future.success(stored),
        getOrCreate,
    } as unknown as GlassDataSubmissionsRepository;
    const useCase = new GetSpecificDataSubmissionUseCase(repository);
    return { getOrCreate, run: () => useCase.execute("amcModuleId", "AMC", "ou1", "2024", false).runAsync() };
}

describe("GetSpecificDataSubmissionUseCase", () => {
    it("creates through getOrCreate when no submission exists", async () => {
        const { run, getOrCreate } = setup([]);
        const { data } = await run();

        expect(getOrCreate).toHaveBeenCalledTimes(1);
        expect(data).toEqual(
            expect.objectContaining({ module: "amcModuleId", orgUnit: "ou1", period: "2024", status: "NOT_COMPLETED" })
        );
    });

    it("returns the one stored submission without creating", async () => {
        const { run, getOrCreate } = setup([submission("ds1", 1)]);
        expect((await run()).data?.id).toBe("ds1");
        expect(getOrCreate).not.toHaveBeenCalled();
    });

    it("returns the most used of several stored submissions without creating another", async () => {
        const { run, getOrCreate } = setup([submission("aEmpty", 1), submission("used", 3), submission("bEmpty", 1)]);
        expect((await run()).data?.id).toBe("used");
        expect(getOrCreate).not.toHaveBeenCalled();
    });
});
