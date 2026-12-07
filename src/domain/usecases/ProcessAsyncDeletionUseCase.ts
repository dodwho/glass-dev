import { UseCase } from "../UseCase";
import { Future, FutureData } from "../entities/Future";
import { isPartnerToDelete } from "../entities/GlassAsyncDeletions";
import { checkEditMode, EditModeCheck } from "../entities/GlassDataSubmission";
import { GlassModuleName } from "../entities/GlassModule";
import { GlassUploads } from "../entities/GlassUploads";
import { Id } from "../entities/Ref";
import { GlassAsyncDeletionsRepository } from "../repositories/GlassAsyncDeletionsRepository";
import { GlassDataSubmissionsRepository } from "../repositories/GlassDataSubmissionRepository";
import { GlassUploadsRepository } from "../repositories/GlassUploadsRepository";
import { moduleProperties } from "../utils/ModuleProperties";
import { Maybe } from "../../utils/ts-utils";
import consoleLogger from "../../utils/consoleLogger";
import { UploadDeleted } from "./DeleteDocumentInfoByUploadIdUseCase";

export type QueuedDeletion = GlassUploads & { moduleName: GlassModuleName; attempts: number };

export type UploadPair = { primary: Maybe<GlassUploads>; secondary: Maybe<GlassUploads> };

/** The steps that change data, given by the deletion server so the decisions here can be tested without DHIS2. */
export type AsyncDeletionSteps = {
    /** Deletes the values or events of the pair's files. False: DHIS2 reported an error or a file was missing. */
    deleteData(pair: UploadPair): FutureData<boolean>;
    /** Deletes the upload event and its documents (DeleteDocumentInfoByUploadIdUseCase). */
    deleteUploadRecord(upload: GlassUploads): FutureData<UploadDeleted>;
};

/**
 * skipped: the entry was no longer PENDING when re-read (another run has it, or closed it).
 * deleted: data, uploads and documents deleted, queue entries removed; statusWarnings as in UploadDeleted.
 * queueNotRemoved: the entries could not be removed afterwards. They stay DELETING; after the stale reset the queue
 * reader no longer finds the deleted uploads and drops them, so nothing is deleted twice.
 * retry: nothing certain went wrong for good (a read failed, DHIS2 reported an error); one attempt counted.
 * closed: refused (submission locked, partner already closed) or out of attempts. errorAsyncDeleting is set on the
 * uploads and their queue entries are removed; the deletion request is kept as the record of who asked and why.
 */
export type AsyncDeletionResult =
    | { kind: "skipped" }
    | Deleted
    | { kind: "retry"; reason: string }
    | { kind: "closed"; reason: string; uploadIds: Id[] };

type Deleted = { kind: "deleted"; uploadIds: Id[]; statusWarnings: string[]; queueNotRemoved?: string };

type Decision = Deleted | { kind: "retry" | "refuse"; reason: string; pair?: UploadPair };

type PairFound = { kind: "pair"; pair: UploadPair } | { kind: "retry" | "refuse"; reason: string };

type PartnerRead = { partner: Maybe<GlassUploads> } | { lookupError: string };

/**
 * Processes one entry of the deletion queue.
 *
 * Concurrency: the entry is re-read just before the work and set to DELETING, which only narrows the window. The
 * DataStore has no compare-and-set, so two processes that both read PENDING before either writes DELETING can both
 * delete. What is guaranteed is one process at a time per cron line, nothing across lines or hosts.
 *
 * Closed is final in the app: errorAsyncDeleting disables Delete and the queue reader drops entries of such uploads
 * (GetRequestedAsyncDeletionsUseCase). Clearing the flag by hand on DHIS2 makes the recorded request runnable again.
 */
export class ProcessAsyncDeletionUseCase implements UseCase {
    constructor(
        private repositories: {
            glassAsyncDeletionsRepository: GlassAsyncDeletionsRepository;
            glassUploadsRepository: GlassUploadsRepository;
            glassDataSubmissionRepository: GlassDataSubmissionsRepository;
        },
        private steps: AsyncDeletionSteps
    ) {}

