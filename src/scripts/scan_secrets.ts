/*
================================================================
Secret scan of build artifacts — READ ONLY, no .env, no network
================================================================
Scans folders, zips or single files for tokens, passwords, private keys, URLs with passwords and files that must not
ship (.env*, keys). Prints file, line, rule, variable name and a fingerprint; never a value.

Run with:  yarn scan-secrets <folder|zip|file> [more targets...] [--allowlist <file>] [--report-stale]

Exit code: 0 no confirmed finding; 1 at least one confirmed finding; 2 the scan could not run (target missing or
empty, bad allowlist). A target that cannot be scanned is never reported as clean.

The allowlist (config/secret-scan-allowlist.json by default) holds reviewed exceptions only: exact file, rule,
fingerprint, reason, review date. See secretScan.ts.
*/

import fs from "fs";
import path from "path";
import { AllowlistEntry, Finding, applyAllowlist, formatFinding, parseAllowlist, scanTarget } from "./utils/secretScan";

const DEFAULT_ALLOWLIST = path.join(__dirname, "..", "..", "config", "secret-scan-allowlist.json");

function parseArgs(argv: string[]): { targets: string[]; allowlistPath: string; reportStale: boolean } {
    const targets: string[] = [];
    let allowlistPath = DEFAULT_ALLOWLIST;
    let reportStale = false;
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i] as string;
        if (arg === "--allowlist") {
            const next = argv[++i];
            if (!next) throw new Error("--allowlist needs a file.");
            allowlistPath = next;
        } else if (arg === "--report-stale") reportStale = true;
        else if (arg.startsWith("--")) throw new Error(`Unknown option ${arg}`);
        else targets.push(arg);
    }
    if (targets.length === 0) throw new Error("Give at least one folder, zip or file to scan.");
    return { targets, allowlistPath, reportStale };
}

async function main(): Promise<number> {
    const { targets, allowlistPath, reportStale } = parseArgs(process.argv.slice(2));
    const entries: AllowlistEntry[] = fs.existsSync(allowlistPath)
        ? parseAllowlist(fs.readFileSync(allowlistPath, "utf8"))
        : [];

    const confirmed: Finding[] = [];
    const all: Finding[] = [];
    for (const target of targets) {
        const result = await scanTarget(target);
        const { confirmed: found, allowed } = applyAllowlist(result.findings, entries);
        console.log(
            `${target}: ${result.filesScanned} files scanned, ${found.length} finding(s), ${allowed.length} allowed`
        );
        found.forEach(finding => console.log(`  FOUND ${formatFinding(finding)}`));
        confirmed.push(...found);
        all.push(...result.findings);
    }

    // Only meaningful when every artifact the allowlist covers was scanned in this run.
    if (reportStale)
        applyAllowlist(all, entries).stale.forEach(entry =>
            console.warn(
                `Stale allowlist entry (matches nothing, remove it): ${entry.file} ${entry.rule} ${entry.fingerprint}`
            )
        );

    if (confirmed.length > 0) {
        console.error(
            `Secret scan FAILED: ${confirmed.length} finding(s). Values are not printed; the fingerprint is the first 8 hex of the value's sha256. Remove the secret and rotate it if it was real.`
        );
        return 1;
    }
    console.log("Secret scan passed: no confirmed finding.");
    return 0;
}

main().then(
    code => process.exit(code),
    error => {
        console.error(`Secret scan could not run: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(2);
    }
);
