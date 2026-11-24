import {
    checkEditMode,
    DataSubmissionStatusTypes,
    EDIT_MODE_STATUSES,
    GlassDataSubmission,
    isEditModeStatus,
} from "../GlassDataSubmission";

const editable: Record<DataSubmissionStatusTypes, boolean> = {
    NOT_COMPLETED: true,
    COMPLETE: true,
    PENDING_APPROVAL: false,
    APPROVED: false,
    REJECTED: true,
    PENDING_UPDATE_APPROVAL: false,
    UPDATE_REQUEST_ACCEPTED: true,
};

const submission = (id: string, status: string): GlassDataSubmission => ({
    id,
    module: "module",
    orgUnit: "ou",
    period: "2024",
    // Stored entries are not validated: any text can arrive.
    status: status as DataSubmissionStatusTypes,
    statusHistory: [],
});

describe("isEditModeStatus", () => {
    it.each(Object.entries(editable))("%s editable = %s", (status, expected) => {
        expect(isEditModeStatus(status)).toBe(expected);
    });

    it("is the EDIT_MODE_STATUSES list that the status changes and the deletion server use", () => {
        expect(EDIT_MODE_STATUSES.filter(isEditModeStatus)).toEqual(EDIT_MODE_STATUSES);
        expect(Object.keys(editable).filter(isEditModeStatus).sort()).toEqual([...EDIT_MODE_STATUSES].sort());
    });

    // Display titles, other casings and unknown values are never edit mode.
    it.each(["", "not_completed", "NOT COMPLETED", "DATA UPDATE REQUEST ACCEPTED", "DRAFT", "undefined"])(
        "%j is not editable",
        status => expect(isEditModeStatus(status)).toBe(false)
    );
});

describe("checkEditMode", () => {
    it("allows a key whose entries are all in edit mode", () => {
        expect(checkEditMode([submission("a", "REJECTED"), submission("b", "COMPLETE")])).toEqual({ kind: "allowed" });
    });

    it("refuses a locked entry and names it", () => {
        expect(checkEditMode([submission("a", "APPROVED")])).toEqual({
            kind: "refused",
            reason: "the data submission a is APPROVED, not open for changes",
        });
    });

    it("refuses when one of several stored entries for the key is locked", () => {
        const check = checkEditMode([submission("a", "NOT_COMPLETED"), submission("b", "PENDING_APPROVAL")]);
        expect(check).toEqual({ kind: "refused", reason: expect.stringContaining("b is PENDING_APPROVAL") });
    });

    it("refuses an unknown stored status", () => {
        expect(checkEditMode([submission("a", "SOMETHING_NEW")]).kind).toBe("refused");
    });

    it("reports a key with no entry as unknown", () => {
        expect(checkEditMode([])).toEqual({ kind: "unknown", reason: "no data submission found" });
    });
});
