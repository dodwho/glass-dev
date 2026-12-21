import { Future, FutureData } from "../entities/Future";
import { checkEditMode, EditModeCheck } from "../entities/GlassDataSubmission";
import { GlassUploads } from "../entities/GlassUploads";
import { GlassDataSubmissionsRepository } from "../repositories/GlassDataSubmissionRepository";
import { DataSubmissionKey } from "./ensureEditMode";

/**
 * The edit-mode check of one submission key for work that a server runs later. A failed read (a blocked key included)
 * is "unknown", never "allowed".
 */
export function readEditModeForQueuedWork(
    repository: GlassDataSubmissionsRepository,
    { module, orgUnit, period }: DataSubmissionKey
): FutureData<EditModeCheck> {
    return repository
        .getSpecificDataSubmission(module, orgUnit, period)
        .map(checkEditMode)
        .flatMapError(error =>
            Future.success<EditModeCheck, string>({
                kind: "unknown",
                reason: `the data submission could not be read: ${error}`,
            })
        );
}

export type QueuedImportDecision =
    | { kind: "import"; warning?: string }
    | { kind: "refuse"; reason: string }
    | { kind: "retry"; reason: string };

/**
 * A file queued while its submission was editable is imported later by the upload server: by then the submission may
 * have been sent to WHO or approved. As for queued deletions (ProcessAsyncDeletionUseCase), the import goes on only while
 * every stored entry for the key is in edit mode. A locked submission refuses it for good: kept for later, it would run
 * whenever the submission reopens, with nobody deciding again. Unknown is retried (an attempt is counted).
 *
 * One exception: a SAMPLE entry whose record is already IMPORTED has started sending its values (see
 * getQueuedUploadRefusal). Stopping it would leave part of a file in DHIS2, so it is finished, with a warning.
 */
export function decideQueuedImport(
    upload: Pick<GlassUploads, "id" | "status">,
    options: { secondary: boolean },
    check: EditModeCheck
): QueuedImportDecision {
    if (check.kind === "allowed") return { kind: "import" };
    if (check.kind === "unknown") return { kind: "retry", reason: check.reason };
    if (options.secondary && upload.status === "IMPORTED") {
        return {
            kind: "import",
            warning: `the import of upload ${upload.id} had already started and is finished, although ${check.reason}: tell the GLASS team`,
        };
    }
    return { kind: "refuse", reason: check.reason };
}
