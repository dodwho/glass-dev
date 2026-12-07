import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const srcDir = path.resolve(__dirname, "../..");
const sourceFiles = readdirSync(srcDir, { recursive: true, encoding: "utf8" })
    .map(file => file.replace(/\\/g, "/"))
    .filter(file => /\.tsx?$/.test(file) && !file.includes("__tests__") && !file.includes("locales/"));
const read = (file: string) => readFileSync(path.join(srcDir, file), "utf8");

const READINESS = [
    "scripts/submissions_readiness.ts",
    "scripts/utils/submissionsReadiness.ts",
    "scripts/utils/submissionsReadinessRun.ts",
    "scripts/utils/submissionsReadinessReaders.ts",
    "scripts/utils/submissionsReadinessTypes.ts",
];

describe("a status change is written once (decision D1, 7 Dec 2026)", () => {
    it("no source file wraps a status write in a retry", () => {
        const retried = /retry\w*\([^;]{0,200}?(setSubmissionStatus|changeStatus|glassDataSubmission\.setStatus)/;

        expect(sourceFiles.filter(file => retried.test(read(file)))).toEqual([]);
    });

    it("the repository has no retry of a write: its only posts are the create and the one status event, and no write backoff", () => {
        const source = read("data/repositories/GlassDataSubmissionProgramRepository.ts");

        expect(source).not.toMatch(/retryBackoffMs|DEFAULT_RETRY_BACKOFF_MS|retriesDone/);
        expect(source.match(/this\.tryPost\(/g)).toHaveLength(2);
        expect(source.match(/this\.postStatusEvent\(/g)).toHaveLength(2);
    });
});

describe("the readiness reader never writes and never calls a tool that does", () => {
    it("names no write, repair, preparation or guarded-write function", () => {
        const writes =
            /createPrepared|appendRepairStatus|changeStatus|runGuardedOperation|executePlan|authorizeExecution|\.tracker\.post\(|\.post\(|\.put\(|\.delete\(|\.patch\(|saveObject|saveMultiple|getOrCreate|runPrepare|runRepair/;

        expect(READINESS.filter(file => writes.test(read(file)))).toEqual([]);
        expect(READINESS.filter(file => !sourceFiles.includes(file))).toEqual([]);
    });

    it("the repair tool and the readiness reader do not import each other", () => {
        const repairFiles = ["scripts/repair_submission_status.ts", "scripts/utils/repairSubmissionStatus.ts"];

        expect(READINESS.filter(file => /repairSubmissionStatus|repair_submission_status/.test(read(file)))).toEqual(
            []
        );
        expect(repairFiles.filter(file => /submissionsReadiness|submissions_readiness/.test(read(file)))).toEqual([]);
    });

    it("bulk preparation creates only through the single-key create and never builds its own request", () => {
        const source = read("scripts/utils/submissionsPrepareBulk.ts");

        expect(source).toContain("createPrepared(");
        expect(source).not.toMatch(/\.post\(|tracker\.post|generateUid|submissionEntityId\(/);
    });
});
