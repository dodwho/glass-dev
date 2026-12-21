import fs from "node:fs";
import path from "node:path";
import {
    CHECK_IDS,
    CheckId,
    CheckResult,
    Evidence,
    exitCodeOf,
    Facts,
    Filter,
    QueueFact,
    runChecks,
    SubmissionFact,
    UploadFact,
} from "./consistencyDiagnostics";
import { OperatorGuardError, OperatorRunRequest, resolveOperatorRun } from "./operatorGuard";

/*
 * The run of `yarn consistency-diagnostics`: guard, plan, reads, checks, one report file. It has no write path to DHIS2.
 * Without --execute it only prints what it would read (no DHIS2 request at all). With --execute it makes GET reads only.
 */

export const MAX_EVIDENCE_BYTES = 50 * 1024 * 1024;
export const DEFAULT_MAX_FINDINGS = 200;

export type DiagnosticReaders = {
    readModules(): Promise<{ id: string; name: string }[]>;
    /** Every upload of the instance (the repository pages it); the run filters in memory. */
    readUploads(): Promise<UploadFact[]>;
    /** One module and country at a time, so the number of requests is bounded by the filters. */
    readSubmissions(moduleId: string, orgUnit: string): Promise<SubmissionFact[]>;
    readQueue(): Promise<QueueFact[]>;
};

export type DiagnosticsInput = {
    request: OperatorRunRequest;
    actualUrl: string;
    modules: string[];
    countries: string[];
    allCountries: boolean;
    period?: string;
    checks: string[];
    prodApprovedScope?: string;
    evidenceText?: string;
    outFile?: string;
    maxFindings?: number;
    now: Date;
    readers: DiagnosticReaders;
    log?: (line: string) => void;
};

export type DiagnosticsOutcome = { exitCode: number; report: Record<string, unknown> };

export function parseChecks(names: string[]): CheckId[] {
    if (names.length === 0) return [...CHECK_IDS];
    const unknown = names.filter(name => !(CHECK_IDS as readonly string[]).includes(name));
    if (unknown.length > 0)
        throw new OperatorGuardError(`Unknown --check ${unknown.join(", ")}. Known: ${CHECK_IDS.join(", ")}.`);
    return names as CheckId[];
}

/** The evidence file is data from an operator export: anything but the documented sections of the right shape is refused. */
export function parseEvidence(text: string | undefined): Evidence {
    if (text === undefined) return {};
    if (Buffer.byteLength(text) > MAX_EVIDENCE_BYTES) throw new OperatorGuardError("The evidence file is over 50 MB.");
    let value: unknown;
    try {
        value = JSON.parse(text);
    } catch {
        throw new OperatorGuardError("The evidence file is not JSON.");
    }
    if (!value || typeof value !== "object" || Array.isArray(value))
        throw new OperatorGuardError("The evidence file must be a JSON object.");
    const known = [
        "questionnaires",
        "uploadDataCounts",
        "approvedDataCounts",
        "approvedTrackerRecords",
        "amcRecords",
        "recordReferences",
    ];
    for (const [key, section] of Object.entries(value)) {
        if (!known.includes(key)) throw new OperatorGuardError(`The evidence file has an unknown section "${key}".`);
        if (!Array.isArray(section) || section.some(row => !row || typeof row !== "object"))
            throw new OperatorGuardError(`The evidence section "${key}" must be a list of objects.`);
    }
    return value as Evidence;
}

export function resolveFilter(
    input: Pick<DiagnosticsInput, "modules" | "countries" | "allCountries" | "period">,
    modules: { id: string; name: string }[]
): Filter {
    if (input.modules.length === 0)
        throw new OperatorGuardError("--module is required (a module name; repeat it for several).");
    if (input.countries.length === 0 && !input.allCountries)
        throw new OperatorGuardError(
            "--country <org unit id> is required (repeat it), or --all-countries to say so explicitly."
        );
    if (input.countries.length > 0 && input.allCountries)
        throw new OperatorGuardError("Give --country or --all-countries, not both.");
    const moduleIds = input.modules.map(name => {
        const found = modules.find(item => item.name.toLowerCase() === name.toLowerCase());
        if (!found)
            throw new OperatorGuardError(
                `Unknown --module "${name}". Known: ${modules.map(item => item.name).join(", ")}.`
            );
        return found.id;
    });
    if (input.period !== undefined && !/^\d{4}(Q[1-4])?$/.test(input.period))
        throw new OperatorGuardError(`--period "${input.period}" is not a year or a quarter like 2025 or 2025Q2.`);
    return { moduleIds, orgUnits: input.allCountries ? "ALL" : input.countries, period: input.period };
}

