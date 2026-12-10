import { isDocumentAlreadyDeleted } from "../GlassDocumentsDefaultRepository";

describe("isDocumentAlreadyDeleted", () => {
    it.each([
        "Request failed with status code 404",
        "404",
        "Document with id abc could not be found.",
        "Object not found for uid: abc",
    ])("treats %j as already deleted", message => {
        expect(isDocumentAlreadyDeleted(message)).toBe(true);
    });

    it.each(["network down", "Request failed with status code 500", "Request failed with status code 403", "timeout"])(
        "does not treat %j as already deleted",
        message => {
            expect(isDocumentAlreadyDeleted(message)).toBe(false);
        }
    );
});