    public execute(queued: QueuedDeletion, maxAttempts: number): FutureData<AsyncDeletionResult> {
        const { glassAsyncDeletionsRepository } = this.repositories;

        return glassAsyncDeletionsRepository.getById(queued.id).flatMap(entry => {
            if (entry?.status !== "PENDING") {
                consoleLogger.debug(`Upload ${queued.id} is not pending deletion`);
                return Future.success<AsyncDeletionResult, string>({ kind: "skipped" });
            }
            consoleLogger.debug(
                `Deleting upload ${queued.id} from module ${queued.moduleName}, org unit ${queued.orgUnit} and period ${queued.period}, requested by ${queued.deletionRequest?.requestedBy} at ${queued.deletionRequest?.requestedAt} (reason: ${queued.deletionRequest?.reason})`
            );

            return glassAsyncDeletionsRepository
                .setStatus([queued.id], "DELETING")
                .flatMap(() => this.decide(queued))
                .flatMapError(error =>
                    Future.success<Decision, string>({ kind: "retry", reason: `unexpected error: ${error}` })
                )
                .flatMap(decision => this.record(queued, decision, maxAttempts));
        });
    }

    private decide(queued: QueuedDeletion): FutureData<Decision> {
        const decided = (decision: Decision) => Future.success<Decision, string>(decision);

        return this.findPair(queued).flatMap(found => {
            if (found.kind !== "pair") return decided(found);
            const { pair } = found;

            return this.checkSubmission(queued).flatMap(check => {
                if (check.kind === "unknown") return decided({ kind: "retry", reason: check.reason, pair });
                if (check.kind === "refused") return decided({ kind: "refuse", reason: check.reason, pair });

                return this.steps.deleteData(pair).flatMap(dataDeleted => {
                    if (!dataDeleted) {
                        return decided({ kind: "retry", reason: "deleting the data reported an error", pair });
                    }
                    const uploadIds = queueIdsOf(queued, pair);
                    // Once the records are deleted the outcome is "deleted" whatever happens to the queue write: a
                    // retry would hide the deletion and drop the STATUS NOT RESET warnings.
                    return this.deleteRecords(pair).flatMap(statusWarnings => {
                        const deleted: Deleted = { kind: "deleted", uploadIds, statusWarnings };
                        return this.repositories.glassAsyncDeletionsRepository
                            .removeAsyncDeletions(uploadIds)
                            .map((): Decision => deleted)
                            .flatMapError(error =>
                                decided({
                                    ...deleted,
                                    queueNotRemoved: `the queue entries of ${uploadIds.join(
                                        ", "
                                    )} could not be removed (${error})`,
                                })
                            );
                    });
                });
            });
        });
    }

    private record(queued: QueuedDeletion, decision: Decision, maxAttempts: number): FutureData<AsyncDeletionResult> {
        switch (decision.kind) {
            case "deleted":
                return Future.success(decision);
            case "refuse":
                return this.close(queued, `refused: ${decision.reason}`, decision.pair);
            case "retry":
                if (queued.attempts + 1 >= maxAttempts) {
                    return this.close(
                        queued,
                        `used all ${maxAttempts} attempts, the last one: ${decision.reason}`,
                        decision.pair
                    );
                }
                return this.repositories.glassAsyncDeletionsRepository
                    .incrementAsyncDeletionAttemptsAndResetStatus(queued.id)
                    .map((): AsyncDeletionResult => ({ kind: "retry", reason: decision.reason }));
        }
    }

    // The flag is written before the queue entries are removed: if the second write fails, the queue reader still
    // drops the entries, whereas the other order would leave a live request with no entry and no flag.
    private close(queued: QueuedDeletion, reason: string, pair: Maybe<UploadPair>): FutureData<AsyncDeletionResult> {
        const { glassAsyncDeletionsRepository, glassUploadsRepository } = this.repositories;
        const uploadIds = queueIdsOf(queued, pair);

        return glassUploadsRepository
            .setMultipleErrorAsyncDeleting(uploadIds)
            .flatMap(() => glassAsyncDeletionsRepository.removeAsyncDeletions(uploadIds))
            .map((): AsyncDeletionResult => ({ kind: "closed", reason, uploadIds }));
    }

    /**
     * A deletion requested while the data submission was editable runs later, on the server: by then the submission
     * may have been submitted or approved. It goes on only while every stored entry for the module, country and period
     * is in edit mode (the app's one edit-mode rule, checkEditMode). A locked status refuses it for good (kept for
     * later, the request would run whenever the submission reopens, with nobody deciding again); no entry at all, or a
     * failed read, is unknown and retried.
     */
    private checkSubmission(queued: QueuedDeletion): FutureData<EditModeCheck> {
        return this.repositories.glassDataSubmissionRepository
            .getSpecificDataSubmission(queued.module, queued.orgUnit, queued.period)
            .map(checkEditMode)
            .flatMapError(error =>
                Future.success<EditModeCheck, string>({
                    kind: "unknown",
                    reason: `the data submission could not be read: ${error}`,
                })
            );
    }

