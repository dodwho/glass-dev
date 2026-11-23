import { AsyncUploadProgress, isInterrupted, progressRecordProblem } from "../AsyncUploadProgress";

const valid: AsyncUploadProgress = {
    uploadId: "upload00001",
    runId: "run00000001",
    orgUnit: "countryOu01",
    trackedEntityType: "CcgnfemKr5U",
    state: "IN_PROGRESS",
    heartbeatAt: "2026-11-20T10:00:00.000Z",
    savedIdChunks: 2,
};

describe("progressRecordProblem", () => {
    it("accepts a valid record of the key", () => {
        expect(progressRecordProblem("upload00001", valid)).toBeUndefined();
    });

    it.each<[string, unknown, string]>([
        ["not a record", "IN_PROGRESS", "it is not a record"],
        ["a list", [valid], "it is not a record"],
        [
            "the record of another upload",
            { ...valid, uploadId: "upload00002" },
            'its uploadId "upload00002" is not the key',
        ],
        ["an unknown state", { ...valid, state: "DONE" }, 'unknown state "DONE"'],
        ["no state", { ...valid, state: undefined }, "unknown state missing"],
        ["an unparsable heartbeat", { ...valid, heartbeatAt: "yesterday" }, 'heartbeatAt "yesterday" is not a date'],
        ["a negative chunk count", { ...valid, savedIdChunks: -1 }, "savedIdChunks -1 is not a count"],
        ["a fractional chunk count", { ...valid, savedIdChunks: 1.5 }, "savedIdChunks 1.5 is not a count"],
        ["an empty run id", { ...valid, runId: "" }, 'runId "" is not an id'],
        [
            "no tracked entity type",
            { ...valid, trackedEntityType: undefined },
            "trackedEntityType missing is not an id",
        ],
    ])("refuses %s", (_, value, problem) => {
        expect(progressRecordProblem("upload00001", value)).toBe(problem);
    });
});

describe("isInterrupted", () => {
    it("is never true for an UNKNOWN record: nothing is undone from a record that cannot be trusted", () => {
        expect(isInterrupted({ uploadId: "upload00001", state: "UNKNOWN", problem: "unknown state" })).toBe(false);
    });
});
