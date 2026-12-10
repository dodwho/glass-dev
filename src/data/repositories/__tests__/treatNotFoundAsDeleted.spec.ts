import { treatNotFoundAsDeleted } from "../GlassDocumentsDefaultRepository";
import { isRetryableError } from "../../../utils/promises";

const httpError = (status: number, message: string) => Object.assign(new Error(message), { response: { status } });

describe("treatNotFoundAsDeleted", () => {
    it("passes a successful answer through", async () => {
        expect(await treatNotFoundAsDeleted(() => Promise.resolve({ httpStatus: "OK" }))()).toEqual({
            httpStatus: "OK",
        });
    });

    it("counts only an HTTP 404 as already deleted", async () => {
        expect(await treatNotFoundAsDeleted(() => Promise.reject(httpError(404, "gone")))()).toBeUndefined();
    });

    it.each([
        ["403", httpError(403, "Request failed with status code 403")],
        ["500", httpError(500, "Request failed with status code 500")],
        ["a 500 whose text says not found", httpError(500, "Object not found 404 in a side table")],
        ["a 403 whose text says not found", httpError(403, "Document with id x could not be found for you")],
        ["a timeout", Object.assign(new Error("timeout of 100ms exceeded"), { code: "ECONNABORTED" })],
        ["a lost connection", new Error("socket hang up")],
    ])("rethrows %s unchanged", async (_name, error) => {
        await expect(treatNotFoundAsDeleted(() => Promise.reject(error))()).rejects.toBe(error);
    });

    it("keeps the retry decision of the thrown error: 403 stops, 500 and timeout retry", async () => {
        const retryable = (error: Error) => isRetryableError(error);
        expect(retryable(httpError(403, "Request failed with status code 403"))).toBe(false);
        expect(retryable(httpError(500, "Request failed with status code 500"))).toBe(true);
        expect(retryable(new Error("timeout of 100ms exceeded"))).toBe(true);
    });
});
