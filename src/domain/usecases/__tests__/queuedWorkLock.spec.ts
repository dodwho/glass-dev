import { Future } from "../../entities/Future";
import { DataSubmissionStatusTypes, GlassDataSubmission } from "../../entities/GlassDataSubmission";
import { GlassDataSubmissionsRepository } from "../../repositories/GlassDataSubmissionRepository";
import { decideQueuedImport, readEditModeForQueuedWork } from "../queuedWorkLock";

const KEY = { module: "indModule1", orgUnit: "FRA", period: "2024" };

function submission(status: DataSubmissionStatusTypes, id = "submission1"): GlassDataSubmission {
    return { id, ...KEY, status, statusHistory: [] };
}

function repositoryReturning(read: () => ReturnType<GlassDataSubmissionsRepository["getSpecificDataSubmission"]>) {
    return { getSpecificDataSubmission: read } as unknown as GlassDataSubmissionsRepository;
}

const run = <T>(future: { toPromise(): Promise<T> }) => future.toPromise();

describe("readEditModeForQueuedWork", () => {
    it("allows an editable submission", async () => {
        const repository = repositoryReturning(() => Future.success([submission("COMPLETE")]));
        expect(await run(readEditModeForQueuedWork(repository, KEY))).toEqual({ kind: "allowed" });
    });

    it.each<DataSubmissionStatusTypes>(["PENDING_APPROVAL", "APPROVED", "PENDING_UPDATE_APPROVAL"])(
        "refuses a submission that is %s",
        async status => {
            const repository = repositoryReturning(() => Future.success([submission(status)]));
            expect((await run(readEditModeForQueuedWork(repository, KEY))).kind).toBe("refused");
        }
    );

    it("refuses when one of two duplicate entries is locked", async () => {
        const repository = repositoryReturning(() =>
            Future.success([submission("COMPLETE", "a"), submission("APPROVED", "b")])
        );
        expect((await run(readEditModeForQueuedWork(repository, KEY))).kind).toBe("refused");
    });

    it("is unknown, never allowed, when the read fails or the key is blocked", async () => {
        const repository = repositoryReturning(() => Future.error("Blocked: needs GLASS support"));
        const check = await run(readEditModeForQueuedWork(repository, KEY));
        expect(check.kind).toBe("unknown");
    });

    it("is unknown when no submission exists", async () => {
        const repository = repositoryReturning(() => Future.success([]));
        expect((await run(readEditModeForQueuedWork(repository, KEY))).kind).toBe("unknown");
    });
});

describe("decideQueuedImport", () => {
    const locked = { kind: "refused" as const, reason: "the data submission s1 is APPROVED, not open for changes" };

    it("imports while the submission is editable", () => {
        expect(decideQueuedImport({ id: "u1", status: "UPLOADED" }, { secondary: false }, { kind: "allowed" })).toEqual(
            { kind: "import" }
        );
    });

    it("refuses a primary file queued before the submission was locked", () => {
        expect(decideQueuedImport({ id: "u1", status: "UPLOADED" }, { secondary: false }, locked)).toEqual({
            kind: "refuse",
            reason: locked.reason,
        });
    });

    it("refuses a SAMPLE file that has not started importing", () => {
        expect(decideQueuedImport({ id: "u2", status: "UPLOADED" }, { secondary: true }, locked).kind).toBe("refuse");
    });

    it("finishes a SAMPLE import that had already started, with a warning, rather than leave half a file", () => {
        const decision = decideQueuedImport({ id: "u2", status: "IMPORTED" }, { secondary: true }, locked);
        expect(decision.kind).toBe("import");
        expect(decision.kind === "import" && decision.warning).toContain("u2");
    });

    it("retries when the lock cannot be read", () => {
        expect(
            decideQueuedImport({ id: "u1", status: "UPLOADED" }, { secondary: false }, { kind: "unknown", reason: "x" })
        ).toEqual({ kind: "retry", reason: "x" });
    });
});
