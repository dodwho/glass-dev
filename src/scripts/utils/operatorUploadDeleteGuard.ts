import { GlassUploads } from "../../domain/entities/GlassUploads";
import { Id } from "../../domain/entities/Ref";
import { Maybe } from "../../utils/ts-utils";

/**
 * Operator scripts that delete an upload record (delete_file_by_uploadId.ts, delete_documents_for_submission.ts, delete_amr_agg_documents_uploads_period_org_batchid.ts, which takes any module id) call
 * DeleteDocumentInfoByUploadIdUseCase, which deletes the upload and its id lists but never the imported data. The app,
 * the deletion server and the AMR aggregate scripts need that use case as it is (they delete the data first), so the
 * refusal lives here, at the scripts that take an arbitrary upload.
 *
 * An id list is the only way the app can find the records an import saved. A list that is not marked as deleted means
 * the data may still be in DHIS2 (or an import may still be running), and deleting the upload would lose its only index.
 * This is not a force option: delete the data through the app (which sets the flag) or leave the upload alone.
 *
 * Not decided here: an UPLOADED upload with no list at all. The app reads it as "never imported", and so does this
 * guard (it adds no refusal), but a historical one cannot be proved empty by that status alone.
 */
export function getUnresolvedUploadRefusal(upload: GlassUploads): Maybe<string> {
    const unresolved: string[] = [];
    if (upload.eventListFileId && !upload.eventListDataDeleted) unresolved.push("its list of imported records");
    if (upload.calculatedEventListFileId && !upload.calculatedEventListDataDeleted) {
        unresolved.push("its list of calculated records");
    }
    if (unresolved.length === 0) return undefined;
    return `Upload ${upload.id} (status ${upload.status}) was NOT deleted: ${unresolved.join(
        " and "
    )} is saved and its data is not marked as deleted, so the import's data may still be in DHIS2 and deleting the upload would lose the only list of it. For an AMC upload at UPLOADED (a failed bulk import) run amc_reconcile_upload.ts; otherwise delete the upload in the app, which deletes its data and the upload, or ask the GLASS team to check DHIS2.`;
}

export type GuardedDeleteOutcome<T> = { refusal: string } | { results: T[] };

/**
 * Reads every upload first and deletes none unless all of them pass, so a submission is never left half deleted. A read
 * that fails is a refusal: what the upload holds is then unknown. Nothing is written before the checks are done.
 * deleteOne gets the upload as read: one already deleted (a run that failed on its documents) must not be written again.
 */
export async function deleteUploadsIfResolved<T>(params: {
    uploadIds: Id[];
    getUpload: (id: Id) => Promise<GlassUploads>;
    deleteOne: (id: Id, upload: GlassUploads) => Promise<T>;
}): Promise<GuardedDeleteOutcome<T>> {
    const { uploadIds, getUpload, deleteOne } = params;
    const uploads: { id: Id; upload: GlassUploads }[] = [];
    for (const id of uploadIds) {
        let upload: GlassUploads;
        try {
            upload = await getUpload(id);
        } catch (error) {
            return {
                refusal: `Upload ${id} was NOT deleted: it could not be read first, so what it holds is unknown (${error}).`,
            };
        }
        const refusal = getUnresolvedUploadRefusal(upload);
        if (refusal) return { refusal };
        uploads.push({ id, upload });
    }
    const results: T[] = [];
    for (const { id, upload } of uploads) results.push(await deleteOne(id, upload));
    return { results };
}

/**
 * Reads an upload for an operator delete, including one whose record is already deleted: a delete that failed on its
 * documents leaves the record deleted and its documents stored, and only the shared delete can finish them.
 */
export async function readUploadIncludingDeleted(
    getByIdIncludingDeleted: (id: Id) => Promise<Maybe<GlassUploads>>,
    id: Id
): Promise<GlassUploads> {
    const upload = await getByIdIncludingDeleted(id);
    if (!upload) throw new Error(`no upload with id ${id} exists`);
    return upload;
}
