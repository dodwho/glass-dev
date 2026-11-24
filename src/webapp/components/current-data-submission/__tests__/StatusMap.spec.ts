import i18n from "../../../../locales";
import { DataSubmissionStatusTypes, isEditModeStatus } from "../../../../domain/entities/GlassDataSubmission";
import { statusMap } from "../StatusMap";

// d2-i18n is i18next at run time; its type definitions leave addResource out.
const translations = i18n as unknown as { addResource(lng: string, ns: string, key: string, value: string): void };

// The screens decide edit mode from StatusDetails.status, the code, never from the translated title.
const expected: Record<DataSubmissionStatusTypes, boolean> = {
    NOT_COMPLETED: true,
    COMPLETE: true,
    PENDING_APPROVAL: false,
    APPROVED: false,
    REJECTED: true,
    PENDING_UPDATE_APPROVAL: false,
    UPDATE_REQUEST_ACCEPTED: true,
};

describe("edit mode of each status shown on the screens", () => {
    afterEach(() => i18n.changeLanguage("en"));

    it("has details for exactly the 7 statuses, each carrying its own code", () => {
        const map = statusMap();
        expect([...map.keys()].sort()).toEqual(Object.keys(expected).sort());
        map.forEach((details, status) => expect(details.status).toBe(status));
    });

    it.each(Object.entries(expected))("%s editable = %s", (status, editable) => {
        const details = statusMap().get(status as DataSubmissionStatusTypes);
        expect(isEditModeStatus(details?.status ?? "")).toBe(editable);
    });

    // The shipped Spanish file leaves every status title empty, so Spanish shows the English titles today. A translated
    // title (added here) changes what is shown, and must not change what the user may do.
    it.each(Object.entries(expected))("with a translated title, %s editable = %s", (status, editable) => {
        const englishTitle = statusMap().get(status as DataSubmissionStatusTypes)?.title ?? "";
        translations.addResource("es", "glass", englishTitle, `ES ${englishTitle}`);
        i18n.changeLanguage("es");
        expect(i18n.t("Back")).toBe("Volver"); // Spanish is really active

        const details = statusMap().get(status as DataSubmissionStatusTypes);

        expect(details?.title).toBe(`ES ${englishTitle}`);
        expect(isEditModeStatus(details?.status ?? "")).toBe(editable);
    });
});