    private deleteRecords(pair: UploadPair): FutureData<string[]> {
        const uploads = [pair.primary, pair.secondary].flatMap(upload => (upload ? [upload] : []));
        return Future.sequential(uploads.map(upload => this.steps.deleteUploadRecord(upload))).map(results =>
            results.flatMap(({ statusWarning }) => (statusWarning ? [statusWarning] : []))
        );
    }

    /**
     * A RIS/SAMPLE pair is deleted together. A partner that does not exist (or is already deleted) leaves the queued
     * upload alone; a partner without its own request or of another period or module is left untouched. The partner
     * is searched in the queued upload's own country only. A failed or ambiguous look-up (or an answer from another
     * country) is a retry, never "no partner": that would delete one file of the pair and keep the other.
     */
    private findPair(queued: QueuedDeletion): FutureData<PairFound> {
        const module = moduleProperties.get(queued.moduleName);
        if (!module) return Future.error(`Module "${queued.moduleName}" is not defined in moduleProperties`);

        const isPrimaryFile = queued.fileType.toLowerCase() === module.primaryFileType.toLowerCase();
        const alone: UploadPair = isPrimaryFile
            ? { primary: queued, secondary: undefined }
            : { primary: undefined, secondary: queued };
        const pairOf = (pair: UploadPair): PairFound => ({ kind: "pair", pair });

        if (!module.isSecondaryFileApplicable || !module.isSecondaryRelated) {
            return Future.success(
                pairOf(module.isSecondaryRelated ? { primary: queued, secondary: undefined } : alone)
            );
        }

        return this.findPartner(queued, isPrimaryFile)
            .map((partner): PartnerRead => ({ partner }))
            .flatMapError(error => Future.success<PartnerRead, string>({ lookupError: String(error) }))
            .map((read): PairFound => {
                if ("lookupError" in read) {
                    return {
                        kind: "retry",
                        reason: `the partner of upload ${queued.id} could not be looked up, nothing deleted: ${read.lookupError}`,
                    };
                }
                const { partner } = read;
                if (!partner || partner.deleted) {
                    consoleLogger.debug(`Upload ${queued.id} has no partner to delete: deleting it alone`);
                    return pairOf(alone);
                }
                if (partner.orgUnit !== queued.orgUnit) {
                    // The look-up is scoped to the country, so this is not another country's record to skip: it means
                    // the answer cannot be trusted, and treating it as "no partner" would delete half of a pair.
                    return {
                        kind: "retry",
                        reason: `the partner of upload ${queued.id} came back from another country, nothing deleted`,
                    };
                }
                if (partner.errorAsyncDeleting) {
                    return {
                        kind: "refuse",
                        reason: `its partner ${partner.id} has a closed deletion (errorAsyncDeleting), so the pair is not split`,
                    };
                }
                if (!isPartnerToDelete(queued, partner)) {
                    consoleLogger.warn(
                        `Upload ${partner.id} is linked to ${queued.id} but has no deletion request, or another country, period or module: left untouched`
                    );
                    return pairOf(alone);
                }
                return pairOf(isPrimaryFile ? { ...alone, secondary: partner } : { ...alone, primary: partner });
            });
    }

    private findPartner(queued: QueuedDeletion, isPrimaryFile: boolean): FutureData<Maybe<GlassUploads>> {
        const { glassUploadsRepository } = this.repositories;
        if (isPrimaryFile) return glassUploadsRepository.getByCorrespondingRisUploadId(queued.id, queued.orgUnit);
        if (!queued.correspondingRisUploadId) return Future.success(undefined);
        return glassUploadsRepository.getByIdIncludingDeleted(queued.correspondingRisUploadId);
    }
}

/** The queued id and every upload of its pair: the queued row may be the SAMPLE of a RIS/SAMPLE pair. */
function queueIdsOf(queued: GlassUploads, pair: Maybe<UploadPair>): Id[] {
    const ids = [queued.id, pair?.primary?.id, pair?.secondary?.id].flatMap(id => (id ? [id] : []));
    return [...new Set(ids)];
}
