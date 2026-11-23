import {
    AsyncUploadProgress,
    ASYNC_UPLOAD_STALE_AFTER_MS,
    isInterrupted,
    StoredAsyncUploadProgress,
} from "../../../entities/AsyncUploadProgress";
import { Future, FutureData } from "../../../entities/Future";
import { GlassAsyncUpload } from "../../../entities/GlassAsyncUploads";
import { generateId, Id } from "../../../entities/Ref";
import { AsyncUploadProgressRepository } from "../../../repositories/AsyncUploadProgressRepository";
import { GlassUploadsRepository } from "../../../repositories/GlassUploadsRepository";
import { TrackerRepository } from "../../../repositories/TrackerRepository";
import consoleLogger from "../../../../utils/consoleLogger";
import { undoAsyncUploadImport } from "./undoAsyncUploadImport";

type Repositories = {
    asyncUploadProgressRepository: AsyncUploadProgressRepository;
    trackerRepository: TrackerRepository;
    glassUploadsRepository: GlassUploadsRepository;
};

/**
 * Keeps the progress record of one async upload import: tracked entity ids are recorded before they are
 * sent, a heartbeat shows the import is alive, and undo() removes whatever a failed import created.
 */
export class AsyncUploadProgressTracker {
    private constructor(private repositories: Repositories, private progress: AsyncUploadProgress) {}

    /** Cleans up an earlier interrupted attempt of the same upload first; refuses if one is still running. */
    static start(
        repositories: Repositories,
        params: { uploadId: Id; orgUnit: Id; trackedEntityType: Id }
    ): FutureData<AsyncUploadProgressTracker> {
        const { asyncUploadProgressRepository } = repositories;

        return asyncUploadProgressRepository.get(params.uploadId).flatMap(previous => {
            if (previous && !isInterrupted(previous)) {
                return Future.error<string, AsyncUploadProgressTracker>(
                    `Upload ${params.uploadId} is already being imported by another process`
                );
            }

            const progress: AsyncUploadProgress = {
                ...params,
                runId: generateId(),
                state: "IN_PROGRESS",
                heartbeatAt: new Date().toISOString(),
                savedIdChunks: 0,
            };

            return (previous ? undoWithFallback(previous, repositories) : Future.success<void, string>(undefined))
                .flatMap(() => asyncUploadProgressRepository.save(progress))
                .map(() => new AsyncUploadProgressTracker(repositories, progress));
        });
    }

    heartbeat(): FutureData<void> {
        return this.update({});
    }

    /** Must complete before the tracked entities are sent, so they can always be found again. */
    recordTrackedEntityIds(trackedEntityIds: Id[]): FutureData<void> {
        const { uploadId, savedIdChunks } = this.progress;
        return this.repositories.asyncUploadProgressRepository
            .saveTrackedEntityIds(uploadId, savedIdChunks, trackedEntityIds)
            .flatMap(() => this.update({ savedIdChunks: savedIdChunks + 1 }));
    }

    /** For an import that sent nothing: the record is no longer needed. */
    finish(): FutureData<void> {
        return this.repositories.asyncUploadProgressRepository.remove(this.progress);
    }

    /** For a successful import: kept until the upload's final status is saved, see removeCompletedProgress. */
    complete(): FutureData<void> {
        return this.update({ state: "COMPLETED" });
    }

    undo(): FutureData<void> {
        return undoWithFallback(this.progress, this.repositories);
    }

    // Aborts if the record is gone or belongs to another run: a recovery process has taken this import over.
    private update(changes: Partial<AsyncUploadProgress>): FutureData<void> {
        const { asyncUploadProgressRepository } = this.repositories;

        return asyncUploadProgressRepository.get(this.progress.uploadId).flatMap(current => {
            if (current?.runId !== this.progress.runId) {
                return Future.error(`Import of upload ${this.progress.uploadId} was taken over by a recovery process`);
            }
            const progress = { ...this.progress, ...changes, heartbeatAt: new Date().toISOString() };
            return asyncUploadProgressRepository.save(progress).map(() => {
                this.progress = progress;
            });
        });
    }
}

/**
 * Undoes an import; if that fails the record is flagged so the next run of the async upload process retries
 * the undo before anything else, and the error is passed on.
 */
function undoWithFallback(progress: AsyncUploadProgress, repositories: Repositories): FutureData<void> {
    return undoAsyncUploadImport(progress, repositories).flatMapError(error => {
        consoleLogger.error(`Undo of upload ${progress.uploadId} failed and will be retried: ${error}`);
        return repositories.asyncUploadProgressRepository
            .save({ ...progress, state: "UNDO_REQUIRED" })
            .flatMapError(() => Future.success<void, string>(undefined))
            .flatMap(() => Future.error<string, void>(`Import could not be undone yet: ${error}`));
    });
}

/** Called once the final status of a successfully imported upload has been saved. */
export function removeCompletedProgress(
    asyncUploadProgressRepository: AsyncUploadProgressRepository,
    uploadId: Id
): FutureData<void> {
    return asyncUploadProgressRepository
        .get(uploadId)
        .flatMap(progress =>
            progress?.state === "COMPLETED"
                ? asyncUploadProgressRepository.remove(progress)
                : Future.success<void, string>(undefined)
        );
}

