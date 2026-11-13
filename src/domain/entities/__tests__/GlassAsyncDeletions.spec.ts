import { ASYNC_UPLOAD_STALE_AFTER_MS } from "../AsyncUploadProgress";
import {
    GlassAsyncDeletion,
    isPartnerToDelete,
    isStaleDeletion,
    splitByDeletionRequest,
    splitByKnownModule,
} from "../GlassAsyncDeletions";

const NOW = new Date("2026-10-19T12:00:00.000Z");
const OLD = new Date(NOW.getTime() - ASYNC_UPLOAD_STALE_AFTER_MS - 60 * 1000).toISOString();
const RECENT = new Date(NOW.getTime() - 10 * 60 * 1000).toISOString();
const DAY_AGO = new Date(NOW.getTime() - 24 * 60 * 60 * 1000).toISOString();

function deletion(changes: Partial<GlassAsyncDeletion>): GlassAsyncDeletion {
    return { uploadId: "up1", attempts: 0, status: "DELETING", ...changes };
}

describe("isStaleDeletion", () => {
    it("keeps a long deletion that is still showing signs of life", () => {
        // Before 1.6.46 any deletion running over 4 hours was restarted alongside itself.
        expect(isStaleDeletion(deletion({ deletingStartedAt: DAY_AGO, lastSeenAt: RECENT }), NOW)).toBe(false);
    });

    it("flags a deletion silent for longer than the stale window", () => {
        expect(isStaleDeletion(deletion({ deletingStartedAt: DAY_AGO, lastSeenAt: OLD }), NOW)).toBe(true);
    });

    it("falls back to the start time before the first sign of life", () => {
        expect(isStaleDeletion(deletion({ deletingStartedAt: RECENT }), NOW)).toBe(false);
        expect(isStaleDeletion(deletion({ deletingStartedAt: OLD }), NOW)).toBe(true);
    });

    it("flags a DELETING entry without any timestamp", () => {
        expect(isStaleDeletion(deletion({}), NOW)).toBe(true);
    });

    it("never flags a pending deletion", () => {
        expect(isStaleDeletion(deletion({ status: "PENDING", deletingStartedAt: OLD }), NOW)).toBe(false);
    });
});

describe("splitByDeletionRequest", () => {
    const request = { requestedBy: "fra.user", requestedAt: "2026-11-06T10:00:00.000Z", reason: "wrong year" };

    it("drops an entry whose upload has no deletion request and keeps the next one", () => {
        const queue = [
            deletion({ uploadId: "forged", status: "PENDING" }),
            deletion({ uploadId: "asked", status: "PENDING" }),
        ];
        const uploads = [{ id: "forged" }, { id: "asked", deletionRequest: request }];

        const { requested, unrequested } = splitByDeletionRequest(queue, uploads);

        expect(requested.map(entry => entry.uploadId)).toEqual(["asked"]);
        expect(unrequested.map(upload => upload.id)).toEqual(["forged"]);
    });

    it("drops an unrequested entry whatever attempts and status its writer set", () => {
        const queue = [
            deletion({ uploadId: "maxed", status: "PENDING", attempts: 99 }),
            deletion({ uploadId: "running", status: "DELETING", lastSeenAt: "2099-01-01T00:00:00.000Z" }),
        ];

        const { requested, unrequested } = splitByDeletionRequest(queue, [{ id: "maxed" }, { id: "running" }]);

        expect(requested).toEqual([]);
        expect(unrequested.map(upload => upload.id)).toEqual(["maxed", "running"]);
    });

    it("keeps an entry whose upload was not found, for the missing-upload clean-up", () => {
        const { requested, unrequested } = splitByDeletionRequest([deletion({ uploadId: "gone" })], []);

        expect(requested.map(entry => entry.uploadId)).toEqual(["gone"]);
        expect(unrequested).toEqual([]);
    });
});

describe("splitByKnownModule", () => {
    const modules = [
        { id: "mod-amr", name: "AMR" },
        { id: "mod-odd", name: "Not a GLASS module" },
    ];

    it("names the module of each upload and sets apart those whose module is unknown, without throwing", () => {
        const uploads = [
            { id: "up1", module: "mod-amr" },
            { id: "up2", module: "mod-removed" },
            { id: "up3", module: "mod-odd" },
        ];

        const result = splitByKnownModule(uploads, modules);

        expect(result.known).toEqual([{ id: "up1", module: "mod-amr", moduleName: "AMR" }]);
        expect(result.unknownModule.map(upload => upload.id)).toEqual(["up2", "up3"]);
    });
});

describe("isPartnerToDelete", () => {
    const request = { requestedBy: "u", requestedAt: "2026-11-12", reason: "r" };
    const queued = { deletionRequest: request, orgUnit: "ou1", period: "2024", module: "AMR" };

    it("deletes a requested partner of the same country, period and module", () => {
        expect(isPartnerToDelete(queued, { ...queued })).toBe(true);
    });

    it("leaves a partner without its own request, or of another country, period or module", () => {
        expect(isPartnerToDelete(queued, { ...queued, deletionRequest: undefined })).toBe(false);
        expect(isPartnerToDelete(queued, { ...queued, orgUnit: "ou2" })).toBe(false);
        expect(isPartnerToDelete(queued, { ...queued, period: "2023" })).toBe(false);
        expect(isPartnerToDelete(queued, { ...queued, module: "AMC" })).toBe(false);
    });
});
