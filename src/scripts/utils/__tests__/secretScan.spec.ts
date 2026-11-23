import fs from "fs";
import os from "os";
import path from "path";
import JSZip from "jszip";
import {
    applyAllowlist,
    fingerprint,
    formatFinding,
    parseAllowlist,
    scanFileName,
    scanTarget,
    scanText,
} from "../secretScan";

// Synthetic values only, built at run time so no secret-looking literal sits in the repository. None is a real
// credential; each has the shape of the kind it stands for.
const alnum = (seed: string, length: number) => seed.repeat(Math.ceil(length / seed.length)).slice(0, length);
const SYNTHETIC = {
    dhis2Token: `d2p_${alnum("Ab1Cd2Ef3", 32)}`,
    githubToken: `ghp_${alnum("Zy9Xw8Vu7", 36)}`,
    awsKey: `AKIA${alnum("QWERTY123456", 16)}`,
    jwt: `eyJ${alnum("hbGciOiJI", 20)}.eyJ${alnum("c3ViIjoi", 20)}.${alnum("sIgNaTuRe9", 20)}`,
    bearer: alnum("Tok3nValu3", 30),
    privateKeyHeader: `-----BEGIN ${"RSA"} PRIVATE KEY-----`,
    password: "Sup3rS3cretValue",
    urlPassword: "Pa55w0rdSynthetic",
    urlTokenUser: alnum("Us3rT0ken", 24),
    plainPassword: "orchard",
    quotePassword: "it's-Synth3tic'Value99",
};

const rulesOf = (text: string) => scanText("bundle.js", text).map(finding => finding.rule);

