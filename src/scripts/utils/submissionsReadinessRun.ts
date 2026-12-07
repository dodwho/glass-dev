import fs from "node:fs";
import path from "node:path";
import { GlassModule } from "../../domain/entities/GlassModule";
import { AsOf, HistoryConfigError, parseAsOf } from "../../domain/utils/historyPeriods";
import { ProgramSnapshot } from "../../data/repositories/GlassDataSubmissionProgramRepository";
import { OperatorRunRequest, resolveOperatorRun, OperatorGuardError } from "./operatorGuard";
import {
    ActivePair,
    buildUniverse,
    checkUploadLinks,
    compareUploadLinks,
    evaluateReadiness,
    indexOfLegacy,
    keysCsv,
    LEGACY_EVIDENCE_TEXT,
    legacyEvidenceOf,
    legacyMark,
    weakestLegacyEvidence,
    LegacyRecord,
    LinkSnapshot,
    linkSnapshot,
    parseAcceptedBrokenLinks,
    parseAcceptedMissing,
    ReadinessInputError,
    ReadinessReport,
    ReadState,
    ReadName,
    sha256,
    summaryText,
    UploadRecord,
} from "./submissionsReadiness";

/**
 * The readers are the only things the readiness run can call, and every one of them only reads. There is no writer in
 * this interface, so nothing below can change DHIS2: a spec gives it a fake API that throws on any request that is not
 * a GET. A reader rejects when the server could not answer; it never answers "nothing" for that.
 */
export interface ReadinessReaders {
    readModules(): Promise<GlassModule[]>;
    /** ACTIVE enrolments only, as (org unit, module id). */
    readActivePairs(): Promise<ActivePair[]>;
    readSnapshot(): Promise<ProgramSnapshot>;
    readLegacy(): Promise<LegacyRecord[]>;
    readUploads(): Promise<UploadRecord[]>;
}

export interface ReadinessRun {
    request: OperatorRunRequest;
    actualUrl: string;
    /** YYYY-MM-DD dates; the History range is judged on each. */
    asOfDates: string[];
    now: Date;
    readers: ReadinessReaders;
    /** The text of the owner-approved list of older keys that may stay missing. Nothing is built in. */
    acceptedMissingText?: string;
    /** `capture`: only record where the uploads point in the DataStore (the baseline before a migration). */
    mode: "readiness" | "capture-legacy-links";
    /** The text of upload-links.json captured before the migration: the baseline C4 compares with. */
    linksBeforeText?: string;
    /** The text of the owner-approved list of upload ids whose link was already broken before the migration. */
    acceptedBrokenLinksText?: string;
    /** A folder that does not exist or is empty. */
    outDir: string;
    log?: (line: string) => void;
}

export interface ReadinessResult {
    exitCode: number;
    report?: ReadinessReport;
    links?: LinkSnapshot;
}

const REFUSED_STATUS = /\b(401|403)\b/;

/** A read that fails is recorded with the reason; 401 and 403 are "refused", which is not the same as "failed". */
async function settle<T>(name: ReadName, reads: ReadState[], read: () => Promise<T>): Promise<T | undefined> {
    if (reads.some(item => item.status !== "complete")) {
        reads.push({ name, status: "failed", detail: "not attempted after an earlier read failed" });
        return undefined;
    }
    try {
        const value = await read();
        reads.push({ name, status: "complete" });
        return value;
    } catch (error) {
        const status = (error as { response?: { status?: number } })?.response?.status;
        // Message only: a d2-api error object carries the request headers, including the access token.
        const detail = error instanceof Error ? error.message : String(error);
        reads.push({
            name,
            status: status === 401 || status === 403 || REFUSED_STATUS.test(detail) ? "unauthorized" : "failed",
            detail,
        });
        return undefined;
    }
}

function prepareOutDir(outDir: string): void {
    if (fs.existsSync(outDir) && fs.readdirSync(outDir).length > 0)
        throw new OperatorGuardError(
            `--out ${outDir} is not empty: use a new folder so a result is never mixed with an older one.`
        );
    fs.mkdirSync(outDir, { recursive: true });
}

function writeNew(outDir: string, file: string, text: string): void {
    fs.writeFileSync(path.join(outDir, file), text, { flag: "wx" });
}

function parseDates(dates: string[]): { date: string; asOf: AsOf }[] {
    if (dates.length === 0) throw new ReadinessInputError("At least one --as-of date is needed.");
    try {
        return dates.map(date => ({ date, asOf: parseAsOf(date) }));
    } catch (error) {
        if (error instanceof HistoryConfigError) throw new ReadinessInputError(error.message);
        throw error;
    }
}

/**
 * Reads, judges, and writes four files into a new folder (summary, the full report, the key list, the upload links).
 * It never writes to DHIS2 and never calls repair or preparation. The exit code is 0 only when the owner's gate is met.
 */
