import { vi } from "vitest";
import { AsyncUploadProgress } from "../../../domain/entities/AsyncUploadProgress";
import { D2Api } from "../../../types/d2-api";
import { AsyncUploadProgressDataStoreRepository } from "../AsyncUploadProgressDataStoreRepository";

function response<T>(data: T) {
    return { getData: () => Promise.resolve(data), cancel: () => undefined };
}

type KeyMetadata = { id: string; createdBy?: { username: string }; lastUpdatedBy?: { username: string } };

/** A DataStore namespace that remembers which keys exist, with the calls made to it in order. */
function setup(existing: Record<string, KeyMetadata> = {}, options: { sharingFails?: boolean } = {}) {
    const keys = new Map(Object.entries(existing));
    const calls: string[] = [];
    const dataStore = {
        getMetadata: vi.fn((key: string) => {
            calls.push(`getMetadata ${key}`);
            return response(keys.get(key));
        }),
        save: vi.fn((key: string) => {
            calls.push(`save ${key}`);
            if (!keys.has(key)) keys.set(key, { id: `id-${key}`, createdBy: { username: "server.account" } });
            return response(undefined);
        }),
        get: vi.fn(() => response(undefined)),
        getKeys: vi.fn(() => response([])),
        delete: vi.fn(() => response(true)),
    };
    const sharingPost = vi.fn((_params: { type: string; id: string }, _body: object) => {
        calls.push("sharing");
        return options.sharingFails
            ? {
                  getData: () => Promise.reject(Object.assign(new Error("HTTP 500"), { response: { status: 500 } })),
                  cancel: () => undefined,
              }
            : response(undefined);
    });
    const me = vi.fn((_url: string, _params: object) => response({ username: "server.account" }));
    const api = { dataStore: () => dataStore, sharing: { post: sharingPost }, get: me } as unknown as D2Api;

    return { repository: new AsyncUploadProgressDataStoreRepository(api), dataStore, sharingPost, me, calls };
}

const progress: AsyncUploadProgress = {
    uploadId: "upload00001",
    runId: "run00000001",
    orgUnit: "countryOu01",
    trackedEntityType: "CcgnfemKr5U",
    state: "IN_PROGRESS",
    heartbeatAt: new Date(0).toISOString(),
    savedIdChunks: 2,
};

