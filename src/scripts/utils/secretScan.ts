/*
Secret scan for build artifacts (B-24). Pure logic: no .env reads, no network, no DHIS2.

What it looks for in a built folder or zip (web build, server bundles, d2-reports builds):
  token        a DHIS2 personal access token, a GitHub / AWS / Slack token, a JWT, a Bearer or Basic header value
  password     a password, secret, token, API key or auth variable with a value (env-style name or a config key); a
               password key (password, passwd, pwd, DB_PASSWORD, adminPassword...) with any quoted value, plain words too
  private-key  a PEM private key block
  url          a URL with a password in it (user:pass@host) or a token as its user name
  file         a file that should never ship: .env*, .npmrc, .netrc, SSH keys, *.pem, *.p12, *.pfx, *.key, ...

Text files are scanned whatever their kind (js, json, source maps, html, config, .po translations), so a secret-like
value in a source map or a config file is found too. A file is text when its extension is a known text one or its
first 8000 bytes hold no NUL byte. Binary files (images, fonts) are checked by name only. Zips inside zips are opened,
up to MAX_ZIP_DEPTH levels; a deeper one fails the scan rather than being skipped.

Redaction: a finding carries the file, line, rule, the name of the variable or key when the rule has one, and an
8-hex fingerprint (sha256 of the value). It never carries the value or the text around it.

Allowlist: only specific, reviewed entries, each naming the file, the rule, the fingerprint of the exact value, a reason
and the review date. An entry that matches nothing is reported as stale. A broad entry cannot be written: no wildcards;
the only latitude is that a content hash in a file name (static/js/2.29b01d92.chunk.js) is ignored when matching.
*/

import crypto from "crypto";
import fs from "fs";
import path from "path";
import JSZip from "jszip";

export type SecretCategory = "token" | "password" | "private-key" | "url" | "file";

export type Finding = {
    file: string;
    line: number;
    rule: string;
    category: SecretCategory;
    name?: string;
    fingerprint: string;
};

export type AllowlistEntry = { file: string; rule: string; fingerprint: string; reason: string; reviewed: string };

export type ScanResult = { target: string; filesScanned: number; findings: Finding[] };

type ValueRule = {
    rule: string;
    category: SecretCategory;
    regex: RegExp;
    /** Index of the capture group holding the secret value (0: the whole match). */
    valueGroup: number;
    /** For a rule whose value is in one of two groups. */
    pickValue?: (match: RegExpMatchArray) => string;
    /** Index of the capture group holding a variable or key name that is safe to print. */
    nameGroup?: number;
    accept?: (match: RegExpMatchArray) => boolean;
};

const SECRET_WORDS = "TOKEN|AUTH|PASSWORD|PASSWD|SECRET|API_?KEY|PRIVATE_?KEY";
// In a source map or a JSON string, a quote is written \" : accept an optional backslash around quotes.
const Q = `\\\\?["']`;
/** One character of a quoted value: anything but the opening quote (capture group `quote`), a backslash or a line
 *  end, so a password holding the other quote (it's) is found whole. */
const quotedChar = (quote: number) => `(?:(?!\\${quote})[^\\\\\\n])`;

/** A value that looks generated: long enough, with a letter and a digit. Plain words and labels do not. */
const looksGenerated = (value: string) => value.length >= 12 && /[A-Za-z]/.test(value) && /\d/.test(value);

