import { vi } from "vitest";
import { Future, FutureData } from "../../entities/Future";
import { GlassAsyncDeletion, GlassAsyncDeletionStatus } from "../../entities/GlassAsyncDeletions";
import { DataSubmissionStatusTypes, GlassDataSubmission } from "../../entities/GlassDataSubmission";
import { GlassUploads } from "../../entities/GlassUploads";
import { Id } from "../../entities/Ref";
import { GlassAsyncDeletionsRepository } from "../../repositories/GlassAsyncDeletionsRepository";
import { GlassDataSubmissionsRepository } from "../../repositories/GlassDataSubmissionRepository";
import { GlassUploadsRepository } from "../../repositories/GlassUploadsRepository";
import { Maybe } from "../../../utils/ts-utils";
import { UploadDeleted } from "../DeleteDocumentInfoByUploadIdUseCase";
import { GetRequestedAsyncDeletionsUseCase } from "../GetRequestedAsyncDeletionsUseCase";
import { ProcessAsyncDeletionUseCase, QueuedDeletion, UploadPair } from "../ProcessAsyncDeletionUseCase";

const REQUEST = { requestedBy: "fra.user", requestedAt: "2026-11-06T10:00:00.000Z", reason: "wrong file" };
const MAX_ATTEMPTS = 3;
const RIS = "risUpload01";
const SAMPLE = "smpUpload01";

function upload(id: string, overrides: Partial<GlassUploads> = {}): GlassUploads {
    return {
        id,
        orgUnit: "FRA",
        module: "amrModule1",
        period: "2024",
        fileType: "RIS",
        fileName: `${id}.csv`,
        fileId: `file-${id}`,
        status: "VALIDATED",
        correspondingRisUploadId: "",
        deletionRequest: REQUEST,
        ...overrides,
    } as GlassUploads;
}

const ris = (overrides: Partial<GlassUploads> = {}) => upload(RIS, overrides);
const sample = (overrides: Partial<GlassUploads> = {}) =>
    upload(SAMPLE, { fileType: "SAMPLE", correspondingRisUploadId: RIS, ...overrides });

function queued(base: GlassUploads, attempts = 0, moduleName: QueuedDeletion["moduleName"] = "AMR"): QueuedDeletion {
    return { ...base, attempts, moduleName };
}

function submission(status: DataSubmissionStatusTypes, id = "submission1"): GlassDataSubmission {
    return { id, module: "amrModule1", orgUnit: "FRA", period: "2024", status, statusHistory: [] };
}

const pending = (uploadId: string, attempts = 0): GlassAsyncDeletion => ({ uploadId, attempts, status: "PENDING" });

/** The shared deletion queue as the DataStore holds it: one list, every call reads it fresh. */
function fakeQueue(entries: GlassAsyncDeletion[]) {
    const queue = { entries: [...entries] };
    const writes: string[] = [];
    const repository: GlassAsyncDeletionsRepository = {
        getAsyncDeletions: () => Future.success(queue.entries),
        getById: id => Future.success(queue.entries.find(e => e.uploadId === id)),
        setToAsyncDeletions: id => {
            queue.entries = [...queue.entries, pending(id)];
            return Future.success(undefined);
        },
        removeAsyncDeletionById: id => {
            queue.entries = queue.entries.filter(e => e.uploadId !== id);
            return Future.success(undefined);
        },
        removeAsyncDeletions: ids => {
            writes.push(`queue remove ${ids.join(",")}`);
            queue.entries = queue.entries.filter(e => !ids.includes(e.uploadId));
            return Future.success(undefined);
        },
        setStatus: (ids, status: GlassAsyncDeletionStatus) => {
            queue.entries = queue.entries.map(e => (ids.includes(e.uploadId) ? { ...e, status } : e));
            return Future.success(undefined);
        },
        setLastSeenAt: () => Future.success(undefined),
        incrementAsyncDeletionAttemptsAndResetStatus: id => {
            queue.entries = queue.entries.map(e =>
                e.uploadId === id ? { ...e, attempts: e.attempts + 1, status: "PENDING" } : e
            );
            return Future.success(undefined);
        },
    };
    return { queue, repository, writes };
}

