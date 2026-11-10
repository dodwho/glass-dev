import { loadEnvIntoProcess } from "../../../config/load-env";

describe("loadEnvIntoProcess", () => {
    const fromFile = "GLASS_TEST_LOAD_ENV_FROM_FILE";
    const fromShell = "GLASS_TEST_LOAD_ENV_FROM_SHELL";
    const readEnv = vi.fn(() => ({ [fromFile]: "file-value", [fromShell]: "file-value" }));

    beforeEach(() => {
        readEnv.mockClear();
        delete process.env[fromFile];
        process.env[fromShell] = "shell-value";
    });

    afterEach(() => {
        delete process.env[fromFile];
        delete process.env[fromShell];
    });

    it("does not read or copy the .env files in test mode", () => {
        loadEnvIntoProcess("test", readEnv);

        expect(readEnv).not.toHaveBeenCalled();
        expect(process.env[fromFile]).toBeUndefined();
        expect(process.env[fromShell]).toBe("shell-value");
    });

    it("copies the .env files for the dev server, and shell variables win", () => {
        loadEnvIntoProcess("development", readEnv);

        expect(process.env[fromFile]).toBe("file-value");
        expect(process.env[fromShell]).toBe("shell-value");
    });

    it("also copies them for a production build", () => {
        loadEnvIntoProcess("production", readEnv);

        expect(process.env[fromFile]).toBe("file-value");
    });
});