describe("scanText", () => {
    it.each([
        ["a DHIS2 token", `x="${SYNTHETIC.dhis2Token}"`, "dhis2-token"],
        ["a GitHub token", `token: '${SYNTHETIC.githubToken}'`, "github-token"],
        ["an AWS access key", `key=${SYNTHETIC.awsKey}`, "aws-access-key"],
        ["a JWT", `Authorization: ${SYNTHETIC.jwt}`, "jwt"],
        ["a Bearer header value", `headers:{a:"Bearer ${SYNTHETIC.bearer}"}`, "authorization-header"],
        ["a private key block", `${SYNTHETIC.privateKeyHeader}\nMIIE...`, "private-key"],
        [
            "a URL with a password",
            `u="https://admin:${SYNTHETIC.urlPassword}@portal.example.org/api"`,
            "url-with-password",
        ],
        [
            "a URL with a token as user",
            `u="https://${SYNTHETIC.urlTokenUser}@portal.example.org/api"`,
            "url-with-token-user",
        ],
        ["a secret variable with a value, JS style", `{VITE_API_TOKEN:"${SYNTHETIC.password}"}`, "secret-variable"],
        ["a secret variable with a value, env file style", `DHIS2_AUTH=${SYNTHETIC.password}`, "secret-variable"],
        [
            "a secret variable written in a source map (escaped quotes)",
            `\\"DHIS2_PROXY_TOKEN\\":\\"${SYNTHETIC.password}\\"`,
            "secret-variable",
        ],
        [
            "a URL with a password and an IPv6 host",
            `u="http://admin:${SYNTHETIC.urlPassword}@[fd00::1]:8080/api"`,
            "url-with-password",
        ],
        ["a password key in config", `{"password":"${SYNTHETIC.password}"}`, "password-literal"],
        ["a client secret key in a source map", `\\"clientSecret\\": \\"${SYNTHETIC.password}\\"`, "secret-key"],
        [
            "a plain-word password in a login config",
            `auth:{username:"admin",password:"${SYNTHETIC.plainPassword}"}`,
            "password-literal",
        ],
        [
            "a password with a space under an env-style key",
            `DB_PASSWORD='blue ${SYNTHETIC.plainPassword}'`,
            "password-literal",
        ],
        [
            "a camelCase password key in a source map",
            `\\"adminPassword\\":\\"${SYNTHETIC.plainPassword}\\"`,
            "password-literal",
        ],
        [
            "a secret variable whose value holds the other quote",
            `{VITE_DHIS2_AUTH:"${SYNTHETIC.quotePassword}"}`,
            "secret-variable",
        ],
        [
            "a secret key whose value holds the other quote",
            `{"clientSecret":"${SYNTHETIC.quotePassword}"}`,
            "secret-key",
        ],
        ["a password whose value holds the other quote", `{pwd:"${SYNTHETIC.quotePassword}"}`, "password-literal"],
    ])("finds %s", (_label, text, rule) => {
        expect(rulesOf(text)).toContain(rule);
    });

    it("does not flag public identifiers, labels, empty values and plain URLs", () => {
        const clean = [
            `{trackedEntityAttribute:"iasfoeU8veF",program:"yVFQpwmCX0D"}`, // DHIS2 uids
            `{password:"Password",label:"Enter your password"}`,
            `{DHIS2_AUTH:"",VITE_API_TOKEN:""}`,
            `"Bearer "+token`,
            `const url="https://portal-uat.who.int/dhis2-indiv/api/me"`,
            `const repo="https://github.com/org/repo.git"`,
            `{GLASS_TOKEN_TYPE:"basic",secret:"short"}`,
            `process.env.DHIS2_AUTH`,
            // command-line help text bundled into the servers (src/scripts/common.ts)
            `description:"https://[USERNAME:PASSWORD]@HOST:PORT"`,
            `description:"http[s]://[USERNAME:PASSWORD@]HOST:PORT"`,
            // values that only repeat the key, and password-related keys that are not passwords
            `{password:"<password>",newPassword:"New password",pwd:"********",passwd:"PASSWD"}`,
            `{type:"password",autoComplete:"current-password"}`,
        ].join("\n");

        expect(scanText("bundle.js", clean)).toEqual([]);
    });

    it("reports the line of a finding in a multi-line text", () => {
        const text = ["a", "b", `DHIS2_AUTH=${SYNTHETIC.password}`].join("\n");

        expect(scanText("x.env.txt", text).map(({ line }) => line)).toEqual([3]);
    });

    it("never puts a value in a finding or in its printed line", () => {
        const text = Object.values(SYNTHETIC).join("\n") + `\nDHIS2_AUTH=${SYNTHETIC.password}`;

        const findings = scanText("bundle.js", text);
        const output = JSON.stringify(findings) + findings.map(formatFinding).join("\n");

        expect(findings.length).toBeGreaterThan(5);
        for (const value of Object.values(SYNTHETIC)) expect(output).not.toContain(value);
        expect(findings.every(({ fingerprint: fp }) => /^[0-9a-f]{8}$/.test(fp))).toBe(true);
    });

    it("reports one finding for the same value repeated on one line, and one per line otherwise", () => {
        const repeated = `a="${SYNTHETIC.dhis2Token}";b="${SYNTHETIC.dhis2Token}"\nc="${SYNTHETIC.dhis2Token}"`;

        expect(scanText("bundle.js", repeated).map(({ line }) => line)).toEqual([1, 2]);
    });

    it("fingerprints the value, so the same value always gives the same fingerprint", () => {
        const [first] = scanText("a.js", `x="${SYNTHETIC.dhis2Token}"`);
        const [second] = scanText("b.js", `other("${SYNTHETIC.dhis2Token}")`);

        expect(first?.fingerprint).toBe(fingerprint(SYNTHETIC.dhis2Token));
        expect(second?.fingerprint).toBe(first?.fingerprint);
    });
});

describe("scanFileName", () => {
    it.each([".env", ".env.local", ".env.preprod", ".npmrc", "id_rsa", "server.pem", "store.p12", "credentials.json"])(
        "flags %s",
        name => {
            expect(scanFileName(`app/${name}`)).toHaveLength(1);
        }
    );

    it.each(["index.js", "environment.js", "manifest.webapp", "monkey.ts", "env.json"])("does not flag %s", name => {
        expect(scanFileName(`app/${name}`)).toEqual([]);
    });
});