type Options = {
    queue: GlassAsyncDeletion[];
    /** What the RIS-to-SAMPLE look-up answers. Default: no SAMPLE upload. */
    sampleOfRis?: (risUploadId: Id, orgUnit: Id) => FutureData<Maybe<GlassUploads>>;
    /** What the SAMPLE-to-RIS look-up answers. Default: no such event. */
    risOfSample?: () => FutureData<Maybe<GlassUploads>>;
    submissions?: () => FutureData<GlassDataSubmission[]>;
    dataDeleted?: boolean;
    statusWarning?: string;
};

function build(options: Options) {
    const { queue, repository: glassAsyncDeletionsRepository, writes } = fakeQueue(options.queue);
    const setMultipleErrorAsyncDeleting = vi.fn((ids: Id[]) => {
        writes.push(`flag ${ids.join(",")}`);
        return Future.success<void, string>(undefined);
    });
    // Only these calls exist: any other write to an upload (a cleared request, a status) would throw.
    const glassUploadsRepository = {
        getByCorrespondingRisUploadId: vi.fn(options.sampleOfRis ?? (() => Future.success(undefined))),
        getByIdIncludingDeleted: vi.fn(options.risOfSample ?? (() => Future.success(undefined))),
        setMultipleErrorAsyncDeleting,
    } as unknown as GlassUploadsRepository;
    const getSpecificDataSubmission = vi.fn(
        options.submissions ?? (() => Future.success<GlassDataSubmission[], string>([submission("NOT_COMPLETED")]))
    );
    const glassDataSubmissionRepository = { getSpecificDataSubmission } as unknown as GlassDataSubmissionsRepository;
    const deleteData = vi.fn((_pair: UploadPair) => Future.success<boolean, string>(options.dataDeleted ?? true));
    const deleteUploadRecord = vi.fn((_upload: GlassUploads) =>
        Future.success<UploadDeleted, string>({ statusWarning: options.statusWarning })
    );
    const useCase = new ProcessAsyncDeletionUseCase(
        { glassAsyncDeletionsRepository, glassUploadsRepository, glassDataSubmissionRepository },
        { deleteData, deleteUploadRecord }
    );
    return {
        useCase,
        queue,
        writes,
        deleteData,
        deleteUploadRecord,
        setMultipleErrorAsyncDeleting,
        getSpecificDataSubmission,
        glassAsyncDeletionsRepository,
        glassUploadsRepository,
    };
}

const run = (built: ReturnType<typeof build>, item: QueuedDeletion) =>
    built.useCase.execute(item, MAX_ATTEMPTS).toPromise();

function expectNothingDeleted(built: ReturnType<typeof build>) {
    expect(built.deleteData).not.toHaveBeenCalled();
    expect(built.deleteUploadRecord).not.toHaveBeenCalled();
}

