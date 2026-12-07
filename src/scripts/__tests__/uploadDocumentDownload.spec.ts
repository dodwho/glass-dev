// @vitest-environment node
// The upload server's bundle uses node-fetch. Under the default jsdom environment cross-fetch loads its browser build,
// which rejects a truncated body at once and so hides the defect these tests guard against.
import { vi } from "vitest";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { AddressInfo } from "node:net";
import { GlassDocumentsDefaultRepository } from "../../data/repositories/GlassDocumentsDefaultRepository";
import { DataStoreClient } from "../../data/data-store/DataStoreClient";
import { Future } from "../../domain/entities/Future";
import { getInstance, getUploadDocumentsInstance, UPLOAD_DOCUMENT_TIMEOUT_MS } from "../common";

// An upload document cut short while Content-Length is set never settles in node-fetch (download-hang investigation,
// 1 Dec 2026): the upload server then leaves the upload UPLOADING. The limit below is a TOTAL time per request, not an
// idle time: a download that keeps sending but takes longer than the limit is cut as well.
const LIMIT_MS = 1000;
const SIZE = 1_000_000;

describe("upload server: document download limit", () => {
    let server: http.Server;
    let url: string;

    beforeAll(async () => {
        server = http.createServer((request, response) => {
            // Saving a list: the file resource answers at once, the document's metadata only after the limit
            if (request.url?.includes("/fileResources")) {
                response.writeHead(200, { "Content-Type": "application/json" });
                return void response.end(JSON.stringify({ response: { fileResource: { id: "fileRes0001" } } }));
            }
            if (request.url?.includes("/metadata")) {
                return void setTimeout(() => {
                    response.writeHead(200, { "Content-Type": "application/json" });
                    response.end(JSON.stringify({ status: "OK" }));
                }, LIMIT_MS + 500);
            }
            if (request.url?.includes("/sharing")) {
                response.writeHead(200, { "Content-Type": "application/json" });
                return void response.end(JSON.stringify({ status: "OK" }));
            }
            const id = /\/documents\/([^/]+)\/data/.exec(request.url ?? "")?.[1];
            const body = Buffer.alloc(SIZE, 65);
            switch (id) {
                case "ok":
                    response.writeHead(200, { "Content-Length": SIZE });
                    return void response.end(body);
                case "http500":
                    response.writeHead(500, { "Content-Type": "text/plain" });
                    return void response.end("boom");
                case "trunc-reset": // Content-Length promises 2 MB, 1 MB sent, connection reset
                    response.writeHead(200, { "Content-Length": 2 * SIZE });
                    return void response.write(body, () => request.socket.destroy());
                case "trunc-fin": // same, clean close
                    response.writeHead(200, { "Content-Length": 2 * SIZE });
                    return void response.write(body, () => request.socket.end());
                case "stall-body": // headers and 1 MB, then silence with the connection open
                    response.writeHead(200, { "Content-Length": 2 * SIZE });
                    return void response.write(body);
                case "never-answered":
                    return;
                case "steady-fast": // keeps sending, 5 x 150 ms = 0.75 s, inside the limit
                case "steady-long": // keeps sending, 6 x 300 ms = 1.8 s, longer than the limit
                    return void sendSteadily(response, id === "steady-fast" ? 5 : 6, id === "steady-fast" ? 150 : 300);
                default:
                    response.writeHead(404);
                    return void response.end();
            }
        });
        await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
        url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterAll(async () => {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    });

    beforeEach(() => {
        vi.spyOn(console, "error").mockImplementation(() => undefined);
    });
    afterEach(() => vi.restoreAllMocks());

    // Wired as the upload server does: the limit is on the download instance only
    const repositoryWithLimit = (limitMs = LIMIT_MS) => {
        const instance = getInstance({ url, token: "t" });
        const downloadInstance = getUploadDocumentsInstance({ url, token: "t" }, limitMs);
        return new GlassDocumentsDefaultRepository(new DataStoreClient(instance), instance, downloadInstance);
    };

    const download = async (id: string, limitMs = LIMIT_MS) => {
        const repository = repositoryWithLimit(limitMs);
        const startedAt = Date.now();
        const result = await repository.download(id).runAsync();
        return { ...result, ms: Date.now() - startedAt };
    };

    it("lets a normal download through", async () => {
        const { data, error } = await download("ok");
        expect(error).toBeUndefined();
        expect(data?.size).toBe(SIZE);
    });

    it("lets a download that keeps progressing finish while it is inside the limit", async () => {
        const { data, error } = await download("steady-fast", 3000);
        expect(error).toBeUndefined();
        expect(data?.size).toBe(5 * 100_000);
    });

    it("is a total limit, not an idle limit: a download that keeps progressing is cut when it runs past the limit", async () => {
        const { data, error, ms } = await download("steady-long");
        expect(data).toBeUndefined();
        expect(error).toBeDefined();
        expect(ms).toBeLessThan(LIMIT_MS + 1500);
    });

    it("keeps the server's own error for an HTTP failure, before the limit", async () => {
        const { error, ms } = await download("http500");
        expect(error).toMatch(/boom|Internal Server Error/i);
        expect(ms).toBeLessThan(LIMIT_MS);
    });

    it.each(["trunc-reset", "trunc-fin", "stall-body", "never-answered"])(
        "fails %s at the limit instead of never settling",
        async id => {
            const { data, error, ms } = await download(id);
            expect(data).toBeUndefined();
            expect(typeof error).toBe("string");
            expect(ms).toBeGreaterThanOrEqual(LIMIT_MS - 100);
            expect(ms).toBeLessThan(LIMIT_MS + 1500);
        },
        10_000
    );

    it("leaves no timer behind after a successful or a failed download", async () => {
        const timers = () => process.getActiveResourcesInfo().filter(name => name === "Timeout").length;
        const before = timers();
        await download("ok", 30_000);
        await new Promise(resolve => setImmediate(resolve));
        expect(timers()).toBeLessThanOrEqual(before);

        await download("trunc-reset");
        await new Promise(resolve => setImmediate(resolve));
        expect(timers()).toBeLessThanOrEqual(before);
    });

    it("does not cut the saving of an id list, whose last request answers after the download limit", async () => {
        vi.spyOn(DataStoreClient.prototype, "getObjectCollectionByProp").mockReturnValue(
            Future.success({ userGroups: { readAccess: [{ id: "group000001", name: "Readers" }] } }) as never
        );
        const startedAt = Date.now();

        const { data, error } = await repositoryWithLimit()
            .saveBuffer(Buffer.from('["id000000001"]'), "list.json", "AMR - Individual")
            .runAsync();

        expect(error).toBeUndefined();
        expect(typeof data).toBe("string");
        expect(Date.now() - startedAt).toBeGreaterThan(LIMIT_MS);
    }, 10_000);

    it("carries a limit only on the documents instance, and no limit on the instance every other repository uses", () => {
        const args = { url: "https://dhis2.example.org", token: "t" };
        expect(getUploadDocumentsInstance(args).requestTimeoutMs).toBe(UPLOAD_DOCUMENT_TIMEOUT_MS);
        expect(UPLOAD_DOCUMENT_TIMEOUT_MS).toBeGreaterThan(0);
        expect(getInstance(args).requestTimeoutMs).toBeUndefined();
    });

    // cliAsyncUploads runs main() when imported, so its wiring is checked in its source: a limit on the shared
    // instance would reach the Tracker import requests, and a client limit that fires while DHIS2 goes on importing
    // leaves an import with an unknown outcome (B-15).
    it("gives the limited instance to the documents repository and nothing else", () => {
        const source = fs.readFileSync(path.join(__dirname, "..", "cliAsyncUploads.ts"), "utf8");
        expect(source).toMatch(/const instance = getInstance\(envVars\);/);
        expect(source).toMatch(
            /new GlassDocumentsDefaultRepository\(\s*dataStoreClient,\s*instance,\s*documentsInstance\s*\)/
        );
        expect(source).toMatch(/new TrackerDefaultRepository\(instance\)/);
        expect(source.match(/documentsInstance/g)).toHaveLength(2);
        expect(source.match(/getUploadDocumentsInstance\(/g)).toHaveLength(1);
        expect(source).not.toMatch(/requestTimeoutMs/);
    });
});

function sendSteadily(response: http.ServerResponse, chunks: number, everyMs: number): void {
    response.writeHead(200, { "Content-Length": chunks * 100_000 });
    let sent = 0;
    const timer = setInterval(() => {
        response.write(Buffer.alloc(100_000, 65));
        if (++sent === chunks) {
            clearInterval(timer);
            response.end();
        }
    }, everyMs);
    response.on("close", () => clearInterval(timer));
}
