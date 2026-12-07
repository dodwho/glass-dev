import i18n from "../../locales";
import { GlassModule } from "./GlassModule";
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

/**
 * A submission that cannot be trusted but whose key can (MF-10): listed beside the others, never given a status, and
 * refused every upload and status change. `id` is the tracked entity uid, the reference a country quotes to support.
 * `diagnostic` is the full reason for WHO/admin tools only: no screen of the glass app renders it.
 */
export interface BlockedDataSubmission {
    id: Id;
    module: string;
    orgUnit: string;
    period: string;
    diagnostic: string;
}

/** What the two list reads return: the readable submissions, and the blocked ones that must stay visible. */
export interface DataSubmissionsRead {
    submissions: GlassDataSubmission[];
    blocked: BlockedDataSubmission[];
}

/** The only text a country sees for a blocked submission. */
export const BLOCKED_SUBMISSION_TEXT = "Blocked: needs GLASS support";

/** Country-safe error for any action on a blocked submission: the fixed text and the reference, nothing else. */
export function blockedMessage(blocked: Pick<BlockedDataSubmission, "id" | "period">): string {
    return `${BLOCKED_SUBMISSION_TEXT}. Please contact the GLASS team and quote reference ${blocked.id} (period ${blocked.period}).`;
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

/**
 * The one edit-mode rule, on the status code, never on its translated title. Stored entries are not validated, so the
 * status is taken as text: anything that is not an edit-mode status (an unknown or misspelt one too) is not editable.
 */
export function isEditModeStatus(status: string): boolean {
    return (EDIT_MODE_STATUSES as string[]).includes(status);
}

export type EditModeCheck = { kind: "allowed" } | { kind: "refused" | "unknown"; reason: string };

/**
 * Whether the stored entries of one submission key allow uploads and deletions: every entry must be in edit mode
 * (older app versions stored duplicates, and a locked one must not be overridden by the one a page picked). No entry
 * is "unknown": callers that cannot wait refuse it.
 */
export function checkEditMode(submissions: GlassDataSubmission[]): EditModeCheck {
    if (submissions.length === 0) return { kind: "unknown", reason: "no data submission found" };
    const locked = submissions.find(submission => !isEditModeStatus(submission.status));
    return locked
        ? { kind: "refused", reason: `the data submission ${locked.id} is ${locked.status}, not open for changes` }
        : { kind: "allowed" };
}

/** A status change is applied only while the stored status is one of `from`, so a stale page cannot overwrite it. */
export type StatusChange = { from: DataSubmissionStatusTypes[]; to: DataSubmissionStatusTypes };

export function statusConflictMessage(current: DataSubmissionStatusTypes, change: StatusChange): string {
    return `The data submission is now ${current}, so it cannot be changed to ${change.to}. It may have been changed meanwhile: please reload the page.`;
}

/** A status change that was sent and definitely refused: nothing was stored. */
export function statusChangeNotSavedMessage(id: string, reason: string): string {
    return `Data submission ${id}: the status change was not saved: ${reason}`;
}

/** A status change that was sent once and whose outcome is unknown: it may still be stored, so it is never repeated. */
export function statusChangeUnconfirmedMessage(id: string, reason: string): string {
    return (
        `Data submission ${id} could not be confirmed (${reason}). Reload the page ` +
        `and check its status before trying again; do not repeat the action.`
    );
}

/**
 * How a failed `changeStatus` ended, from its message, and the reason inside it: SENT_REFUSED and SENT_UNCONFIRMED are
 * the two texts above; any other failure (a read, a blocked chain, a status conflict) came before the write, so nothing
 * was sent.
 */
export function statusChangeFailureOf(error: string): {
    kind: "SENT_REFUSED" | "SENT_UNCONFIRMED" | "NOT_SENT";
    reason: string;
} {
    const refused = /^Data submission \S+: the status change was not saved: ([\s\S]*)$/.exec(error);
    if (refused) return { kind: "SENT_REFUSED", reason: refused[1] ?? "" };
    const unconfirmed = /^Data submission \S+ could not be confirmed \(([\s\S]*)\)\. Reload the page /.exec(error);
    if (unconfirmed) return { kind: "SENT_UNCONFIRMED", reason: unconfirmed[1] ?? "" };
    return { kind: "NOT_SENT", reason: error };
}

/**
 * What a user sees when the submission for a key was not prepared by the GLASS team. In Tracker mode a page load never
 * creates one (decision 7 Dec 2026): the operator command does. One fixed text, so a screen can tell this expected
 * case from a real failure.
 */
export function submissionNotPreparedMessage(): string {
    return i18n.t("This submission has not been prepared yet. Please contact the GLASS team.");
}

export function isSubmissionNotPrepared(error: string): boolean {
    return error === submissionNotPreparedMessage();
}

/** What History shows when some of its periods are not prepared (decision 7 Dec 2026). One text, whatever the count. */
export function historyNotPreparedMessage(): string {
    return i18n.t(
        "Some submissions aren’t ready yet. Contact the GLASS team if you need to upload for one of those periods."
    );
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

const MODULES_WITHOUT_OPEN_DATA_SUBMISSIONS = ["EGASP"];

/** The open-submissions list leaves out the modules that have no open-submission workflow (EGASP). */
export function withoutModulesWithoutOpenSubmissions(
    read: DataSubmissionsRead,
    modules: Pick<GlassModule, "id" | "name">[]
): DataSubmissionsRead {
    const excludedIds = modules
        .filter(module => MODULES_WITHOUT_OPEN_DATA_SUBMISSIONS.includes(module.name))
        .map(module => module.id);
    return {
        submissions: read.submissions.filter(({ module }) => !excludedIds.includes(module)),
        blocked: read.blocked.filter(({ module }) => !excludedIds.includes(module)),
    };
}

export function isSameDataSubmissionKey(a: GlassDataSubmission, b: GlassDataSubmission): boolean {
    return a.module === b.module && a.orgUnit === b.orgUnit && a.period === b.period;
}
