import { Id } from "./Ref";

export type DataSubmissionStatusTypes =
    | "NOT_COMPLETED"
    | "COMPLETE"
    | "PENDING_APPROVAL"
    | "APPROVED"
    | "REJECTED"
    | "PENDING_UPDATE_APPROVAL"
    | "UPDATE_REQUEST_ACCEPTED";

export interface GlassDataSubmission {
    id: Id;
    module: string;
    orgUnit: string;
    period: string;
    status: DataSubmissionStatusTypes;
    statusHistory: StatusHistoryType[];
}

export type StatusHistoryType = {
    from?: DataSubmissionStatusTypes;
    to: DataSubmissionStatusTypes;
    changedAt: string;
    changedBy?: StatusChangedBy;
};

export type StatusChangedBy = { id: Id; username: string };

/** The statuses that allow uploads, deletions and questionnaire edits (the app's "edit mode"). */
export const EDIT_MODE_STATUSES: DataSubmissionStatusTypes[] = [
    "NOT_COMPLETED",
    "COMPLETE",
    "REJECTED",
    "UPDATE_REQUEST_ACCEPTED",
];

/** A status change is applied only while the stored status is one of `from`, so a stale page cannot overwrite it. */
export type StatusChange = { from: DataSubmissionStatusTypes[]; to: DataSubmissionStatusTypes };

export function statusConflictMessage(current: DataSubmissionStatusTypes, change: StatusChange): string {
    return `The data submission is now ${current}, so it cannot be changed to ${change.to}. It may have been changed meanwhile: please reload the page.`;
}

/**
 * The one submission for a module, country and period. Older app versions sometimes stored several; the most used
 * one (longest status history, then lowest id) is chosen, so every reader picks the same entry.
 */
export function pickDataSubmission(matches: GlassDataSubmission[]): GlassDataSubmission | undefined {
    // Stored entries are not validated, so a missing history counts as empty.
    const historyLength = (submission: GlassDataSubmission) => submission.statusHistory?.length ?? 0;
    return [...matches].sort(
        (a, b) => historyLength(b) - historyLength(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    )[0];
}

export function isSameDataSubmissionKey(a: GlassDataSubmission, b: GlassDataSubmission): boolean {
    return a.module === b.module && a.orgUnit === b.orgUnit && a.period === b.period;
}