const valueRules: ValueRule[] = [
    { rule: "dhis2-token", category: "token", regex: /\bd2p(?:at)?_[A-Za-z0-9]{20,}/g, valueGroup: 0 },
    {
        rule: "github-token",
        category: "token",
        regex: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})/g,
        valueGroup: 0,
    },
    { rule: "aws-access-key", category: "token", regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, valueGroup: 0 },
    { rule: "slack-token", category: "token", regex: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, valueGroup: 0 },
    {
        rule: "jwt",
        category: "token",
        regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
        valueGroup: 0,
    },
    {
        rule: "authorization-header",
        category: "token",
        regex: /\b(?:Bearer|Basic)\s+([A-Za-z0-9+/=._~-]{20,})/g,
        valueGroup: 1,
        accept: match => looksGenerated(match[1] ?? ""),
    },
    {
        rule: "private-key",
        category: "private-key",
        regex: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----/g,
        valueGroup: 0,
    },
    {
        // A URL's user and password cannot hold "[" or "]" (RFC 3986), so help text such as
        // "https://[USERNAME:PASSWORD]@HOST:PORT" is not a credential. An IPv6 host ("@[fd00::1]") still matches.
        rule: "url-with-password",
        category: "url",
        regex: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/?#:@"'`\\[\]]+:([^\s/?#@"'`\\[\]]+)@[^\s/"'`\\]+/gi,
        valueGroup: 1,
    },
    {
        rule: "url-with-token-user",
        category: "url",
        regex: /\bhttps?:\/\/([A-Za-z0-9_-]{20,})@[^\s/"'`\\]+/gi,
        valueGroup: 1,
    },
    {
        // The variable names the build tool copies into bundles (VITE_, REACT_APP_) and the project's own (DHIS2_):
        // any value counts. Other env-style names count when the value looks generated.
        rule: "secret-variable",
        category: "password",
        regex: new RegExp(
            `\\b((?:VITE_|REACT_APP_|DHIS2_)?[A-Z][A-Z0-9_]*(?:${SECRET_WORDS})[A-Z0-9_]*)${Q}?\\s*[:=]\\s*` +
                `(?:\\\\?(["'])(${quotedChar(2)}+)\\\\?\\2|([^\\s"'#\\\\][^\\s#"'\\\\]{5,}))`,
            "g"
        ),
        valueGroup: 3,
        pickValue: match => match[3] ?? match[4] ?? "",
        nameGroup: 1,
        accept: match => {
            const value = match[3] ?? match[4] ?? "";
            if (!value) return false;
            return /^(?:VITE_|REACT_APP_|DHIS2_)/.test(match[1] ?? "") || looksGenerated(value);
        },
    },
    {
        rule: "secret-key",
        category: "password",
        regex: new RegExp(
            `${Q}?\\b(secret|client_?secret|api_?key|access_?token|auth_?token|private_?key)${Q}?\\s*[:=]\\s*\\\\?(["'])((?:(?!\\2)[^\\\\\\s]){12,})\\\\?\\2`,
            "gi"
        ),
        valueGroup: 3,
        nameGroup: 1,
        accept: match => looksGenerated(match[3] ?? ""),
    },
    {
        // People choose passwords, so a plain word counts: any quoted value of 4+ characters under a password key.
        // Not a value that only repeats the key ("Password", "<password>", "********", newPassword: "New password").
        rule: "password-literal",
        category: "password",
        regex: new RegExp(
            `${Q}?\\b([A-Za-z0-9_]*(password|passwd|pwd))${Q}?\\s*[:=]\\s*\\\\?(["'])(${quotedChar(3)}{4,})\\\\?\\3`,
            "gi"
        ),
        valueGroup: 4,
        nameGroup: 1,
        accept: match => {
            const letters = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "");
            const value = letters(match[4] ?? "");
            return value !== "" && value !== letters(match[1] ?? "") && value !== letters(match[2] ?? "");
        },
    },
];

const TEXT_FILE =
    /\.(?:[cm]?js|jsx|tsx?|json|map|html?|css|txt|md|ya?ml|xml|ini|cfg|conf|properties|webapp|env|sh|ps1)$/i;
const FILE_RULES: { rule: string; name: RegExp }[] = [
    { rule: "env-file", name: /^\.env(?:\..+)?$/i },
    { rule: "credentials-file", name: /^(?:\.npmrc|\.netrc|credentials(?:\.json)?|id_(?:rsa|dsa|ecdsa|ed25519))$/i },
    { rule: "key-file", name: /\.(?:pem|p12|pfx|key|jks|keystore)$/i },
];

const MAX_TEXT_BYTES = 50 * 1024 * 1024;
/** Zips opened one inside another: the target zip is level 1. */
const MAX_ZIP_DEPTH = 3;

export const fingerprint = (value: string): string =>
    crypto.createHash("sha256").update(value).digest("hex").slice(0, 8);

/** Findings in a file's name: files that must not be in a build at all. */
export function scanFileName(file: string): Finding[] {
    const base = file.split(/[\\/]/).pop() ?? file;
    return FILE_RULES.filter(({ name }) => name.test(base)).map(({ rule }) => ({
        file,
        line: 0,
        rule,
        category: "file" as const,
        fingerprint: fingerprint(file),
    }));
}

/** Findings in a text. `file` is only a label. Values are hashed, never kept. */
export function scanText(file: string, text: string): Finding[] {
    const findings = new Map<string, Finding>();
    for (const { rule, category, regex, valueGroup, pickValue, nameGroup, accept } of valueRules) {
        for (const match of text.matchAll(regex)) {
            if (accept && !accept(match)) continue;
            const value = pickValue ? pickValue(match) : match[valueGroup] ?? match[0];
            const line = lineOf(text, match.index ?? 0);
            const fp = fingerprint(value);
            // The same value on the same line (minified bundles repeat one) is one finding.
            findings.set(`${rule}|${line}|${fp}`, {
                file,
                line,
                rule,
                category,
                ...(nameGroup ? { name: match[nameGroup] } : {}),
                fingerprint: fp,
            });
        }
    }
    return [...findings.values()];
}

function lineOf(text: string, index: number): number {
    let line = 1;
    for (let i = text.indexOf("\n"); i !== -1 && i < index; i = text.indexOf("\n", i + 1)) line++;
    return line;
}

/** Text by extension, or by content: no NUL byte in the first 8000 bytes (the test git uses). */
function isTextFile(file: string, content: Buffer): boolean {
    const base = file.split(/[\\/]/).pop() ?? file;
    return (
        TEXT_FILE.test(file) || base.startsWith(".") || !base.includes(".") || !content.subarray(0, 8000).includes(0)
    );
}

type Counter = { files: number };

