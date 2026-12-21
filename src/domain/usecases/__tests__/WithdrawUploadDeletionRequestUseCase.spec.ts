import { vi } from "vitest";
import { Future } from "../../entities/Future";
import { GlassUploadsRepository } from "../../repositories/GlassUploadsRepository";
import { WithdrawUploadDeletionRequestUseCase } from "../WithdrawUploadDeletionRequestUseCase";

function build(failing: string[] = []) {
    const withdrawDeletionRequest = vi.fn((id: string) =>
        failing.includes(id) ? Future.error<string, void>("server said no") : Future.success<void, string>(undefined)
    );
    const useCase = new WithdrawUploadDeletionRequestUseCase({
        withdrawDeletionRequest,
    } as unknown as GlassUploadsRepository);
    return { useCase, withdrawDeletionRequest };
}

describe("WithdrawUploadDeletionRequestUseCase", () => {
    it("withdraws the request of every upload", async () => {
        const { useCase, withdrawDeletionRequest } = build();

        await useCase.execute(["a", "b"]).toPromise();

        expect(withdrawDeletionRequest.mock.calls.map(([id]) => id)).toEqual(["a", "b"]);
    });

    it("still tries the others when one fails, and names the one left marked", async () => {
        const { useCase, withdrawDeletionRequest } = build(["a"]);

        await expect(useCase.execute(["a", "b"]).toPromise()).rejects.toMatch(/from a: server said no/);
        expect(withdrawDeletionRequest).toHaveBeenCalledTimes(2);
    });
});