describe("scanTarget", () => {
    let dir: string;
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "secret-scan-"));
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    it("finds a secret in a nested file of a folder and an accidental .env file, and counts the files", async () => {
        fs.mkdirSync(path.join(dir, "assets"));
        fs.writeFileSync(path.join(dir, "assets", "index.js"), `a({DHIS2_PROXY_TOKEN:"${SYNTHETIC.password}"})`);
        fs.writeFileSync(path.join(dir, ".env"), "ANYTHING=1");
        fs.writeFileSync(path.join(dir, "index.html"), "<html></html>");

        const result = await scanTarget(dir);

        expect(result.filesScanned).toBe(3);
        expect(result.findings.map(({ file, rule }) => [file, rule]).sort()).toEqual([
            [".env", "env-file"],
            ["assets/index.js", "secret-variable"],
        ]);
    });

    it("finds a secret in a source map", async () => {
        fs.writeFileSync(
            path.join(dir, "main.js.map"),
            JSON.stringify({ version: 3, sourcesContent: [`const a = {"password":"${SYNTHETIC.password}"}`] })
        );

        expect((await scanTarget(dir)).findings.map(({ rule }) => rule)).toEqual(["password-literal"]);
    });

    it("scans text files of any extension (.po translations, .svg) and checks binary files by name only", async () => {
        fs.writeFileSync(path.join(dir, "en.po"), `msgid "x"\nmsgstr "DHIS2_AUTH=${SYNTHETIC.password}"`);
        fs.writeFileSync(path.join(dir, "logo.svg"), `<svg><!-- ${SYNTHETIC.dhis2Token} --></svg>`);
        const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
        fs.writeFileSync(path.join(dir, "logo.png"), Buffer.concat([pngHeader, Buffer.from(SYNTHETIC.githubToken)]));

        const result = await scanTarget(dir);

        expect(result.filesScanned).toBe(3);
        expect(result.findings.map(({ file, rule }) => `${file} ${rule}`).sort()).toEqual([
            "en.po secret-variable",
            "logo.svg dhis2-token",
        ]);
    });

    it("fails, rather than skipping, a text file too large to scan", async () => {
        fs.writeFileSync(path.join(dir, "huge.js"), Buffer.alloc(50 * 1024 * 1024 + 1, 0x61));

        await expect(scanTarget(dir)).rejects.toThrow("not scanned: huge.js");
    });

    const zipOf = async (files: Record<string, string | Buffer>) => {
        const zip = new JSZip();
        Object.entries(files).forEach(([name, content]) => zip.file(name, content));
        return zip.generateAsync({ type: "nodebuffer" });
    };

    it("opens a zip inside a zip, in a zip target and in a folder", async () => {
        const inner = await zipOf({ "app/index.js": `x="${SYNTHETIC.githubToken}"` });
        fs.writeFileSync(path.join(dir, "outer.zip"), await zipOf({ "release/inner.zip": inner, "a.js": "1" }));

        const fromZip = await scanTarget(path.join(dir, "outer.zip"));
        expect(fromZip.filesScanned).toBe(3);
        expect(fromZip.findings.map(({ file, rule }) => `${file} ${rule}`)).toEqual([
            "release/inner.zip!/app/index.js github-token",
        ]);

        fs.writeFileSync(path.join(dir, "inner.zip"), inner);
        fs.rmSync(path.join(dir, "outer.zip"));
        expect((await scanTarget(dir)).findings.map(({ file }) => file)).toEqual(["inner.zip!/app/index.js"]);
    });

    it("scans zips nested three levels deep and fails, rather than skipping, a deeper one", async () => {
        const level3 = await zipOf({ "a.js": `x="${SYNTHETIC.githubToken}"` });
        const level2 = await zipOf({ "l3.zip": level3 });
        fs.writeFileSync(path.join(dir, "l1.zip"), await zipOf({ "l2.zip": level2 }));
        expect((await scanTarget(path.join(dir, "l1.zip"))).findings.map(({ file }) => file)).toEqual([
            "l2.zip!/l3.zip!/a.js",
        ]);

        fs.writeFileSync(
            path.join(dir, "l0.zip"),
            await zipOf({ "l1.zip": fs.readFileSync(path.join(dir, "l1.zip")) })
        );
        await expect(scanTarget(path.join(dir, "l0.zip"))).rejects.toThrow("nested more than 3 levels");
    });

    it("fails, rather than reporting clean, on a .zip entry that is not a zip", async () => {
        fs.writeFileSync(path.join(dir, "fake.zip"), "not a zip");

        await expect(scanTarget(dir)).rejects.toThrow();
    });

    it("scans the entries of a zip, including a private key and a .env entry", async () => {
        const zip = new JSZip();
        zip.file("app/index.js", `x="${SYNTHETIC.githubToken}"`);
        zip.file("app/keys/server.txt", `${SYNTHETIC.privateKeyHeader}\nMIIE`);
        zip.file("app/.env.local", "A=1");
        zip.file("app/clean.js", "console.warn('hi')");
        const zipPath = path.join(dir, "bundle.zip");
        fs.writeFileSync(zipPath, await zip.generateAsync({ type: "nodebuffer" }));

        const result = await scanTarget(zipPath);

        expect(result.filesScanned).toBe(4);
        expect(result.findings.map(({ file, rule }) => `${file} ${rule}`).sort()).toEqual([
            "app/.env.local env-file",
            "app/index.js github-token",
            "app/keys/server.txt private-key",
        ]);
    });

    it("reports a clean folder as clean", async () => {
        fs.writeFileSync(path.join(dir, "index.js"), "export const a = 1");

        expect((await scanTarget(dir)).findings).toEqual([]);
    });

    it("fails, rather than reporting clean, when the target is missing or holds no file", async () => {
        await expect(scanTarget(path.join(dir, "missing"))).rejects.toThrow("not found");
        await expect(scanTarget(dir)).rejects.toThrow("no file");
    });
});

