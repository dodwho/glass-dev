import { beforeEach, describe, expect, it, vi } from "vitest";
import { Future } from "../../../domain/entities/Future";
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
const group = (id: string) => ({ id, name: `group ${id}` });

// DS-1: the DataStore list glass/documents is gone, so saving a file must read nothing but the module's groups.
// WP2-21: those groups come from glass/modules, never from a group-name search.
describe("GlassDocumentsDefaultRepository save and saveBuffer", () => {
    const modules = [
        {
            name: "AMR - Individual",
            userGroups: {
                readAccess: [group("admin"), group("visualizer")],
                captureAccess: [group("admin"), group("capture")],
            },
        },
        { name: "AMR - No groups", userGroups: { readAccess: [], captureAccess: [] } },
    ];
    const getObjectCollectionByProp = vi.fn((key: string, prop: string, value: unknown) => {
        const found = key === "modules" && modules.find(module => module[prop as "name"] === value);
        return found ? Future.success(found) : Future.error(`Object with prop ${prop}=${value} not found`);
    });
    const dataStoreClient = new Proxy(
        { getObjectCollectionByProp },
        {
            get: (target, name) => {
                if (name in target) return target[name as keyof typeof target];
                throw new Error(`Only the module groups may be read from the DataStore: ${String(name)}`);
            },
        }
    ) as unknown as DataStoreClient;
    const repository = new GlassDocumentsDefaultRepository(dataStoreClient, new Instance({ url: "http://localhost" }));

    beforeEach(() => {
        vi.clearAllMocks();
        fakeApi.files.upload.mockReturnValue(response({ id: "doc1", fileResourceId: "fr1" }));
        fakeApi.post.mockImplementation((path: string) =>
            response(path === "/fileResources" ? { response: { fileResource: { id: "fr1" } } } : {})
        );
        fakeApi.sharing.post.mockReturnValue(response({}));
    });

    it("saveBuffer shares the new document with the module's groups: write for capture, read for the rest", async () => {
        const id = await repository.saveBuffer(Buffer.from("a,b\n1,2\n"), "file.csv", "AMR - Individual").toPromise();

        const metadataCall = fakeApi.post.mock.calls.find(([path]) => path === "/metadata");
        expect(metadataCall?.[2]).toEqual({ documents: [{ id, name: "file.csv", url: "fr1" }] });
        expect(getObjectCollectionByProp).toHaveBeenCalledWith("modules", "name", "AMR - Individual");
        expect(fakeApi.sharing.search).not.toHaveBeenCalled();
        expect(fakeApi.sharing.post).toHaveBeenCalledTimes(1);
        expect(fakeApi.sharing.post).toHaveBeenCalledWith(
            { id, type: "document" },
            {
                externalAccess: false,
                publicAccess: "--------",
                // "admin" is in both lists and gets the stronger access, once.
                userGroupAccesses: [
                    { id: "admin", name: "group admin", access: "rw------" },
                    { id: "visualizer", name: "group visualizer", access: "r-------" },
                    { id: "capture", name: "group capture", access: "rw------" },
                ],
            }
        );
    });

    it("save shares the uploaded document the same way", async () => {
        const file = new File(["a,b\n1,2\n"], "file.csv");

        // In a browser `save` uploads the File itself (id "doc1"); in Node it goes through `saveBuffer` (generated id).
        const id = await repository.save(file, "AMR - Individual").toPromise();

        expect(fakeApi.sharing.search).not.toHaveBeenCalled();
        expect(fakeApi.sharing.post).toHaveBeenCalledWith({ id, type: "document" }, expect.anything());
    });

    it.each([["AMR - No groups"], ["AMR - Unknown"]])(
        "refuses a file of module %s before anything is uploaded or shared",
        async moduleName => {
            await expect(repository.saveBuffer(Buffer.from("x"), "file.csv", moduleName).toPromise()).rejects.toContain(
                moduleName
            );
            await expect(repository.save(new File(["x"], "file.csv"), moduleName).toPromise()).rejects.toContain(
                moduleName
            );

            expect(fakeApi.post).not.toHaveBeenCalled();
            expect(fakeApi.files.upload).not.toHaveBeenCalled();
            expect(fakeApi.sharing.post).not.toHaveBeenCalled();
        }
    );
});
