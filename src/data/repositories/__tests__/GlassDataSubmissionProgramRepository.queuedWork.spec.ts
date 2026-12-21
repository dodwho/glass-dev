import { Future } from "../../../domain/entities/Future";
import { GlassDataSubmission } from "../../../domain/entities/GlassDataSubmission";
import { decideQueuedImport, readEditModeForQueuedWork } from "../../../domain/usecases/queuedWorkLock";
import { DataStoreClient } from "../../data-store/DataStoreClient";
import { GlassDataSubmissionProgramRepository } from "../GlassDataSubmissionProgramRepository";
import { fakeProgram } from "./fakeSubmissionsProgram";
import { submission } from "./glassDataSubmissionsContract";

/**
 * Queued work (an upload or a deletion that a server runs later) reads the submission through the program repository. With
 * Tracker ON a blocked history (rule 6, a wrong-stage decision) is an error of that read, the same shape as an outage. These
 * tests pin what the queued-work lock does with each: neither is ever "allowed"; both are "retry"; a blocked key leaves
 * "unknown" only when its history is repaired. That the retries are bounded is pinned where the attempts are counted
 * (`cliAsyncUploadsQueue.spec.ts`, `ProcessAsyncDeletionUseCase.spec.ts`).
 */
const repositoryFor = (program: ReturnType<typeof fakeProgram>) =>
    new GlassDataSubmissionProgramRepository(program.api, {
        listCollection: () => Future.success([]),
    } as unknown as DataStoreClient);

const KEY = { module: submission("x").module, orgUnit: "ou1", period: "2024" };
const at = (minute: number) => `2024-01-01T00:${String(minute).padStart(2, "0")}:00.000Z`;

/** Sent to WHO, approved, then a country-stage change back to COMPLETE: rule 6 blocks it. */
const returnedFromLock = (): GlassDataSubmission =>
    submission("ds1", {
        status: "COMPLETE",
        statusHistory: [
            { to: "NOT_COMPLETED", changedAt: at(0) },
            { from: "NOT_COMPLETED", to: "COMPLETE", changedAt: at(1) },
            { from: "COMPLETE", to: "PENDING_APPROVAL", changedAt: at(2) },
            { from: "PENDING_APPROVAL", to: "APPROVED", changedAt: at(3) },
            { from: "APPROVED", to: "COMPLETE", changedAt: at(4) },
        ],
    });

/** The same submission after WHO re-opened it in the module's own stage, then the country resubmitted. */
const reopened = (): GlassDataSubmission =>
    submission("ds1", {
        status: "PENDING_APPROVAL",
        statusHistory: [
            { to: "NOT_COMPLETED", changedAt: at(0) },
            { from: "NOT_COMPLETED", to: "COMPLETE", changedAt: at(1) },
            { from: "COMPLETE", to: "PENDING_APPROVAL", changedAt: at(2) },
            { from: "PENDING_APPROVAL", to: "NOT_COMPLETED", changedAt: at(3) },
            { from: "NOT_COMPLETED", to: "COMPLETE", changedAt: at(4) },
            { from: "COMPLETE", to: "PENDING_APPROVAL", changedAt: at(5) },
        ],
    });

const upload = { id: "u1", status: "UPLOADED" as const };

describe("queued work and a Tracker-blocked history", () => {
    it("a blocked key is an error of the read, so the lock says unknown and the import is retried, never run", async () => {
        const repository = repositoryFor(fakeProgram([returnedFromLock()]));

        const read = await repository
            .getSpecificDataSubmission(KEY.module, KEY.orgUnit, KEY.period)
            .toPromise()
            .catch(String);
        expect(String(read)).toMatch(/block/i);

        const check = await readEditModeForQueuedWork(repository, KEY).toPromise();
        expect(check.kind).toBe("unknown");
        for (const secondary of [false, true]) {
            const decision = decideQueuedImport(upload, { secondary }, check);
            expect(decision.kind).toBe("retry");
        }
        expect(decideQueuedImport({ id: "u1", status: "IMPORTED" }, { secondary: true }, check).kind).toBe("retry");
    });

    it("an outage reads the same way as a block: unknown, retry; the difference is only that it ends by itself", async () => {
        let failing = true;
        const program = fakeProgram([reopened()], { searchFails: () => failing });
        const repository = repositoryFor(program);

        const during = await readEditModeForQueuedWork(repository, KEY).toPromise();
        expect(during.kind).toBe("unknown");
        expect(decideQueuedImport(upload, { secondary: false }, during).kind).toBe("retry");

        failing = false;
        const after = await readEditModeForQueuedWork(repository, KEY).toPromise();
        expect(after.kind).toBe("refused");
        expect(decideQueuedImport(upload, { secondary: false }, after).kind).toBe("refuse");
    });

    it("legitimate WHO reopen then country resubmit is readable (not blocked), and is refused as locked, not retried", async () => {
        const check = await readEditModeForQueuedWork(repositoryFor(fakeProgram([reopened()])), KEY).toPromise();

        expect(check.kind).toBe("refused");
    });

    it("a submission WHO reopened and the country has not yet resubmitted is editable: queued work imports", async () => {
        const open = reopened();
        open.status = "COMPLETE";
        open.statusHistory = open.statusHistory.slice(0, 5);
        const check = await readEditModeForQueuedWork(repositoryFor(fakeProgram([open])), KEY).toPromise();

        expect(check).toEqual({ kind: "allowed" });
        expect(decideQueuedImport(upload, { secondary: false }, check)).toEqual({ kind: "import" });
    });
});
