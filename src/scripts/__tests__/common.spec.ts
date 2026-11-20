import { vi } from "vitest";
import http from "node:http";
import { AddressInfo } from "node:net";
import { getD2APiFromInstance } from "../../utils/d2-api";
import {
    AuthString,
    getEnvVars,
    getInstance,
    getTokenMismatchWarning,
    limitIdleReuse,
    MAX_REUSE_IDLE_MS,
} from "../common";

describe("connections", () => {
    let server: http.Server;
    let url: string;

    beforeAll(async () => {
        server = http.createServer((_request, response) => response.end("ok"));
        server.keepAliveTimeout = 10_000;
        await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
        url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    });
    afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));

    const get = (agent: http.Agent) =>
        new Promise<boolean>((resolve, reject) => {
            const request = http.get(url, { agent }, response => {
                response.resume();
                response.on("end", () => resolve(request.reusedSocket));
            });
            request.on("error", reject);
        });
    // Blocks Node as mapping a large file does: no timer or socket event runs meanwhile.
    const busyFor = (ms: number) => {
        const end = Date.now() + ms;
        while (Date.now() < end);
    };

    it("reuses a connection used moments ago", async () => {
        const agent = limitIdleReuse(new http.Agent({ keepAlive: true }), 200);
        await get(agent);
        expect(await get(agent)).toBe(true);
        agent.destroy();
    });

    it("opens a new connection when the free one sat idle too long, even while Node was busy", async () => {
        const agent = limitIdleReuse(new http.Agent({ keepAlive: true }), 200);
        await get(agent);
        await new Promise(resolve => setTimeout(resolve, 20)); // the connection is handed back to the agent
        busyFor(300);
        expect(await get(agent)).toBe(false);
        agent.destroy();
    });

    it("is what the scripts' default agents do, with a limit below DHIS2's 3.5 s", async () => {
        expect(MAX_REUSE_IDLE_MS).toBeLessThan(3500);
        await get(http.globalAgent);
        expect(await get(http.globalAgent)).toBe(true);
        await new Promise(resolve => setTimeout(resolve, 20));
        busyFor(MAX_REUSE_IDLE_MS + 100);
        expect(await get(http.globalAgent)).toBe(false);
    });
});

const tokenVars = [
    "DHIS2_TOKEN_PROD",
    "DHIS2_TOKEN_PREPROD",
    "DHIS2_TOKEN_TRAINING",
    "DHIS2_TOKEN",
    "DHIS2_AUTH",
    "REACT_APP_DHIS2_TOKEN_PROD",
    "REACT_APP_DHIS2_TOKEN_PREPROD",
    "REACT_APP_DHIS2_TOKEN_TRAINING",
    "REACT_APP_DHIS2_TOKEN",
    "REACT_APP_DHIS2_AUTH",
    "REACT_APP_DHIS2_BASE_URL",
];

describe("AuthString (--auth USERNAME:PASSWORD)", () => {
    const fakeSecret = "fake-secret-value";

    it("splits a plain pair", async () => {
        expect(await AuthString.from("user:password")).toEqual({ username: "user", password: "password" });
    });

    it("keeps every colon after the first as part of the password", async () => {
        expect(await AuthString.from("user:pass:with:colons")).toEqual({
            username: "user",
            password: "pass:with:colons",
        });
    });

    it.each([
        ["no colon", fakeSecret],
        ["empty username", `:${fakeSecret}`],
        ["empty password", "user:"],
        ["empty value", ""],
    ])("rejects %s without repeating the value in the error", async (_case, value) => {
        const error = await AuthString.from(value).then(
            () => undefined,
            (e: unknown) => e
        );

        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toBe("Invalid --auth value (expected USERNAME:PASSWORD)");
        expect((error as Error).message).not.toContain(fakeSecret);
    });
});

