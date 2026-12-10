import { vi } from "vitest";
import { Future } from "../../../domain/entities/Future";
import {
    GlassDataSubmission,
    statusChangeFailureOf,
    statusChangeUnconfirmedMessage,
} from "../../../domain/entities/GlassDataSubmission";
import { GlassModule } from "../../../domain/entities/GlassModule";
import { GlassUploads } from "../../../domain/entities/GlassUploads";
import { DeleteDocumentInfoByUploadIdUseCase } from "../../../domain/usecases/DeleteDocumentInfoByUploadIdUseCase";
import { DataStoreClient } from "../../data-store/DataStoreClient";
import { GlassDataSubmissionsDefaultRepository } from "../GlassDataSubmissionDefaultRepository";
import { fakeStore } from "./fakeSubmissionsDataStore";
import { ContractHarness, describeDataSubmissionsContract, submission } from "./glassDataSubmissionsContract";

const makeHarness = (initial: GlassDataSubmission[], modules?: Pick<GlassModule, "id" | "name">[]): ContractHarness => {
    const store = fakeStore(initial, modules);
    return {
        repository: new GlassDataSubmissionsDefaultRepository(store.client),
        stored: store.stored,
        writes: store.writes,
    };
};

describeDataSubmissionsContract("DataStore adapter", makeHarness);

describe("GlassDataSubmissionsDefaultRepository.getOrCreate with duplicates stored by older app versions", () => {
    it("picks the most used of several stored submissions, always the same one, and adds none", async () => {
        const used = submission("zUsed", {
            status: "COMPLETE",
            statusHistory: [
                { to: "NOT_COMPLETED", changedAt: "2024-01-01T00:00:00.000Z" },
                { from: "NOT_COMPLETED", to: "COMPLETE", changedAt: "2024-02-01T00:00:00.000Z" },
            ],
        });
        const store = fakeStore([submission("aEmpty"), used, submission("bEmpty")]);
        const repository = new GlassDataSubmissionsDefaultRepository(store.client);

        const first = await repository.getOrCreate(submission("new")).toPromise();
        const second = await repository.getOrCreate(submission("new2")).toPromise();

        expect([first.id, second.id]).toEqual(["zUsed", "zUsed"]);
        expect(store.stored()).toHaveLength(3);
    });
});

describe("GlassDataSubmissionsDefaultRepository.changeStatus: the save is sent once, and its failure is 'could not be confirmed'", () => {
    const change = { from: ["COMPLETE" as const], to: "NOT_COMPLETED" as const };
    const user = { id: "user1234567", username: "country.user" };

    /** The store's own client, but its save fails after being sent: the list may or may not have been stored. */
    function failingSave(reason: string) {
        const store = fakeStore([submission("ds1", { status: "COMPLETE" })]);
        let saves = 0;
        const client = {
            ...store.client,
            saveObject: () => {
                saves++;
                return Future.error(reason);
            },
        } as unknown as DataStoreClient;
        return { repository: new GlassDataSubmissionsDefaultRepository(client), saves: () => saves, store };
    }

    it.each([["Request failed with status code 500"], ["timeout of 60000ms exceeded"], ["Network Error"]])(
        "a failed save (%s): ONE save, never repeated, an unconfirmed message that is not 'not saved'",
        async reason => {
            const { repository, saves, store } = failingSave(reason);

            const { error } = await repository.changeStatus("ds1", change, user).runAsync();

            expect(saves()).toBe(1);
            expect(error).toBe(statusChangeUnconfirmedMessage("ds1", reason));
            expect(error).not.toMatch(/was not saved|Nothing was sent/);
            expect(statusChangeFailureOf(error ?? "")).toEqual({ kind: "SENT_UNCONFIRMED", reason });
            expect(store.writes()).toBe(0);
        }
    );

    it("a failure before the save (the submission is not there, or its status moved) is NOT_SENT: no save at all", async () => {
        const { repository, saves } = failingSave("Request failed with status code 500");

        const missing = await repository.changeStatus("nope0000000", change, user).runAsync();
        const moved = await repository
            .changeStatus("ds1", { from: ["APPROVED"], to: "NOT_COMPLETED" }, user)
            .runAsync();

        expect(saves()).toBe(0);
        expect(statusChangeFailureOf(missing.error ?? "").kind).toBe("NOT_SENT");
        expect(statusChangeFailureOf(moved.error ?? "").kind).toBe("NOT_SENT");
    });

    it("a successful save is unchanged: one write, the new status, one history entry", async () => {
        const store = fakeStore([submission("ds1", { status: "COMPLETE" })]);
        const repository = new GlassDataSubmissionsDefaultRepository(store.client);

        const { error } = await repository.changeStatus("ds1", change, user).runAsync();

        expect(error).toBeUndefined();
        expect(store.writes()).toBe(1);
        expect(store.stored()[0]).toMatchObject({ status: "NOT_COMPLETED" });
        expect(store.stored()[0]?.statusHistory).toHaveLength(2);
    });
});

describe("deleting the last completed upload in DataStore mode (the real legacy repository)", () => {
    it("B. the reset's save fails once: it is sent once, never repeated, and the warning says 'could not be confirmed', not 'NOT attempted' or 'Nothing was sent'", async () => {
        const store = fakeStore([
            submission("ds1", { module: "amcModuleId", orgUnit: "ou1", period: "2024", status: "COMPLETE" }),
        ]);
        let saves = 0;
        const client = {
            ...store.client,
            saveObject: () => {
                saves++;
                return Future.error("Request failed with status code 500");
            },
        } as unknown as DataStoreClient;
        const deleted = {
            id: "u1",
            status: "COMPLETED",
            module: "amcModuleId",
            orgUnit: "ou1",
            period: "2024",
            fileId: "file-u1",
        } as GlassUploads;
        const deleteUpload = vi.fn(() =>
            Future.success({ fileId: "file-u1", eventListFileId: undefined, calculatedEventListFileId: undefined })
        );
        const useCase = new DeleteDocumentInfoByUploadIdUseCase(
            { delete: () => Future.success("documentId"), deleteDocumentApi: () => Future.success(undefined) } as never,
            {
                getByIdIncludingDeleted: () => Future.success(deleted),
                delete: deleteUpload,
                getUploadsByModuleOUPeriod: () => Future.success([deleted]),
            } as never,
            new GlassDataSubmissionsDefaultRepository(client),
            { getById: () => Future.success({ id: "amcModuleId", name: "AMC" }) } as never,
            { getCurrentUser: () => Future.success({ id: "user1", username: "country.user" }) } as never
        );

        const { data, error } = await useCase.execute("u1").runAsync();

        expect(error).toBeUndefined();
        expect(deleteUpload).toHaveBeenCalledWith("u1");
        expect(saves).toBe(1);
        expect(store.writes()).toBe(0);
        expect(data?.statusWarning).toMatch(
            /^Upload u1 was deleted\. Submission status reset could not be confirmed\. Reload and verify the submission status before taking any further action\. Do not repeat the reset until its current state is known\./
        );
        expect(data?.statusWarning).toContain("Request failed with status code 500");
        expect(data?.statusWarning).not.toMatch(/NOT attempted|Nothing was sent|could not be reset|trying again/);
    });
});
