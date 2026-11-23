import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

// Runs the real command (ts-node), as `yarn scan-secrets` does, to check its exit code and that its output holds no
// value. The secret is synthetic and built at run time.
const root = path.join(__dirname, "..", "..", "..");
const SECRET = `Zz9${"Ab1".repeat(6)}`;

function runScan(...args: string[]) {
    const result = spawnSync(
        process.execPath,
        [
            path.join(root, "node_modules", "ts-node", "dist", "bin.js"),
            "-P",
            path.join(root, "src", "scripts", "tsconfig.json"),
            path.join(root, "src", "scripts", "scan_secrets.ts"),
            ...args,
        ],
        { cwd: root, encoding: "utf8" }
    );
    return { code: result.status, output: `${result.stdout}${result.stderr}` };
}

describe("scan_secrets command", () => {
    let dir: string;
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "scan-secrets-cli-"));
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    it("exits 1 on a confirmed finding and prints no value, 0 on a clean folder, 2 when it cannot scan", () => {
        fs.writeFileSync(path.join(dir, "index.js"), `a({DHIS2_AUTH:"${SECRET}"})`);
        const withSecret = runScan(dir);
        expect(withSecret.code).toBe(1);
        expect(withSecret.output).toContain("DHIS2_AUTH");
        expect(withSecret.output).not.toContain(SECRET);

        fs.writeFileSync(path.join(dir, "index.js"), "export const a = 1");
        expect(runScan(dir).code).toBe(0);

        expect(runScan(path.join(dir, "missing")).code).toBe(2);
        expect(runScan().code).toBe(2);
    }, 120_000);

    it("exits 0 for a finding listed in a reviewed allowlist and 1 once the value differs", () => {
        fs.writeFileSync(path.join(dir, "index.js"), `a({DHIS2_AUTH:"${SECRET}"})`);
        const first = runScan(dir);
        const fingerprint = /fingerprint ([0-9a-f]{8})/.exec(first.output)?.[1] ?? "";
        const allowlist = path.join(dir, "allow.json");
        fs.writeFileSync(
            allowlist,
            JSON.stringify([
                { file: "index.js", rule: "secret-variable", fingerprint, reason: "Synthetic", reviewed: "2026-11-20" },
            ])
        );
        expect(runScan(dir, "--allowlist", allowlist).code).toBe(0);

        fs.writeFileSync(path.join(dir, "index.js"), `a({DHIS2_AUTH:"${SECRET}x"})`);
        expect(runScan(dir, "--allowlist", allowlist).code).toBe(1);
    }, 120_000);
});
