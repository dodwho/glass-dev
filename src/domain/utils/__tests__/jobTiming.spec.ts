import { vi } from "vitest";
import { Future } from "../../entities/Future";
import { ImportSummary } from "../../entities/data-entry/ImportSummary";
import consoleLogger from "../../../utils/consoleLogger";
import { formatJobTimingLine, JOB_TIMING_TAG, JobTimer, withJobTiming } from "../jobTiming";

function clock(start = 1_000_000) {
    let time = start;
    return { now: () => time, advance: (ms: number) => (time += ms) };
}

function summary(changes: Partial<ImportSummary> = {}): ImportSummary {
    return {
        status: "SUCCESS",
        importCount: { imported: 5, updated: 1, ignored: 0, deleted: 0, total: 6 },
        nonBlockingErrors: [],
        blockingErrors: [],
        ...changes,
    };
}

describe("JobTimer", () => {
    it("times a phase from when its Future runs, not from when it is built", async () => {
        const time = clock();
        const timer = new JobTimer({ kind: "import" }, time.now);

        const timed = timer.time(
            "download",
            Future.fromPromise(Promise.resolve("file")).map(file => {
                time.advance(2500);
                return file;
            })
        );
        time.advance(60_000);
        const { data } = await timed.runAsync();

        expect(data).toBe("file");
        expect(timer.finish("SUCCESS").seconds.download).toBe(2.5);
    });

    it("adds the time of a phase that fails, and passes the error on", async () => {
        const time = clock();
        const timer = new JobTimer({ kind: "import" }, time.now);

        const { error } = await timer
            .time(
                "dhis2 import",
                Future.fromPromise(Promise.resolve()).flatMap(() => {
                    time.advance(4000);
                    return Future.error<string, void>("socket hang up");
                })
            )
            .runAsync();

        expect(error).toBe("socket hang up");
        expect(timer.finish("ERROR").seconds["dhis2 import"]).toBe(4);
    });

    it("sums a phase over several windows and reports what no phase covers as other", async () => {
        const time = clock();
        const timer = new JobTimer({ kind: "import" }, time.now);

        time.advance(1000);
        [3000, 2000].forEach(ms => {
            timer.add("dhis2 import", ms);
            timer.count("import windows");
            time.advance(ms);
        });
        time.advance(500);
        const { seconds, counts } = timer.finish("SUCCESS");

        expect(seconds).toEqual({ "dhis2 import": 5, other: 1.5, total: 6.5 });
        expect(counts).toEqual({ "import windows": 2 });
    });

    it("leaves the time of the callbacks out of the read of a file", async () => {
        const time = clock();
        const timer = new JobTimer({ kind: "import" }, time.now);
        const pass = Future.success<void, string>(undefined)
            .flatMap(() => {
                time.advance(1000);
                return timer.time(
                    "validate",
                    Future.success<void, string>(undefined).map(() => {
                        time.advance(3000);
                    })
                );
            })
            .map(() => {
                time.advance(500);
            });

        await timer.timeRead("parse", pass, ["validate"]).runAsync();
        const { seconds } = timer.finish("SUCCESS");

        expect(seconds).toEqual({ validate: 3, parse: 1.5, other: 0, total: 4.5 });
    });

    it("takes the result and the record counts of all the summaries it was given", () => {
        const timer = new JobTimer({ kind: "import" });

        timer.recordSummaries([summary()]);
        expect(timer.recordedResult).toBe("SUCCESS");
        timer.recordSummaries([summary({ status: "ERROR" })]);
        expect(timer.recordedResult).toBe("ERROR");
        timer.recordSummaries([summary({ blockingErrors: [{ error: "bad", count: 1 }] })]);

        expect(timer.recordedResult).toBe("BLOCKED");
        expect(timer.finish("BLOCKED").records).toEqual({
            imported: 15,
            updated: 3,
            ignored: 0,
            deleted: 0,
            total: 18,
        });
    });
});

describe("withJobTiming", () => {
    let lines: string[];

    beforeEach(() => {
        lines = [];
        vi.spyOn(consoleLogger, "info").mockImplementation(line => void lines.push(line));
    });
    afterEach(() => vi.restoreAllMocks());

    it("writes one line with the recorded result when the job succeeds", async () => {
        const timer = new JobTimer({ kind: "import", uploadId: "upload00001" });

        const { data } = await withJobTiming(
            timer,
            Future.success<string, string>("done").map(value => {
                timer.recordSummaries([summary({ blockingErrors: [{ error: "bad", count: 1 }] })]);
                return value;
            })
        ).runAsync();

        expect(data).toBe("done");
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatch(new RegExp(`^${escape(JOB_TIMING_TAG)} \\{`));
        expect(JSON.parse(lines[0]?.slice(JOB_TIMING_TAG.length + 1) ?? "")).toEqual(
            expect.objectContaining({ kind: "import", uploadId: "upload00001", result: "BLOCKED" })
        );
    });

    it("writes one ERROR line with the phases measured so far when the job fails, and passes the error on", async () => {
        const timer = new JobTimer({ kind: "import" });

        const { error } = await withJobTiming(
            timer,
            timer
                .time("download", Future.success<string, string>("file"))
                .flatMap(() => Future.error<string, void>("boom"))
        ).runAsync();

        expect(error).toBe("boom");
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('"result":"ERROR"');
        expect(lines[0]).toContain('"download"');
    });

    it("writes nothing when the job says nothing ran", async () => {
        const timer = new JobTimer({ kind: "delete" });

        await withJobTiming(timer, Future.success<string, string>("skipped"), () => undefined).runAsync();

        expect(lines).toEqual([]);
    });

    it("writes only the fixed fields: nothing from the errors, file or rows reaches the line", () => {
        const timer = new JobTimer({
            kind: "import",
            module: "AMR - Individual",
            fileType: "RIS",
            uploadId: "upload00001",
            rows: 12,
        });
        timer.recordSummaries([
            summary({
                blockingErrors: [
                    { error: "Patient P-12345 has an invalid value in secret-file.csv", count: 1, lines: [7] },
                ],
                nonBlockingErrors: [{ error: "token=abc123", count: 1 }],
            }),
        ]);

        const line = formatJobTimingLine(timer.finish("BLOCKED"));
        const timing = JSON.parse(line.slice(JOB_TIMING_TAG.length + 1)) as Record<string, unknown>;

        expect(Object.keys(timing).sort()).toEqual(
            [
                "counts",
                "fileType",
                "finishedAt",
                "kind",
                "module",
                "records",
                "result",
                "rows",
                "seconds",
                "startedAt",
                "uploadId",
            ].sort()
        );
        expect(line).not.toMatch(/P-12345|secret-file|token|abc123/);
    });
});

function escape(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