describe("allowlist", () => {
    const findings = scanText("assets/index.js", `a="${SYNTHETIC.dhis2Token}";b="${SYNTHETIC.githubToken}"`);
    const entry = (overrides: Record<string, string> = {}) => ({
        file: "assets/index.js",
        rule: "dhis2-token",
        fingerprint: fingerprint(SYNTHETIC.dhis2Token),
        reason: "Synthetic fixture reviewed for the test",
        reviewed: "2026-11-20",
        ...overrides,
    });

    it("allows exactly the reviewed finding and still confirms the other one", () => {
        const { confirmed, allowed, stale } = applyAllowlist(findings, parseAllowlist(JSON.stringify([entry()])));

        expect(allowed.map(({ rule }) => rule)).toEqual(["dhis2-token"]);
        expect(confirmed.map(({ rule }) => rule)).toEqual(["github-token"]);
        expect(stale).toEqual([]);
    });

    it.each([
        ["another file", { file: "assets/other.js" }],
        ["another rule", { rule: "jwt" }],
        ["another value", { fingerprint: fingerprint("a different value") }],
    ])("does not allow a finding when the entry names %s", (_label, overrides) => {
        const { confirmed, stale } = applyAllowlist(findings, parseAllowlist(JSON.stringify([entry(overrides)])));

        expect(confirmed).toHaveLength(2);
        expect(stale).toHaveLength(1);
    });

    it.each([
        ["no reason", { reason: "" }],
        ["no review date", { reviewed: "" }],
        ["a malformed date", { reviewed: "yesterday" }],
        ["a wildcard file", { file: "assets/*.js" }],
        ["a fingerprint that is not 8 hex characters", { fingerprint: "*" }],
    ])("refuses an entry with %s", (_label, overrides) => {
        expect(() => parseAllowlist(JSON.stringify([entry(overrides)]))).toThrow();
    });

    it("matches a file whose name carries a build hash, whatever the hash of this build", () => {
        const chunk = scanText("static/js/2.29b01d92.chunk.js", `x="${SYNTHETIC.dhis2Token}"`);
        const entries = parseAllowlist(JSON.stringify([entry({ file: "static/js/2.f7156c9d.chunk.js" })]));

        expect(applyAllowlist(chunk, entries).confirmed).toEqual([]);
        expect(
            applyAllowlist(scanText("static/js/3.29b01d92.chunk.js", `x="${SYNTHETIC.dhis2Token}"`), entries).confirmed
        ).toHaveLength(1);
    });

    it("accepts an empty list and refuses a non-list", () => {
        expect(parseAllowlist("[]")).toEqual([]);
        expect(() => parseAllowlist("{}")).toThrow("array");
    });
});