/**
 * An upload whose import has finished (its progress record is COMPLETED) must never be marked as failed, however
 * many attempts it has used: its data is in DHIS2, and a failed mark invites the country to upload the file again,
 * which would store every patient twice. Such an upload goes on being retried; the retry imports nothing, it only
 * reads the saved summaries and saves the final status. An UNKNOWN record is treated the same way: the import may
 * have finished, and its retry imports nothing either (the import refuses to start while the record is unusable).
 * A retry that can never succeed (upload deleted meanwhile, summary unreadable, record unusable) must not run for
 * ever: after COMPLETED_RETRY_FACTOR times the attempts, the upload leaves the queue without a failed mark (toDrop);
 * its record is kept as evidence.
 */
export const COMPLETED_RETRY_FACTOR = 3;

export function splitByMaxAttempts(
    asyncUploads: GlassAsyncUpload[],
    progresses: StoredAsyncUploadProgress[],
    maxAttempts: number
): { toFail: Id[]; toDrop: Id[]; toContinue: GlassAsyncUpload[] } {
    const mayHaveFinished = new Set(
        progresses
            .filter(progress => progress.state === "COMPLETED" || progress.state === "UNKNOWN")
            .map(progress => progress.uploadId)
    );
    const outcome = (upload: GlassAsyncUpload) => {
        if (!mayHaveFinished.has(upload.uploadId)) return upload.attempts >= maxAttempts ? "fail" : "continue";
        return upload.attempts >= maxAttempts * COMPLETED_RETRY_FACTOR ? "drop" : "continue";
    };
    const idsWith = (wanted: string) =>
        asyncUploads.filter(upload => outcome(upload) === wanted).map(upload => upload.uploadId);

    return {
        toFail: idsWith("fail"),
        toDrop: idsWith("drop"),
        toContinue: asyncUploads.filter(upload => outcome(upload) === "continue"),
    };
}

export type ImportProgress = { state: "COMPLETED" | "NOT_COMPLETED" } | { state: "UNKNOWN"; problem: string };

/** Same rule for one upload: only NOT_COMPLETED may be marked failed. A record that cannot be used is UNKNOWN. */
export function importProgressOf(
    asyncUploadProgressRepository: AsyncUploadProgressRepository,
    uploadId: Id
): FutureData<ImportProgress> {
    return asyncUploadProgressRepository
        .get(uploadId)
        .map((progress): ImportProgress => ({ state: progress?.state === "COMPLETED" ? "COMPLETED" : "NOT_COMPLETED" }))
        .flatMapError(problem =>
            Future.success<ImportProgress, string>({ state: "UNKNOWN", problem: String(problem) })
        );
}

/**
 * Undoes every import left behind by an interrupted or failed run. Returns the uploads that are now clean.
 * Each upload is handled on its own, so one failing undo does not stop the others.
 */
export function recoverInterruptedAsyncUploads(repositories: Repositories): FutureData<Id[]> {
    return repositories.asyncUploadProgressRepository.getAll().flatMap(progresses =>
        Future.sequential(
            progresses
                .filter((progress): progress is AsyncUploadProgress => isInterrupted(progress))
                .map(progress =>
                    undoWithFallback(progress, repositories)
                        .map(() => [progress.uploadId])
                        .flatMapError(() => Future.success<Id[], string>([]))
                )
        ).map(recovered => recovered.flat())
    );
}

export type StuckAsyncUploads = {
    /** Stopped while no progress record existed (file download, SAMPLE import, just after the record was removed). */
    retry: Id[];
    /** Imported, but the run stopped before saving the final status: the next run reads the saved summaries. */
    finish: Id[];
    /** Left UPLOADING before uploadingStartedAt existed: stamped now so a later run can tell if they are stuck. */
    stamp: Id[];
};

/**
 * Finds the queue items left UPLOADING by a run that stopped outside the reach of recoverInterruptedAsyncUploads.
 * An item with a live or interrupted IN_PROGRESS record, or an UNDO_REQUIRED one, is left to that recovery; one with
 * an UNKNOWN record is left alone (it has a record, so it is not "stopped while it had no progress record").
 */
export function findStuckAsyncUploads(
    asyncUploads: GlassAsyncUpload[],
    progresses: StoredAsyncUploadProgress[],
    now = new Date()
): StuckAsyncUploads {
    const isOlderThanStaleWindow = (timestamp: string) =>
        now.getTime() - new Date(timestamp).getTime() > ASYNC_UPLOAD_STALE_AFTER_MS;
    const stuck: StuckAsyncUploads = { retry: [], finish: [], stamp: [] };

    asyncUploads
        .filter(asyncUpload => asyncUpload.status === "UPLOADING")
        .forEach(({ uploadId, uploadingStartedAt }) => {
            const progress = progresses.find(progress => progress.uploadId === uploadId);
            if (progress) {
                // A COMPLETED record was last written when the import finished, whenever the upload started.
                if (progress.state === "COMPLETED" && isOlderThanStaleWindow(progress.heartbeatAt)) {
                    stuck.finish.push(uploadId);
                }
            } else if (!uploadingStartedAt) {
                stuck.stamp.push(uploadId);
            } else if (isOlderThanStaleWindow(uploadingStartedAt)) {
                stuck.retry.push(uploadId);
            }
        });

    return stuck;
}