/** One file of a folder or zip. A zip is opened and its entries scanned, labelled "outer.zip!/entry". */
async function scanEntry(file: string, content: Buffer, zipDepth: number, counter: Counter): Promise<Finding[]> {
    counter.files++;
    const named = scanFileName(file);
    if (/\.zip$/i.test(file)) return [...named, ...(await scanZip(content, `${file}!/`, zipDepth + 1, counter))];
    if (!isTextFile(file, content)) return named;
    if (content.length > MAX_TEXT_BYTES)
        throw new Error(`Text file over ${MAX_TEXT_BYTES} bytes, not scanned: ${file}`);
    return [...named, ...scanText(file, content.toString("utf8"))];
}

async function scanZip(content: Buffer, prefix: string, zipDepth: number, counter: Counter): Promise<Finding[]> {
    if (zipDepth > MAX_ZIP_DEPTH)
        throw new Error(`Zip nested more than ${MAX_ZIP_DEPTH} levels deep, not scanned: ${prefix.slice(0, -2)}`);
    const zip = await JSZip.loadAsync(content);
    const findings: Finding[] = [];
    for (const entry of Object.values(zip.files).filter(entry => !entry.dir))
        findings.push(...(await scanEntry(prefix + entry.name, await entry.async("nodebuffer"), zipDepth, counter)));
    return findings;
}

function* listFiles(dir: string): Generator<string> {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) yield* listFiles(fullPath);
        else yield fullPath;
    }
}

/** Scans a folder, a zip or a single file. Throws when the target does not exist or holds no file: a scan of
 *  nothing is not a clean result. A zip's entries are labelled by their path inside it. */
export async function scanTarget(target: string): Promise<ScanResult> {
    if (!fs.existsSync(target)) throw new Error(`Scan target not found: ${target}`);
    const findings: Finding[] = [];
    const counter: Counter = { files: 0 };

    if (fs.statSync(target).isDirectory()) {
        for (const file of listFiles(target)) {
            const label = path.relative(target, file).replace(/\\/g, "/");
            findings.push(...(await scanEntry(label, fs.readFileSync(file), 0, counter)));
        }
    } else if (/\.zip$/i.test(target)) {
        findings.push(...(await scanZip(fs.readFileSync(target), "", 1, counter)));
    } else {
        findings.push(...(await scanEntry(path.basename(target), fs.readFileSync(target), 0, counter)));
    }

    if (counter.files === 0) throw new Error(`Scan target holds no file: ${target}`);
    return { target, filesScanned: counter.files, findings };
}

const ENTRY_KEYS: (keyof AllowlistEntry)[] = ["file", "rule", "fingerprint", "reason", "reviewed"];

/** Reads the allowlist JSON. Every entry must name one file, one rule and one fingerprint, and give a reason and a
 *  review date (YYYY-MM-DD): there is no way to allow a whole rule or folder. */
export function parseAllowlist(json: string): AllowlistEntry[] {
    const entries: unknown = JSON.parse(json);
    if (!Array.isArray(entries)) throw new Error("The allowlist must be a JSON array.");
    return entries.map((entry, index) => {
        for (const key of ENTRY_KEYS) {
            if (typeof entry?.[key] !== "string" || !entry[key].trim())
                throw new Error(`Allowlist entry ${index + 1}: "${key}" is required.`);
        }
        if (/[*?]/.test(entry.file)) throw new Error(`Allowlist entry ${index + 1}: "file" must be one exact path.`);
        if (!/^[0-9a-f]{8}$/.test(entry.fingerprint))
            throw new Error(`Allowlist entry ${index + 1}: "fingerprint" must be 8 hex characters.`);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.reviewed))
            throw new Error(`Allowlist entry ${index + 1}: "reviewed" must be a date, YYYY-MM-DD.`);
        return entry as AllowlistEntry;
    });
}

/** Build tools put a content hash in file names (2.29b01d92.chunk.js): it changes every build, the rest does not. */
const withoutBuildHash = (file: string) => file.replace(/\.[0-9a-f]{8,20}\./g, ".[hash].");

const sameFinding = (finding: Finding, entry: AllowlistEntry) =>
    withoutBuildHash(finding.file) === withoutBuildHash(entry.file) &&
    finding.rule === entry.rule &&
    finding.fingerprint === entry.fingerprint;

export function applyAllowlist(
    findings: Finding[],
    entries: AllowlistEntry[]
): { confirmed: Finding[]; allowed: Finding[]; stale: AllowlistEntry[] } {
    const confirmed = findings.filter(finding => !entries.some(entry => sameFinding(finding, entry)));
    const allowed = findings.filter(finding => entries.some(entry => sameFinding(finding, entry)));
    const stale = entries.filter(entry => !findings.some(finding => sameFinding(finding, entry)));
    return { confirmed, allowed, stale };
}

/** One line per finding. Safe to print: no value, no surrounding text. */
export function formatFinding({ file, line, rule, category, name, fingerprint: fp }: Finding): string {
    return `${file}${line ? `:${line}` : ""} [${category}/${rule}]${name ? ` ${name}` : ""} fingerprint ${fp}`;
}
