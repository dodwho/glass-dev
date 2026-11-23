import { Id } from "./Ref";

/**
 * Durable record of an async upload that is being imported into DHIS2. It is written before any data is
 * sent, together with the ids of every tracked entity about to be sent, so that the records of a failed
 * or interrupted import can always be found and removed: an upload is either imported entirely or not at all.
 * A COMPLETED record marks a finished import until its final status is saved, so a retry never re-imports it.
 */
export type AsyncUploadProgress = {
    uploadId: Id;
    runId: Id;
    orgUnit: Id;
    trackedEntityType: Id;
    state: "IN_PROGRESS" | "UNDO_REQUIRED" | "COMPLETED";
    heartbeatAt: string;
    savedIdChunks: number;
};

/**
 * A progress key that is there but cannot be used: unreadable, or not a valid record. Whether its import finished,
 * is running or left records behind is unknown, so it is never taken as finished, never as interrupted (nothing is
 * undone from it), never as "no record", and its upload is never marked failed (a failed mark invites the country to
 * upload again, beside whatever the import stored). An operator must look at it.
 */
export type UnknownAsyncUploadProgress = { uploadId: Id; state: "UNKNOWN"; problem: string };

export type StoredAsyncUploadProgress = AsyncUploadProgress | UnknownAsyncUploadProgress;

const STATES: string[] = ["IN_PROGRESS", "UNDO_REQUIRED", "COMPLETED"];

/** What makes a stored value unusable as the progress record of the key, or undefined when it can be used. */
export function progressRecordProblem(key: Id, value: unknown): string | undefined {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return "it is not a record";
    const record = value as Record<string, unknown>;
    const shown = (field: string) => JSON.stringify(record[field]) ?? "missing";

    if (record.uploadId !== key) return `its uploadId ${shown("uploadId")} is not the key`;
    if (typeof record.state !== "string" || !STATES.includes(record.state)) return `unknown state ${shown("state")}`;
    if (typeof record.heartbeatAt !== "string" || Number.isNaN(Date.parse(record.heartbeatAt))) {
        return `heartbeatAt ${shown("heartbeatAt")} is not a date`;
    }
    if (!Number.isInteger(record.savedIdChunks) || (record.savedIdChunks as number) < 0) {
        return `savedIdChunks ${shown("savedIdChunks")} is not a count`;
    }
    const missingId = ["runId", "orgUnit", "trackedEntityType"].find(
        field => typeof record[field] !== "string" || !record[field]
    );
    return missingId ? `${missingId} ${shown(missingId)} is not an id` : undefined;
}

/** An import whose record has not been updated for this long is assumed to have been interrupted. */
export const ASYNC_UPLOAD_STALE_AFTER_MS = 2 * 60 * 60 * 1000;

export function isInterrupted(progress: StoredAsyncUploadProgress, now = new Date()): boolean {
    switch (progress.state) {
        case "COMPLETED":
        case "UNKNOWN":
            return false;
        case "UNDO_REQUIRED":
            return true;
        case "IN_PROGRESS":
            return now.getTime() - new Date(progress.heartbeatAt).getTime() > ASYNC_UPLOAD_STALE_AFTER_MS;
    }
}