describe("ProcessAsyncDeletionUseCase", () => {
    beforeEach(() => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        vi.spyOn(console, "warn").mockImplementation(() => {});
        vi.spyOn(console, "debug").mockImplementation(() => {});
    });
    afterEach(() => vi.restoreAllMocks());

    describe("submission status, re-checked just before deleting (B-16 A)", () => {
        it.each<DataSubmissionStatusTypes>(["NOT_COMPLETED", "COMPLETE", "REJECTED", "UPDATE_REQUEST_ACCEPTED"])(
            "deletes while the submission is %s (edit mode: the statuses in which the app offers Delete)",
            async status => {
                const built = build({ queue: [pending(RIS)], submissions: () => Future.success([submission(status)]) });

                expect((await run(built, queued(ris()))).kind).toBe("deleted");
                expect(built.getSpecificDataSubmission).toHaveBeenCalledWith("amrModule1", "FRA", "2024");
            }
        );

        it("refuses a request made while editable when the submission was submitted before the server ran", async () => {
            // The browser queued the deletion while the submission was NOT_COMPLETED; it was then submitted.
            const built = build({
                queue: [pending(RIS)],
                submissions: () => Future.success([submission("PENDING_APPROVAL")]),
            });

            const result = await run(built, queued(ris()));

            expect(result).toEqual({
                kind: "closed",
                reason: "refused: the data submission submission1 is PENDING_APPROVAL, not open for changes",
                uploadIds: [RIS],
            });
            expectNothingDeleted(built);
            expect(built.setMultipleErrorAsyncDeleting).toHaveBeenCalledWith([RIS]);
            expect(built.queue.entries).toEqual([]);
        });

        it.each<DataSubmissionStatusTypes>(["PENDING_APPROVAL", "APPROVED", "PENDING_UPDATE_APPROVAL"])(
            "refuses for good while the submission is %s, whatever the attempts left",
            async status => {
                const built = build({ queue: [pending(RIS)], submissions: () => Future.success([submission(status)]) });

                expect((await run(built, queued(ris()))).kind).toBe("closed");
                expectNothingDeleted(built);
            }
        );

        it("refuses when any stored entry for the key is locked (duplicates fail closed)", async () => {
            const built = build({
                queue: [pending(RIS)],
                submissions: () =>
                    Future.success([submission("NOT_COMPLETED", "dup1"), submission("APPROVED", "dup2")]),
            });

            expect((await run(built, queued(ris()))).kind).toBe("closed");
            expectNothingDeleted(built);
        });

        it("retries, deleting nothing, when the submission cannot be read or does not exist", async () => {
            const unreadable = () => Future.error<string, GlassDataSubmission[]>("HTTP 502");
            const missing = () => Future.success<GlassDataSubmission[], string>([]);
            for (const submissions of [unreadable, missing]) {
                const built = build({ queue: [pending(RIS)], submissions });

                const result = await run(built, queued(ris()));

                expect(result.kind).toBe("retry");
                expectNothingDeleted(built);
                expect(built.setMultipleErrorAsyncDeleting).not.toHaveBeenCalled();
                expect(built.queue.entries).toEqual([pending(RIS, 1)]);
            }
        });

        it("closes after the last attempt when the submission stays unreadable", async () => {
            const built = build({
                queue: [pending(RIS, MAX_ATTEMPTS - 1)],
                submissions: () => Future.error("HTTP 502"),
            });

            const result = await built.useCase.execute(queued(ris(), MAX_ATTEMPTS - 1), MAX_ATTEMPTS).toPromise();

            expect(result.kind).toBe("closed");
            expectNothingDeleted(built);
        });
    });

    describe("outcomes of a request (B-16 B)", () => {
        it("success: deletes the pair and removes both queue entries", async () => {
            const built = build({
                queue: [pending(RIS), pending(SAMPLE)],
                sampleOfRis: () => Future.success(sample()),
            });

            const result = await run(built, queued(ris()));

            expect(result).toEqual({ kind: "deleted", uploadIds: [RIS, SAMPLE], statusWarnings: [] });
            expect(built.deleteUploadRecord.mock.calls.map(([u]) => u.id)).toEqual([RIS, SAMPLE]);
            expect(built.queue.entries).toEqual([]);
        });

        it("success with a status reset that failed: deleted, the warning is passed on (B-18)", async () => {
            const built = build({ queue: [pending(RIS)], statusWarning: "submission still COMPLETE" });

            expect(await run(built, queued(ris()))).toEqual({
                kind: "deleted",
                uploadIds: [RIS],
                statusWarnings: ["submission still COMPLETE"],
            });
        });

        it("deleted, status reset failed, then the queue entry cannot be removed: still deleted, warning kept, never retried (B-18)", async () => {
            const built = build({ queue: [pending(RIS)], statusWarning: "submission still COMPLETE" });
            built.glassAsyncDeletionsRepository.removeAsyncDeletions = () => Future.error("HTTP 503");

            expect(await run(built, queued(ris()))).toEqual({
                kind: "deleted",
                uploadIds: [RIS],
                statusWarnings: ["submission still COMPLETE"],
                queueNotRemoved: `the queue entries of ${RIS} could not be removed (HTTP 503)`,
            });
            // No attempt counted and no error flag: the entry stays DELETING until the stale reset, after which the
            // queue reader no longer finds the deleted upload and drops the entry.
            expect(built.queue.entries).toEqual([{ ...pending(RIS), status: "DELETING" }]);
            expect(built.setMultipleErrorAsyncDeleting).not.toHaveBeenCalled();
            expect(built.deleteData).toHaveBeenCalledTimes(1);
        });

        it("retryable failure: one attempt counted, back to PENDING, the reason returned", async () => {
            const built = build({ queue: [pending(RIS)], dataDeleted: false });

            expect(await run(built, queued(ris()))).toEqual({
                kind: "retry",
                reason: "deleting the data reported an error",
            });
            expect(built.queue.entries).toEqual([pending(RIS, 1)]);
            expect(built.deleteUploadRecord).not.toHaveBeenCalled();
        });

        it("retries are bounded: the last attempt closes the request with the reason", async () => {
            const built = build({ queue: [pending(RIS, MAX_ATTEMPTS - 1)], dataDeleted: false });

            const result = await built.useCase.execute(queued(ris(), MAX_ATTEMPTS - 1), MAX_ATTEMPTS).toPromise();

            expect(result).toEqual({
                kind: "closed",
                reason: "used all 3 attempts, the last one: deleting the data reported an error",
                uploadIds: [RIS],
            });
            expect(built.queue.entries).toEqual([]);
        });

        it("an unexpected error is a retry, never a crash and never a stuck DELETING entry", async () => {
            const built = build({ queue: [pending(RIS)] });
            built.deleteData.mockReturnValueOnce(Future.error("socket hang up"));

            expect((await run(built, queued(ris()))).kind).toBe("retry");
            expect(built.queue.entries).toEqual([pending(RIS, 1)]);
        });

        it("closing writes the error flag before removing the queue entry, and keeps the request", async () => {
            const built = build({
                queue: [pending(RIS), pending(SAMPLE)],
                sampleOfRis: () => Future.success(sample()),
                submissions: () => Future.success([submission("APPROVED")]),
            });

            await run(built, queued(ris()));

            // Flag first: if the second write fails, the queue reader still drops the entries (closedUploads).
            expect(built.writes).toEqual([`flag ${RIS},${SAMPLE}`, `queue remove ${RIS},${SAMPLE}`]);
        });

        it("a closed request cannot run again: a new queue entry for it is dropped and the upload left untouched", async () => {
            const closed = { ...ris(), errorAsyncDeleting: true };
            const { repository: glassAsyncDeletionsRepository, queue } = fakeQueue([pending(RIS)]);
            const glassUploadsRepository = {
                getByIds: () => Future.success([closed]),
            } as unknown as GlassUploadsRepository;

            const result = await new GetRequestedAsyncDeletionsUseCase({
                glassAsyncDeletionsRepository,
                glassUploadsRepository,
            })
                .execute()
                .toPromise();

            expect(result.asyncUploadsToDelete).toEqual([]);
            expect(result.queuedUploads).toEqual([]);
            expect(result.closedUploads.map(u => u.id)).toEqual([RIS]);
            expect(queue.entries).toEqual([]);
        });

        it("a second process holding an old copy of the queue does nothing once the request is closed", async () => {
            const built = build({ queue: [pending(RIS)], submissions: () => Future.success([submission("APPROVED")]) });
            const staleCopy = queued(ris());

            expect((await run(built, staleCopy)).kind).toBe("closed");
            built.deleteData.mockClear();

            expect(await run(built, staleCopy)).toEqual({ kind: "skipped" });
            expect(built.deleteData).not.toHaveBeenCalled();
            expect(built.setMultipleErrorAsyncDeleting).toHaveBeenCalledTimes(1);
        });

        it("a second process does nothing after the first deleted the upload", async () => {
            const built = build({ queue: [pending(RIS)] });

            expect((await run(built, queued(ris()))).kind).toBe("deleted");
            expect(await run(built, queued(ris()))).toEqual({ kind: "skipped" });
            expect(built.deleteData).toHaveBeenCalledTimes(1);
        });

        it("KNOWN LIMIT, no lock is claimed: two processes that both read PENDING before either writes DELETING both delete", async () => {
            // The DataStore has no compare-and-set: the re-read and the DELETING write only narrow the window.
            const built = build({ queue: [pending(RIS)] });
            const readBeforeTheOtherWrote = {
                ...built.glassAsyncDeletionsRepository,
                getById: () => Future.success<Maybe<GlassAsyncDeletion>, string>(pending(RIS)),
            };
            const second = new ProcessAsyncDeletionUseCase(
                {
                    glassAsyncDeletionsRepository: readBeforeTheOtherWrote,
                    glassUploadsRepository: { getByCorrespondingRisUploadId: () => Future.success(undefined) },
                    glassDataSubmissionRepository: {
                        getSpecificDataSubmission: () => Future.success([submission("NOT_COMPLETED")]),
                    },
                } as unknown as ConstructorParameters<typeof ProcessAsyncDeletionUseCase>[0],
                { deleteData: built.deleteData, deleteUploadRecord: built.deleteUploadRecord }
            );

            await run(built, queued(ris()));
            await second.execute(queued(ris()), MAX_ATTEMPTS).toPromise();

            expect(built.deleteData).toHaveBeenCalledTimes(2);
        });
    });

    describe("RIS/SAMPLE partner look-up (B-16 C)", () => {
        it("no partner exists: the RIS is deleted alone, as before", async () => {
            const built = build({ queue: [pending(RIS)], sampleOfRis: () => Future.success(undefined) });

            expect((await run(built, queued(ris()))).kind).toBe("deleted");
            expect(built.deleteData).toHaveBeenCalledWith({ primary: queued(ris()), secondary: undefined });
        });

        it("partner exists: both files are deleted together", async () => {
            const built = build({ queue: [pending(RIS)], sampleOfRis: () => Future.success(sample()) });

            await run(built, queued(ris()));

            expect(built.deleteData).toHaveBeenCalledWith({ primary: queued(ris()), secondary: sample() });
        });

        it("queued SAMPLE: its RIS is found, also when soft-deleted it counts as no partner", async () => {
            const withRis = build({ queue: [pending(SAMPLE)], risOfSample: () => Future.success(ris()) });
            await run(withRis, queued(sample()));
            expect(withRis.deleteData).toHaveBeenCalledWith({ primary: ris(), secondary: queued(sample()) });

            const risGone = build({
                queue: [pending(SAMPLE)],
                risOfSample: () => Future.success({ ...ris(), deleted: true }),
            });
            await run(risGone, queued(sample()));
            expect(risGone.deleteData).toHaveBeenCalledWith({ primary: undefined, secondary: queued(sample()) });
        });

        it.each([
            ["RIS", () => queued(ris()), { sampleOfRis: () => Future.error<string, Maybe<GlassUploads>>("HTTP 502") }],
            [
                "SAMPLE",
                () => queued(sample()),
                { risOfSample: () => Future.error<string, Maybe<GlassUploads>>("HTTP 502") },
            ],
        ] as const)(
            "queued %s, look-up fails: neither file is deleted and the entry is retried",
            async (_, item, lookup) => {
                const built = build({ queue: [pending(item().id)], ...lookup });

                const result = await run(built, item());

                expect(result.kind).toBe("retry");
                expect(result.kind === "retry" && result.reason).toContain("could not be looked up, nothing deleted");
                expectNothingDeleted(built);
                expect(built.setMultipleErrorAsyncDeleting).not.toHaveBeenCalled();
                expect(built.queue.entries).toEqual([pending(item().id, 1)]);
            }
        );

        it("retry after the look-up recovers deletes the whole pair", async () => {
            let lookups = 0;
            const built = build({
                queue: [pending(RIS), pending(SAMPLE)],
                sampleOfRis: () => (++lookups === 1 ? Future.error("HTTP 502") : Future.success(sample())),
            });

            expect((await run(built, queued(ris()))).kind).toBe("retry");
            const retried = await run(built, queued(ris(), 1));

            expect(retried).toEqual({ kind: "deleted", uploadIds: [RIS, SAMPLE], statusWarnings: [] });
            expect(built.deleteData).toHaveBeenCalledTimes(1);
            expect(built.deleteData).toHaveBeenCalledWith({ primary: queued(ris(), 1), secondary: sample() });
        });

        it("a partner whose deletion is already closed refuses the pair instead of splitting it", async () => {
            const built = build({
                queue: [pending(RIS)],
                sampleOfRis: () => Future.success({ ...sample(), errorAsyncDeleting: true }),
            });

            expect((await run(built, queued(ris()))).kind).toBe("closed");
            expectNothingDeleted(built);
        });

        it("looks for the partner in the queued upload's own country", async () => {
            const built = build({ queue: [pending(RIS)], sampleOfRis: () => Future.success(sample()) });

            await run(built, queued(ris({ orgUnit: "FRA" })));

            const lookup = built.glassUploadsRepository.getByCorrespondingRisUploadId as ReturnType<typeof vi.fn>;
            expect(lookup).toHaveBeenCalledWith(RIS, "FRA");
        });

        describe("N-1: the partner look-up is scoped to the country", () => {
            const IMPOSTOR = sample({ id: "impostor01", orgUnit: "DEU" });
            const OTHER = sample({ id: "smpUpload02" });
            const lookupOver = (stored: GlassUploads[]) => (risId: Id, orgUnit: Id) => {
                const found = stored.filter(u => u.correspondingRisUploadId === risId && u.orgUnit === orgUnit);
                return found.length > 1
                    ? Future.error<string, Maybe<GlassUploads>>("ambiguous partner")
                    : Future.success<Maybe<GlassUploads>, string>(found[0]);
            };
            const buildOver = (stored: GlassUploads[]) =>
                build({ queue: [pending(RIS), pending(SAMPLE)], sampleOfRis: lookupOver(stored) });

            it.each([
                ["foreign record first", [IMPOSTOR, sample()]],
                ["foreign record last", [sample(), IMPOSTOR]],
            ])("the country's own SAMPLE is deleted with the RIS (%s)", async (_, stored) => {
                const built = buildOver(stored);

                const result = await run(built, queued(ris()));

                expect(result).toEqual({ kind: "deleted", uploadIds: [RIS, SAMPLE], statusWarnings: [] });
                expect(built.deleteData).toHaveBeenCalledWith({ primary: queued(ris()), secondary: sample() });
            });

            it("a record of another country alone is no partner: the RIS is deleted alone, the impostor untouched", async () => {
                const built = buildOver([IMPOSTOR]);

                await run(built, queued(ris()));

                expect(built.deleteData).toHaveBeenCalledWith({ primary: queued(ris()), secondary: undefined });
                expect(built.deleteUploadRecord.mock.calls.map(([u]) => u.id)).toEqual([RIS]);
            });

            it.each([
                ["in this order", [sample(), OTHER]],
                ["in the reverse order", [OTHER, sample()]],
            ])(
                "two SAMPLE candidates of the country: nothing is deleted, the entry is retried (%s)",
                async (_, stored) => {
                    const built = buildOver(stored);

                    const result = await run(built, queued(ris()));

                    expect(result.kind).toBe("retry");
                    expect(result.kind === "retry" && result.reason).toContain("ambiguous partner");
                    expectNothingDeleted(built);
                    expect(built.setMultipleErrorAsyncDeleting).not.toHaveBeenCalled();
                    expect(built.queue.entries).toEqual([pending(RIS, 1), pending(SAMPLE)]);
                }
            );

            it("a look-up that hands back another country's record is not trusted: nothing is deleted, retried", async () => {
                const built = build({ queue: [pending(RIS)], sampleOfRis: () => Future.success(IMPOSTOR) });

                const result = await run(built, queued(ris()));

                expect(result.kind).toBe("retry");
                expect(result.kind === "retry" && result.reason).toContain("another country");
                expectNothingDeleted(built);
                expect(built.queue.entries).toEqual([pending(RIS, 1)]);
            });

            it("a queued SAMPLE whose named RIS belongs to another country: nothing is deleted, retried", async () => {
                // Same id, period, module and deletion request as the real RIS: only the country differs.
                const foreignRis = ris({ orgUnit: "DEU" });
                const built = build({ queue: [pending(SAMPLE)], risOfSample: () => Future.success(foreignRis) });

                const result = await run(built, queued(sample()));

                expect(result.kind).toBe("retry");
                expect(result.kind === "retry" && result.reason).toContain("another country");
                expectNothingDeleted(built);
                expect(built.queue.entries).toEqual([pending(SAMPLE, 1)]);
            });
        });

        it.each([
            ["of another period", { period: "2023" }],
            ["without its own deletion request", { deletionRequest: undefined }],
        ])("B-02 rule kept: a partner %s is left untouched", async (_, partnerOverrides) => {
            const built = build({ queue: [pending(RIS)], sampleOfRis: () => Future.success(sample(partnerOverrides)) });

            const result = await run(built, queued(ris()));

            expect(result).toEqual({ kind: "deleted", uploadIds: [RIS], statusWarnings: [] });
            expect(built.deleteData).toHaveBeenCalledWith({ primary: queued(ris()), secondary: undefined });
            expect(built.deleteUploadRecord.mock.calls.map(([u]) => u.id)).toEqual([RIS]);
        });
    });
});