describe("getEnvVars", () => {
    const saved = { ...process.env };

    beforeEach(() => {
        tokenVars.forEach(name => delete process.env[name]);
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
    });

    afterEach(() => {
        process.env = { ...saved };
        vi.restoreAllMocks();
    });

    it("keeps the original order: prod, preprod, training, then the generic token", () => {
        process.env.REACT_APP_DHIS2_BASE_URL = "https://portal-uat.who.int/dhis2-indiv";
        process.env.DHIS2_TOKEN_PREPROD = "preprod-token";
        process.env.DHIS2_TOKEN = "generic-token";
        expect(getEnvVars()).toEqual({ url: process.env.REACT_APP_DHIS2_BASE_URL, token: "preprod-token" });

        process.env.REACT_APP_DHIS2_BASE_URL = "https://extranet.who.int/dhis2-indiv";
        process.env.DHIS2_TOKEN_PROD = "prod-token";
        expect(getEnvVars().token).toBe("prod-token");
    });

    it("refuses to send the prod token to any other instance", () => {
        process.env.DHIS2_TOKEN_PROD = "prod-token";
        process.env.DHIS2_TOKEN_PREPROD = "preprod-token";

        process.env.REACT_APP_DHIS2_BASE_URL = "https://portal-uat.who.int/dhis2-indiv";
        expect(() => getEnvVars()).toThrow(/Refusing to send DHIS2_TOKEN_PROD to portal-uat\.who\.int\/dhis2-indiv/);

        process.env.REACT_APP_DHIS2_BASE_URL = "https://extranet.who.int/dhis2-demo-indiv";
        expect(() => getEnvVars()).toThrow(/Refusing/);
    });

    it("only warns when the preprod token goes to another instance", () => {
        process.env.REACT_APP_DHIS2_BASE_URL = "https://extranet.who.int/dhis2-indiv";
        process.env.DHIS2_TOKEN_PREPROD = "preprod-token";
        expect(getEnvVars().token).toBe("preprod-token");
        expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/not the preprod/));
    });

    it("still reads the old REACT_APP_ names", () => {
        process.env.REACT_APP_DHIS2_BASE_URL = "https://portal-uat.who.int/dhis2-indiv";
        process.env.REACT_APP_DHIS2_TOKEN_PREPROD = "legacy-preprod-token";
        expect(getEnvVars().token).toBe("legacy-preprod-token");
    });

    it("falls back to basic auth", () => {
        process.env.REACT_APP_DHIS2_BASE_URL = "https://portal-uat.who.int/dhis2-indiv";
        process.env.DHIS2_AUTH = "user:pa:ss";
        expect(getEnvVars().auth).toEqual({ username: "user", password: "pa:ss" });
    });
});

describe("getTokenMismatchWarning", () => {
    it("says nothing when the token matches the instance", () => {
        expect(getTokenMismatchWarning("https://extranet.who.int/dhis2-indiv", "prod")).toBeUndefined();
        expect(getTokenMismatchWarning("https://EXTRANET.who.int/dhis2-indiv/api", "prod")).toBeUndefined();
        expect(getTokenMismatchWarning("https://portal-uat.who.int/dhis2-indiv/", "preprod")).toBeUndefined();
        expect(getTokenMismatchWarning("https://anything.example.org", "generic")).toBeUndefined();
    });

    it("warns when a prod or preprod token goes to another instance, including one on the same host", () => {
        expect(getTokenMismatchWarning("https://portal-uat.who.int/dhis2-indiv", "prod")).toMatch(/not the prod/);
        expect(getTokenMismatchWarning("https://extranet.who.int/dhis2-demo-indiv", "prod")).toMatch(/not the prod/);
        expect(getTokenMismatchWarning("https://extranet.who.int/dhis2-indiv", "preprod")).toMatch(/not the preprod/);
    });
});

describe("getInstance", () => {
    // A script must not hang on a request that never returns (the bulk loader on DEV, 26 Oct 2026).
    it("carries a request time limit only when a script asks for one", () => {
        const args = { url: "https://dhis2.example.org", token: "t" };
        expect(getInstance(args, { requestTimeoutMs: 600_000 }).requestTimeoutMs).toBe(600_000);
        expect(getInstance(args).requestTimeoutMs).toBeUndefined();
    });

    // Chunk loops build every request before sending them (review D1/B1, 10 Nov 2026).
    it("starts the time limit when a request is sent, not when it is built", async () => {
        const server = http.createServer((_request, response) => response.end("{}"));
        await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

        try {
            // Limit wide enough for a local reply when the whole suite runs in parallel (200 ms flaked).
            const api = getD2APiFromInstance(getInstance({ url, token: "t" }, { requestTimeoutMs: 1000 }));
            const built = api.request({ method: "get", url: "/late" });
            await new Promise(resolve => setTimeout(resolve, 1200));
            await expect(built.getData()).resolves.toEqual({});
        } finally {
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });

    it("fails a request that never returns, but not one that is only slow (the limit applies to each request)", async () => {
        const server = http.createServer((request, response) => {
            if (request.url?.includes("slow")) setTimeout(() => response.end("{}"), 300);
            // any other path: never answered
        });
        await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

        try {
            const api = getD2APiFromInstance(getInstance({ url, token: "t" }, { requestTimeoutMs: 1000 }));

            await expect(api.request({ method: "get", url: "/hung" }).getData()).rejects.toBeDefined();
            await expect(api.request({ method: "get", url: "/slow" }).getData()).resolves.toEqual({});
        } finally {
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    }, 15_000);
});
