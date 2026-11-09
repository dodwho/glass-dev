import { beforeEach, describe, expect, it, vi } from "vitest";
import { DataStoreClient } from "../../data-store/DataStoreClient";
import { Instance } from "../../entities/Instance";

const fakeApi = vi.hoisted(() => ({
    files: { upload: vi.fn() },
    post: vi.fn(),
    sharing: { search: vi.fn(), post: vi.fn() },
}));

vi.mock("../../../utils/d2-api", () => ({ getD2APiFromInstance: () => fakeApi }));

import { GlassDocumentsDefaultRepository } from "../GlassDocumentsDefaultRepository";

const response = <Data>(data: Data) => ({ getData: () => Promise.resolve(data), cancel: () => {} });

// The DataStore list glass/documents was dropped (DS-1): saving a file must not read or write any DataStore key.
describe("GlassDocumentsDefaultRepository save and saveBuffer", () => {
    const dataStoreClient = new Proxy(
        {},
        {
            get: (_target, name) => {
                throw new Error(`DataStore must not be used when saving a file: ${String(name)}`);
            },
        }
    ) as DataStoreClient;
    const repository = new GlassDocumentsDefaultRepository(dataStoreClient, new Instance({ url: "http://localhost" }));

    beforeEach(() => {
        vi.clearAllMocks();
        fakeApi.files.upload.mockReturnValue(response({ id: "doc1", fileResourceId: "fr1" }));
        fakeApi.post.mockImplementation((path: string) =>
            response(path === "/fileResources" ? { response: { fileResource: { id: "fr1" } } } : {})
        );
        fakeApi.sharing.search.mockReturnValue(
            response({
                userGroups: [
                    { id: "g1", name: "AMR-AMR data visualizer" },
                    { id: "g2", name: "AMR-AMR data capture" },
                ],
            })
        );
        fakeApi.sharing.post.mockReturnValue(response({}));
    });

    it("saveBuffer shares the new document with the module groups and returns its id", async () => {
        const id = await repository.saveBuffer(Buffer.from("a,b\n1,2\n"), "file.csv", "AMR - RIS").toPromise();

        const metadataCall = fakeApi.post.mock.calls.find(([path]) => path === "/metadata");
        expect(metadataCall?.[2]).toEqual({ documents: [{ id, name: "file.csv", url: "fr1" }] });
        expect(fakeApi.sharing.post).toHaveBeenCalledTimes(1);
        expect(fakeApi.sharing.post).toHaveBeenCalledWith(
            { id, type: "document" },
            {
                externalAccess: false,
                publicAccess: "--------",
                userGroupAccesses: [
                    { access: "r-------", id: "g1", name: "AMR-AMR data visualizer" },
                    { access: "rw------", id: "g2", name: "AMR-AMR data capture" },
                ],
            }
        );
    });

    it("save shares the uploaded document and returns its id", async () => {
        const file = new File(["a,b\n1,2\n"], "file.csv");

        // In a browser `save` uploads the File itself (id "doc1"); in Node it goes through `saveBuffer` (generated id).
        const id = await repository.save(file, "AMR - RIS").toPromise();

        expect(fakeApi.sharing.post).toHaveBeenCalledWith({ id, type: "document" }, expect.anything());
    });

    it("fails without a DataStore call when the module has no visualizer/capture group", async () => {
        fakeApi.sharing.search.mockReturnValue(response({ userGroups: [] }));

        await expect(repository.saveBuffer(Buffer.from("x"), "file.csv", "AMR - RIS").toPromise()).rejects.toBe(
            "Error getting data visualizer/capture groups for selected module"
        );
    });
});