export function planLines(input: DiagnosticsInput, checks: CheckId[], host: string, target: string): string[] {
    return [
        `DRY RUN (no --execute): nothing was requested from ${host}. Read-only either way.`,
        `Would read: modules (DataStore glass/modules), all uploads (uploads program, paged), upload and deletion queues (DataStore), ` +
            `submissions for ${input.modules.length} module(s) x ${
                input.allCountries ? "every country that has uploads" : `${input.countries.length} country(ies)`
            }.`,
        `Checks: ${checks.join(", ")}.`,
        `Evidence file: ${
            input.evidenceText === undefined ? "none (checks that need it will say NOT_EVALUATED)" : "given"
        }.`,
        `Add --execute to run the reads${target === "prod" ? " (PROD also needs --prod-approved-scope)" : ""}.`,
    ];
}

export async function runDiagnostics(input: DiagnosticsInput): Promise<DiagnosticsOutcome> {
    const log = input.log ?? (() => undefined);
    const run = resolveOperatorRun(input.request, input.actualUrl);
    if (run.target === "prod" && run.mode === "execute" && !input.prodApprovedScope?.trim())
        throw new OperatorGuardError(
            "PROD reads need --prod-approved-scope: a short text naming the approval for this diagnostic scope. Nothing was done."
        );
    const checks = parseChecks(input.checks);
    const evidence = parseEvidence(input.evidenceText);
    if (input.outFile && fs.existsSync(input.outFile))
        throw new OperatorGuardError(`--out ${input.outFile} already exists: give a new file.`);
    if (input.outFile && !fs.existsSync(path.dirname(path.resolve(input.outFile))))
        throw new OperatorGuardError("The folder of --out does not exist.");

    if (run.mode === "dry-run") {
        // Module names are checked only on execute: resolving them needs a DHIS2 read.
        if (input.modules.length === 0)
            throw new OperatorGuardError("--module is required (a module name; repeat it for several).");
        if (input.countries.length === 0 && !input.allCountries)
            throw new OperatorGuardError("--country <org unit id> is required, or --all-countries.");
        planLines(input, checks, run.host, run.target).forEach(line => log(line));
        return { exitCode: 0, report: { mode: "dry-run", target: run.target, host: run.host, checks } };
    }

    const modules = await input.readers.readModules();
    const filter = resolveFilter(input, modules);
    const uploads = await input.readers.readUploads();
    const queue = await input.readers.readQueue();
    const countries =
        filter.orgUnits === "ALL" ? [...new Set(uploads.map(item => item.orgUnit))].sort() : filter.orgUnits;
    const submissions: SubmissionFact[] = [];
    for (const moduleId of filter.moduleIds)
        for (const [index, orgUnit] of countries.entries()) {
            submissions.push(...(await input.readers.readSubmissions(moduleId, orgUnit)));
            if ((index + 1) % 25 === 0) log(`submissions: done ${index + 1} of ${countries.length} countries`);
        }
    const facts: Facts = { uploads, uploadsComplete: true, submissions, queue, evidence };
    const results: CheckResult[] = runChecks({
        facts,
        filter,
        checks,
        now: input.now,
        maxFindingsPerCheck: input.maxFindings ?? DEFAULT_MAX_FINDINGS,
    });
    const exitCode = exitCodeOf(results);
    const report = {
        schemaVersion: 1,
        generatedAt: input.now.toISOString(),
        mode: "read-only",
        target: run.target,
        host: run.host,
        prodApprovedScope: run.target === "prod" ? input.prodApprovedScope : undefined,
        filter: { modules: input.modules, countries: filter.orgUnits, period: filter.period ?? null },
        read: {
            uploads: uploads.length,
            submissions: submissions.length,
            queueEntries: queue.length,
            evidenceSections: Object.keys(evidence),
        },
        exitCode,
        checks: results,
    };
    if (input.outFile) fs.writeFileSync(input.outFile, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
    results.forEach(item =>
        log(
            `${item.id}: ${
                item.evaluated
                    ? `CRITICAL ${item.counts.CRITICAL}, WARNING ${item.counts.WARNING}, INFO ${item.counts.INFO}${
                          item.truncated ? " (list cut)" : ""
                      }`
                    : `NOT_EVALUATED (${item.notEvaluatedReason})`
            }`
        )
    );
    return { exitCode, report };
}