describe("AsyncUploadProgressDataStoreRepository", () => {
    beforeEach(() => vi.spyOn(console, "error").mockImplementation(() => {}));
    afterEach(() => vi.restoreAllMocks());

    describe("sharing of the keys it creates", () => {
        it("makes a new progress key private to its owner, straight after creating it", async () => {
            const { repository, sharingPost, calls } = setup();

            const { error } = await repository.save(progress).runAsync();

            expect(error).toBeUndefined();
            expect(sharingPost).toHaveBeenCalledTimes(1);
            expect(sharingPost).toHaveBeenCalledWith(
                { type: "dataStore", id: "id-upload00001" },
                { publicAccess: "--------", externalAccess: false, userAccesses: [], userGroupAccesses: [] }
            );
            expect(calls.indexOf("save upload00001")).toBeLessThan(calls.indexOf("sharing"));
        });

        it("does the same for a new id list key", async () => {
            const { repository, sharingPost } = setup();

            const { error } = await repository.saveTrackedEntityIds("upload00001", 0, ["a0000000001"]).runAsync();

            expect(error).toBeUndefined();
            expect(sharingPost).toHaveBeenCalledWith(
                { type: "dataStore", id: "id-upload00001-ids-0" },
                expect.objectContaining({ publicAccess: "--------" })
            );
        });

        it("leaves the sharing of a key that already exists alone", async () => {
            const { repository, sharingPost } = setup({ upload00001: { id: "id-upload00001" } });

            const { error } = await repository.save(progress).runAsync();

            expect(error).toBeUndefined();
            expect(sharingPost).not.toHaveBeenCalled();
        });

        it("logs a warning and carries on when the key cannot be locked", async () => {
            const { repository, sharingPost } = setup({}, { sharingFails: true });
            const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

            const saved = await repository.save(progress).runAsync();
            const next = await repository.saveTrackedEntityIds("upload00001", 0, ["a0000000001"]).runAsync();

            expect(saved.error).toBeUndefined();
            expect(next.error).toBeUndefined();
            expect(sharingPost).toHaveBeenCalledTimes(2);
            expect(warn).toHaveBeenCalledTimes(2);
            const message = String(warn.mock.calls[0]?.[0]);
            expect(message).toContain("upload00001");
            expect(message).toContain("glass-async-upload-progress");
            expect(message).toContain("status=500");
        });

        it("logs no warning when the key is locked", async () => {
            const { repository } = setup();
            const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

            await repository.save(progress).runAsync();

            expect(warn).not.toHaveBeenCalled();
        });
    });

    describe("current account", () => {
        it("asks GET /me once and remembers the answer", async () => {
            const { repository, me } = setup();

            const first = await repository.getCurrentUsername().runAsync();
            const second = await repository.getCurrentUsername().runAsync();

            expect(first.data).toBe("server.account");
            expect(second.data).toBe("server.account");
            expect(me).toHaveBeenCalledTimes(1);
            expect(me).toHaveBeenCalledWith("/me", { fields: "username" });
        });
    });

    describe("who wrote the keys", () => {
        it("answers for the progress key and every id list key, from the key's metaData", async () => {
            const { repository, dataStore } = setup({
                upload00001: { id: "a", createdBy: { username: "server.account" } },
                "upload00001-ids-0": {
                    id: "b",
                    createdBy: { username: "server.account" },
                    lastUpdatedBy: { username: "country.user" },
                },
                "upload00001-ids-1": { id: "c", createdBy: { username: "server.account" } },
            });

            const { data, error } = await repository.getKeyWriters(progress).runAsync();

            expect(error).toBeUndefined();
            expect(data).toEqual([
                { createdBy: "server.account", lastUpdatedBy: undefined },
                { createdBy: "server.account", lastUpdatedBy: "country.user" },
                { createdBy: "server.account", lastUpdatedBy: undefined },
            ]);
            expect(dataStore.getMetadata).toHaveBeenCalledTimes(3);
        });

        it("answers nobody for a key that is not there, so the caller can refuse it", async () => {
            const { repository } = setup({ upload00001: { id: "a", createdBy: { username: "server.account" } } });

            const { data } = await repository.getKeyWriters(progress).runAsync();

            expect(data?.[1]).toEqual({ createdBy: undefined, lastUpdatedBy: undefined });
        });
    });

    describe("reading records (B-17)", () => {
        function withStored(values: Record<string, unknown>) {
            const built = setup();
            built.dataStore.getKeys.mockImplementation(() => response(Object.keys(values)) as never);
            built.dataStore.get.mockImplementation(((key: string) =>
                key in values && values[key] instanceof Error
                    ? { getData: () => Promise.reject(values[key]), cancel: () => undefined }
                    : response(values[key])) as never);
            return built;
        }

        it("get returns a valid record and undefined for a missing key", async () => {
            const { repository } = withStored({ [progress.uploadId]: progress });

            await expect(repository.get(progress.uploadId).toPromise()).resolves.toEqual(progress);
            await expect(repository.get("missingUp01").toPromise()).resolves.toBeUndefined();
        });

        it("get fails, never answers 'no record', for a stored value that is not a valid record", async () => {
            const { repository } = withStored({ [progress.uploadId]: { ...progress, state: "DONE" } });

            const { error } = await repository.get(progress.uploadId).runAsync();

            expect(error).toBe('The progress record of upload upload00001 cannot be used: unknown state "DONE"');
        });

        it("getAll returns a bad or unreadable key as UNKNOWN beside the good ones, instead of failing them all", async () => {
            const good = { ...progress, uploadId: "goodUpload1" };
            const { repository } = withStored({
                goodUpload1: good,
                "goodUpload1-ids-0": ["te1"],
                badUpload01: { ...good, uploadId: "badUpload01", heartbeatAt: "yesterday" },
                downUpload1: new Error("HTTP 500"),
            });

            const all = await repository.getAll().toPromise();

            expect(all).toEqual([
                good,
                {
                    uploadId: "badUpload01",
                    state: "UNKNOWN",
                    problem:
                        'The progress record of upload badUpload01 cannot be used: heartbeatAt "yesterday" is not a date',
                },
                { uploadId: "downUpload1", state: "UNKNOWN", problem: expect.stringContaining("HTTP 500") },
            ]);
        });
    });
});
