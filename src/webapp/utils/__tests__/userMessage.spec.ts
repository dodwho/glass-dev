import { vi } from "vitest";
import { toUserMessage, userSafeDetail, withUserReason } from "../userMessage";

const FALLBACK = "Something went wrong. Please try again.";

describe("userMessage", () => {
    let consoleError: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
        consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    });
    afterEach(() => consoleError.mockRestore());

    it.each([
        "DHIS2 could not be reached",
        "network error",
        "Value 5 for data element ABC, period 2024, was ignored by DHIS2",
        "[Row 3] Invalid value for column PATIENT_ID",
        "The list of records to import could not be saved, so nothing was imported. Please try again.",
    ])("keeps a plain sentence and does not log it: %s", text => {
        expect(userSafeDetail(text)).toBe(text);
        expect(consoleError).not.toHaveBeenCalled();
    });

    it.each([
        ["an HTTP status", "Request failed with status code 500"],
        ["an HTTP status line", "503 Service Unavailable"],
        ["a browser network error", "TypeError: Failed to fetch"],
        ["a JavaScript error name", "ReferenceError: foo is not defined"],
        ["a stack trace", "Error: boom\n    at run (http-thing:12:5)\n    at main (/app/src/a.ts:3:1)"],
        ["a source location", "failed in importValues.ts:45"],
        ["a web address", "GET https://example.org/api/tracker?x=1 failed"],
        ["an HTML page", "<!DOCTYPE html><html><body>Bad gateway</body></html>"],
        ["a serialised object", '{"httpStatusCode":500,"message":"x"}'],
        ["an object printed as text", "[object Object]"],
        ["an empty error", ""],
    ])("replaces %s with the fallback and logs it", (_name, raw) => {
        expect(toUserMessage(raw, FALLBACK)).toBe(FALLBACK);
        expect(consoleError).toHaveBeenCalledTimes(1);
        expect(String(consoleError.mock.calls[0]?.[0])).toContain(raw.trim());
    });

    it("reads a JavaScript Error as its text and never shows its stack", () => {
        const error = new TypeError("x is not a function");

        expect(toUserMessage(error, FALLBACK)).toBe(FALLBACK);
        expect(String(consoleError.mock.calls[0]?.[0])).toContain("TypeError: x is not a function");
    });

    it("uses the fallback for an object that is not an Error", () => {
        expect(toUserMessage({ response: { status: 500 } }, FALLBACK)).toBe(FALLBACK);
    });

    it("cuts a trailing raw suffix and keeps the sentence before it", () => {
        const message = "The import stopped and some data may have been saved. Delete this upload.";

        expect(userSafeDetail(`${message} (Request failed with status code 500)`)).toBe(message);
        expect(userSafeDetail(`${message} (DHIS2 could not be reached)`)).toBe(
            `${message} (DHIS2 could not be reached)`
        );
        expect(consoleError).toHaveBeenCalledTimes(1);
    });

    it("withUserReason adds a readable reason and leaves out an internal one", () => {
        expect(withUserReason("Failed to set upload status", "network error")).toBe(
            "Failed to set upload status: network error"
        );
        expect(withUserReason("Failed to set upload status", "Request failed with status code 409")).toBe(
            "Failed to set upload status"
        );
    });
});