export async function runReadiness(run: ReadinessRun): Promise<ReadinessResult> {
    const log = run.log ?? console.log;
    const operator = resolveOperatorRun({ ...run.request, execute: false }, run.actualUrl);
    const dates = parseDates(run.asOfDates);
    const accepted = run.acceptedMissingText === undefined ? [] : parseAcceptedMissing(run.acceptedMissingText);
    const acceptedBroken =
        run.acceptedBrokenLinksText === undefined ? [] : parseAcceptedBrokenLinks(run.acceptedBrokenLinksText);
    if (run.acceptedBrokenLinksText !== undefined && run.linksBeforeText === undefined)
        throw new ReadinessInputError(
            "--accepted-broken-links needs --links-before: only the baseline captured before the migration shows a link was already broken."
        );
    const linksBefore = run.linksBeforeText === undefined ? undefined : parseJson(run.linksBeforeText);
    prepareOutDir(run.outDir);

    const reads: ReadState[] = [];
    if (run.mode === "capture-legacy-links") return captureLegacyLinks(run, operator.host, reads, log);

    const modules = await settle("modules", reads, run.readers.readModules);
    const pairs = await settle("enrolments", reads, run.readers.readActivePairs);
    const start = await settle("tracker (start)", reads, run.readers.readSnapshot);
    const legacyStart = await settle("legacy (start)", reads, run.readers.readLegacy);
    const uploads = await settle("uploads", reads, run.readers.readUploads);
    const end = await settle("tracker (end)", reads, run.readers.readSnapshot);
    const legacyEnd = await settle("legacy (end)", reads, run.readers.readLegacy);
    noteEmptyLegacy(reads, legacyStart, legacyEnd);

    const report = evaluateReadiness({
        host: operator.host,
        takenAt: run.now,
        asOfs: dates.map(item => item.date),
        reads,
        marks: {
            trackerStart: start?.mark,
            trackerEnd: end?.mark,
            legacyStart: legacyStart && legacyMark(legacyStart),
            legacyEnd: legacyEnd && legacyMark(legacyEnd),
        },
        universe: modules && pairs ? buildUniverse(modules, pairs, dates) : undefined,
        snapshot: end ?? start,
        legacy: legacyEnd ?? legacyStart,
        uploads,
        acceptedMissing: accepted,
        acceptedMissingSha256: run.acceptedMissingText === undefined ? undefined : sha256(run.acceptedMissingText),
        linksBefore,
        acceptedBrokenLinks: acceptedBroken,
        acceptedBrokenLinksSha256:
            run.acceptedBrokenLinksText === undefined ? undefined : sha256(run.acceptedBrokenLinksText),
        linksBeforeSha256: run.linksBeforeText === undefined ? undefined : sha256(run.linksBeforeText),
        legacyEvidence: weakestLegacyEvidence([legacyStart, legacyEnd]),
    });

    writeNew(run.outDir, "summary.txt", summaryText(report));
    writeNew(run.outDir, "readiness.json", JSON.stringify(report, null, 2) + "\n");
    writeNew(run.outDir, "keys.csv", keysCsv(report));
    if (report.links) writeNew(run.outDir, "upload-links.json", JSON.stringify(report.links, null, 2) + "\n");
    if (report.links && report.criteria?.c4Links.baseline)
        writeNew(
            run.outDir,
            "upload-links-compare.json",
            JSON.stringify(
                { ...compareUploadLinks(linksBefore as LinkSnapshot, report.links), gate: report.criteria.c4Links },
                null,
                2
            ) + "\n"
        );

    log(summaryText(report));
    log(`Written to ${run.outDir}`);
    return { exitCode: report.exitCode, report, links: report.links };
}

/** Text that is not JSON is kept as text: the baseline check then refuses it (NOT READY), it never crashes the run. */
function parseJson(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        return text;
    }
}

/**
 * An empty legacy read says which answer it was (owner decision 4 and its evidence rule): an HTTP 200 `[]` is a
 * confirmed empty list; a 404 is an absent key, treated as no records but never called confirmed. A failed, refused or
 * malformed read was already recorded as not complete.
 */
function noteEmptyLegacy(reads: ReadState[], ...lists: (LegacyRecord[] | undefined)[]): void {
    const names: ReadName[] = ["legacy (start)", "legacy (end)"];
    lists.forEach((list, index) => {
        const read = reads.find(item => item.name === names[index]);
        const evidence = list && legacyEvidenceOf(list);
        if (evidence && evidence !== "RECORDS" && read?.status === "complete")
            read.detail = LEGACY_EVIDENCE_TEXT[evidence];
    });
}

/** Where every upload points in the DataStore, before a migration: the baseline the later run is compared with. */
async function captureLegacyLinks(
    run: ReadinessRun,
    host: string,
    reads: ReadState[],
    log: (line: string) => void
): Promise<ReadinessResult> {
    const legacy = await settle("legacy (start)", reads, run.readers.readLegacy);
    noteEmptyLegacy(reads, legacy);
    const uploads = await settle("uploads", reads, run.readers.readUploads);
    const refused = reads.some(item => item.status === "unauthorized");
    // An absent key proves nothing about where the uploads pointed: every link would read as already broken.
    const absent = legacy !== undefined && legacyEvidenceOf(legacy) === "LEGACY_KEY_ABSENT_404";
    if (!legacy || !uploads || absent) {
        const text =
            reads.map(item => `read ${item.name}: ${item.status}${item.detail ? ` (${item.detail})` : ""}`).join("\n") +
            (absent ? "\nA baseline needs the DataStore list itself (HTTP 200), not an absent key." : "") +
            "\nNo link baseline was written.\n";
        writeNew(run.outDir, "summary.txt", text);
        log(text);
        return { exitCode: refused ? 4 : 3 };
    }
    const links = linkSnapshot(run.now, host, "legacy", checkUploadLinks(uploads, indexOfLegacy(legacy)));
    writeNew(run.outDir, "upload-links.json", JSON.stringify(links, null, 2) + "\n");
    const text = `Upload links against the DataStore (baseline): uploads ${links.total}, linked ${links.linked}, broken ${links.broken}, unlinked ${links.unlinked}\n`;
    writeNew(run.outDir, "summary.txt", text);
    log(text);
    return { exitCode: 0, links };
}
