import consoleLogger from "../../utils/consoleLogger";
import { Future, FutureData } from "../entities/Future";
import { ImportSummary } from "../entities/data-entry/ImportSummary";
import { Id } from "../entities/Ref";

export type JobResult = "SUCCESS" | "BLOCKED" | "ERROR";

export type JobDetails = {
    kind: "import" | "delete";
    module?: string;
    fileType?: string;
    uploadId?: Id;
    rows?: number;
};

/**
 * How long one import or deletion run by a server took, written to the server log as one line. It holds only the
 * fields below: never file names, file content, rows, request bodies or credentials.
 */
export type JobTiming = JobDetails & {
    result: JobResult;
    records?: ImportSummary["importCount"];
    startedAt: string;
    finishedAt: string;
    /**
     * Wall-clock seconds per phase, summed over the whole job. Phases run one after another, so they add up to at most
     * "total". "other" is the part of "total" that no phase covers (queue and status reads and writes, for example).
     */
    seconds: Record<string, number>;
    /** How many times something happened, for example the file windows read: seconds / count is the average. */
    counts: Record<string, number>;
};

export const JOB_TIMING_TAG = "[JOB-TIMING]";

export class JobTimer {
    private readonly startedAt: number;
    private readonly ms: Record<string, number> = {};
    private readonly counts: Record<string, number> = {};
    private importCount: ImportSummary["importCount"] | undefined;
    private blocked = false;
    private hasErrorStatus = false;

    constructor(private details: JobDetails, private readonly now: () => number = Date.now) {
        this.startedAt = now();
    }

    /** Adds details known only once the job is under way (for example the module, after the upload is read). */
    describe(details: Partial<JobDetails>): void {
        this.details = { ...this.details, ...details };
    }

    /** Adds time to a phase that is measured piece by piece (for example once per file window). */
    add(phase: string, ms: number): void {
        this.ms[phase] = (this.ms[phase] ?? 0) + ms;
    }

    count(name: string, by = 1): void {
        this.counts[name] = (this.counts[name] ?? 0) + by;
    }

    /**
     * Times a phase of a Future, starting when it runs (not when it is built), and adds the time whether it succeeds
     * or fails, so a job that stops with an error still shows where its time went.
     */
    time<Data>(phase: string, future: FutureData<Data>): FutureData<Data> {
        return this.timeRead(phase, future, []);
    }

    /**
     * Times a pass over a file that calls back once per window of rows. The callbacks time their own work as phases
     * (listed in `measuredPhases`); what the pass takes beyond them is reading and parsing the file.
     */
    timeRead<Data>(phase: string, pass: FutureData<Data>, measuredPhases: string[]): FutureData<Data> {
        return Future.success<void, string>(undefined).flatMap(() => {
            const start = this.now();
            const measuredBefore = this.sumOf(measuredPhases);
            const stop = () =>
                this.add(phase, Math.max(0, this.now() - start - (this.sumOf(measuredPhases) - measuredBefore)));
            return pass
                .map(data => {
                    stop();
                    return data;
                })
                .flatMapError(error => {
                    stop();
                    return Future.error<string, Data>(error);
                });
        });
    }

    /** Takes the outcome of the import summaries the job produced (a job can produce several: both files of a pair). */
    recordSummaries(summaries: ImportSummary[]): void {
        this.blocked = this.blocked || summaries.some(summary => summary.blockingErrors.length > 0);
        this.hasErrorStatus = this.hasErrorStatus || summaries.some(summary => summary.status === "ERROR");
        this.importCount = summaries.reduce<ImportSummary["importCount"]>(
            (total, { importCount }) => ({
                imported: total.imported + importCount.imported,
                updated: total.updated + importCount.updated,
                ignored: total.ignored + importCount.ignored,
                deleted: total.deleted + importCount.deleted,
                total: total.total + importCount.total,
            }),
            this.importCount ?? { imported: 0, updated: 0, ignored: 0, deleted: 0, total: 0 }
        );
    }

    /** The result the summaries recorded so far; a job that reported none succeeded. */
    get recordedResult(): JobResult {
        if (this.blocked) return "BLOCKED";
        return this.hasErrorStatus ? "ERROR" : "SUCCESS";
    }

    private sumOf(phases: string[]): number {
        return phases.reduce((sum, phase) => sum + (this.ms[phase] ?? 0), 0);
    }

    finish(result: JobResult): JobTiming {
        const finishedAt = this.now();
        const total = finishedAt - this.startedAt;
        const phaseMs = Object.values(this.ms).reduce((sum, value) => sum + value, 0);

        return {
            ...this.details,
            result,
            ...(this.importCount ? { records: this.importCount } : {}),
            startedAt: new Date(this.startedAt).toISOString(),
            finishedAt: new Date(finishedAt).toISOString(),
            seconds: {
                ...mapValues(this.ms, toSeconds),
                other: toSeconds(Math.max(0, total - phaseMs)),
                total: toSeconds(total),
            },
            counts: { ...this.counts },
        };
    }
}

export function formatJobTimingLine(timing: JobTiming): string {
    return `${JOB_TIMING_TAG} ${JSON.stringify(timing)}`;
}

export function logJobTiming(timing: JobTiming): void {
    consoleLogger.info(formatJobTimingLine(timing));
}

/**
 * Runs a job and writes its one timing line when it ends: with the result the summaries of the job recorded when it
 * succeeds, and with ERROR when it fails (the error is passed on). `resultOf` lets a job say how it ended (for
 * example a deletion that will be retried), or return undefined when nothing ran (a queue entry that was skipped),
 * which writes no line.
 */
export function withJobTiming<Data>(
    timer: JobTimer,
    job: FutureData<Data>,
    resultOf: (data: Data, timer: JobTimer) => JobResult | undefined = (_data, jobTimer) => jobTimer.recordedResult
): FutureData<Data> {
    return job
        .map(data => {
            const result = resultOf(data, timer);
            if (result) logJobTiming(timer.finish(result));
            return data;
        })
        .flatMapError(error => {
            logJobTiming(timer.finish("ERROR"));
            return Future.error<string, Data>(error);
        });
}

function mapValues(values: Record<string, number>, mapper: (value: number) => number): Record<string, number> {
    return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, mapper(value)]));
}

function toSeconds(ms: number): number {
    return Math.round(ms / 100) / 10;
}
