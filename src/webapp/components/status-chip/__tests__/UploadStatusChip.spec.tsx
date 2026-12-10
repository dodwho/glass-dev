import { render, screen } from "@testing-library/react";
import { UploadDisplayState } from "../../current-data-submission/uploadStatusDisplay";
import { UploadStatusChip } from "../UploadStatusChip";
import { toneOfDisplayState, toneOfStoredStatus, UploadStatusTone } from "../uploadStatusTone";

const everyState: Record<UploadDisplayState, UploadStatusTone> = {
    UPLOADED: "info",
    VALIDATED: "info",
    WAITING: "info",
    IMPORTING: "info",
    IMPORTED: "positive",
    COMPLETED: "positive",
    IMPORTED_NO_SUMMARY: "warning",
    IMPORT_NOT_CONFIRMED: "warning",
    IMPORTED_WITH_ERRORS: "negative",
    DELETE_FAILED: "negative",
    DELETE_QUEUED: "neutral",
    DELETING: "neutral",
    OTHER: "neutral",
};

describe("upload status chip", () => {
    it.each(Object.entries(everyState))("the upload list state %s has tone %s", (state, tone) => {
        expect(toneOfDisplayState(state as UploadDisplayState)).toBe(tone);
    });

    it("maps the stored statuses of the history table, and any other text to neutral", () => {
        expect(toneOfStoredStatus("uploaded", "AMR")).toBe("info");
        expect(toneOfStoredStatus("VALIDATED", "AMR")).toBe("info");
        expect(toneOfStoredStatus("COMPLETED", "AMR")).toBe("positive");
        expect(toneOfStoredStatus("IMPORTED", "AMC")).toBe("positive");
        expect(toneOfStoredStatus("IMPORTED", "AMR")).toBe("warning");
        expect(toneOfStoredStatus("DELETED", "AMR")).toBe("neutral");
        expect(toneOfStoredStatus("SOMETHING NEW", "AMR")).toBe("neutral");
    });

    it("keeps the status words and the tooltip as they are", () => {
        render(
            <UploadStatusChip tone="positive" title="COMPLETED - done">
                COMPLETED
            </UploadStatusChip>
        );
        const chip = screen.getByText("COMPLETED");
        expect(chip.getAttribute("title")).toBe("COMPLETED - done");
        expect(chip.getAttribute("data-tone")).toBe("positive");
    });
});
