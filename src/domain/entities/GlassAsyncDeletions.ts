import { ASYNC_UPLOAD_STALE_AFTER_MS } from "./AsyncUploadProgress";
import { GlassModuleName, isGlassModuleName } from "./GlassModule";
import { DeletionRequest } from "./GlassUploads";
import { Id } from "./Ref";

export type GlassAsyncDeletionStatus = "PENDING" | "DELETING";

export type GlassAsyncDeletion = {
    uploadId: Id;
    attempts: number;
    status: GlassAsyncDeletionStatus;
    deletingStartedAt?: string; // ISO timestamp recorded when status is set to DELETING
    lastSeenAt?: string; // ISO timestamp written while a deletion is running and DHIS2 is still answering it
};

/**
 * A deletion still marked DELETING that has shown no sign of life for as long as an async upload import may
 * (2 hours) was left by a crashed or hung run. A long deletion that is still working is never stale, whatever
 * its size. An entry without any timestamp predates the timestamps and is treated as stale.
 */
export function isStaleDeletion(deletion: GlassAsyncDeletion, now = new Date()): boolean {
    if (deletion.status !== "DELETING") return false;
    const lastSign = deletion.lastSeenAt ?? deletion.deletingStartedAt;
    if (!lastSign) return true;
    return now.getTime() - new Date(lastSign).getTime() > ASYNC_UPLOAD_STALE_AFTER_MS;
}

/**
 * Any logged-in user can write the deletion queue, so a queue entry alone proves nothing. An upload is deleted only
 * if its own record carries a deletion request, which DHIS2 lets only users who capture for its country write.
 * Entries whose upload has no request are dropped whatever their status or attempts (both are written by whoever
 * wrote the entry); the upload itself must be left untouched. Entries whose upload was not found are kept for the
 * existing missing-upload clean-up.
 */
export function splitByDeletionRequest<Upload extends { id: Id; deletionRequest?: DeletionRequest }>(
    queue: GlassAsyncDeletion[],
    uploads: Upload[]
): { requested: GlassAsyncDeletion[]; unrequested: Upload[] } {
    const unrequested = uploads.filter(upload => !upload.deletionRequest);
    const unrequestedIds = new Set(unrequested.map(upload => upload.id));
    return { requested: queue.filter(entry => !unrequestedIds.has(entry.uploadId)), unrequested };
}

type PartnerFields = { deletionRequest?: DeletionRequest; orgUnit: Id; period: string; module: string };

/**
 * The RIS/SAMPLE partner of a queued upload is found through a link anyone who edits uploads can set, so it is
 * deleted only if it carries its own deletion request (the app requests both files of a pair) and belongs to
 * the same country, period and module as the queued upload.
 */
export function isPartnerToDelete(queued: PartnerFields, partner: PartnerFields): boolean {
    return (
        Boolean(partner.deletionRequest) &&
        partner.orgUnit === queued.orgUnit &&
        partner.period === queued.period &&
        partner.module === queued.module
    );
}

/**
 * Pairs each upload with the name of its module. An upload whose module is not a known GLASS module cannot be
 * deleted: it is returned apart so the caller can take it out of the queue and go on with the others. (Throwing
 * for it inside a Future mapper stopped every deletion run, because fluture rethrows it outside the Future.)
 */
export function splitByKnownModule<Upload extends { module: Id }>(
    uploads: Upload[],
    modules: { id: Id; name: string }[]
): { known: Array<Upload & { moduleName: GlassModuleName }>; unknownModule: Upload[] } {
    const known: Array<Upload & { moduleName: GlassModuleName }> = [];
    const unknownModule: Upload[] = [];

    uploads.forEach(upload => {
        const moduleName = modules.find(module => module.id === upload.module)?.name;
        if (isGlassModuleName(moduleName)) known.push({ ...upload, moduleName });
        else unknownModule.push(upload);
    });

    return { known, unknownModule };
}
