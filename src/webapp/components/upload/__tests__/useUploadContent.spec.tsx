import React from "react";
import { vi } from "vitest";
import { act, render, waitFor } from "@testing-library/react";
import { Future, FutureData } from "../../../../domain/entities/Future";
import {
    REMOVE_REFUSED_IMPORT_STARTED,
    REMOVE_REFUSED_UPLOAD_NOT_READ,
} from "../../../../domain/usecases/data-entry/utils/saveIdListBeforeImport";
import { AppContext, AppContextState } from "../../../contexts/app-context";
import { CurrentModuleContext, defaultModuleContextState } from "../../../contexts/current-module-context";
import { CurrentOrgUnitContext, defaultOrgUnitContextState } from "../../../contexts/current-orgUnit-context";
import { CurrentPeriodContext, defaultPeriodContextState } from "../../../contexts/current-period-context";
import { UploadContentState, useUploadContent } from "../useUploadContent";

/*
 * B-05. The upload page keeps the ids of its own stored files. Browser storage is shared by every tab, so an id kept
 * there belongs to whichever tab stored a file last: "Remove file" deleted that upload, even another country's.
 */

vi.mock("../../../hooks/useCurrentDataSubmissionId", () => ({ useCurrentDataSubmissionId: () => "submission-1" }));

const OTHER_TAB_UPLOAD = "uploadOtherTab";
const click = { preventDefault: () => {} } as React.MouseEvent<HTMLButtonElement, MouseEvent>;

type StoredUpload = { id: string; eventListFileId?: string; calculatedEventListFileId?: string };

function renderPage(
    page: { orgUnitId: string; getById?: (id: string) => FutureData<StoredUpload> } = { orgUnitId: "countryA" }
) {
    const getById = vi.fn(page.getById ?? ((id: string) => Future.success<StoredUpload, string>({ id })));
    const requestDeletion = vi.fn((_params: { uploadIds: string[] }) => Future.success(undefined));
    const deleteByUploadId = vi.fn((_id: string) => Future.success(undefined));
    const context = {
        compositionRoot: { glassUploads: { getById, requestDeletion }, glassDocuments: { deleteByUploadId } },
        currentUser: { username: "tester" },
    } as unknown as AppContextState;

    const result = {} as { current: UploadContentState };
    const renderedMessages: string[] = [];
    const Page: React.FC = () => {
        result.current = useUploadContent();
        renderedMessages.push(result.current.errorMessage);
        return null;
    };
    const tree = (orgUnitId: string) => (
        <AppContext.Provider value={context}>
            <CurrentModuleContext.Provider value={defaultModuleContextState}>
                <CurrentOrgUnitContext.Provider
                    value={{
                        ...defaultOrgUnitContextState,
                        currentOrgUnitAccess: { ...defaultOrgUnitContextState.currentOrgUnitAccess, orgUnitId },
                    }}
                >
                    <CurrentPeriodContext.Provider value={defaultPeriodContextState}>
                        <Page />
                    </CurrentPeriodContext.Provider>
                </CurrentOrgUnitContext.Provider>
            </CurrentModuleContext.Provider>
        </AppContext.Provider>
    );

    const { rerender } = render(tree(page.orgUnitId));
    const rerenderFor = (orgUnitId: string) => rerender(tree(orgUnitId));
    return { result, getById, requestDeletion, deleteByUploadId, rerenderFor, renderedMessages };
}

describe("useUploadContent: the page's own upload ids (B-05)", () => {
    beforeEach(() => {
        // Another tab stored a file last.
        localStorage.setItem("primaryUploadId", OTHER_TAB_UPLOAD);
        localStorage.setItem("secondaryUploadId", OTHER_TAB_UPLOAD);
    });
    afterEach(() => localStorage.clear());

    it("Remove file deletes this page's upload, not the one another tab stored", async () => {
        const { result, requestDeletion, deleteByUploadId } = renderPage();

        act(() => result.current.setPrimaryUploadId("uploadThisTab"));
        act(() => result.current.removePrimaryFile(click));

        await waitFor(() => expect(deleteByUploadId).toHaveBeenCalled());
        expect(requestDeletion).toHaveBeenCalledWith(expect.objectContaining({ uploadIds: ["uploadThisTab"] }));
        expect(deleteByUploadId).toHaveBeenCalledWith("uploadThisTab");
        expect(deleteByUploadId).not.toHaveBeenCalledWith(OTHER_TAB_UPLOAD);
        await waitFor(() => expect(result.current.primaryUploadId).toBeUndefined());
    });

    it("two pages open at once each remove their own SAMPLE upload", async () => {
        const pageA = renderPage();
        const pageB = renderPage();

        act(() => pageA.result.current.setSecondaryUploadId("uploadTabA"));
        act(() => pageB.result.current.setSecondaryUploadId("uploadTabB"));
        act(() => pageA.result.current.removeSecondaryFile(click));
        act(() => pageB.result.current.removeSecondaryFile(click));

        await waitFor(() => expect(pageB.deleteByUploadId).toHaveBeenCalled());
        expect(pageA.deleteByUploadId.mock.calls).toEqual([["uploadTabA"]]);
        expect(pageB.deleteByUploadId.mock.calls).toEqual([["uploadTabB"]]);
    });

    it("a reloaded page with another tab's id in browser storage removes no upload", async () => {
        const { result, requestDeletion, deleteByUploadId } = renderPage();

        expect(result.current.primaryUploadId).toBeUndefined();
        act(() => result.current.removePrimaryFile(click));
        act(() => result.current.removeSecondaryFile(click));

        await waitFor(() => expect(result.current.isLoadingSecondary).toBe(false));
        expect(requestDeletion).not.toHaveBeenCalled();
        expect(deleteByUploadId).not.toHaveBeenCalled();
    });

    it("does not carry an upload id over to another country", () => {
        const { result, rerenderFor } = renderPage({ orgUnitId: "countryA" });

        act(() => result.current.setPrimaryUploadId("uploadCountryA"));
        expect(result.current.primaryUploadId).toBe("uploadCountryA");

        rerenderFor("countryB");
        expect(result.current.primaryUploadId).toBeUndefined();

        rerenderFor("countryA");
        expect(result.current.primaryUploadId).toBe("uploadCountryA");
    });
});

/*
 * B-15 follow-up. After a failed or unconfirmed import the page offers "Cancel upload", which only goes back to step 1
 * (ConsistencyChecks onCancelUpload: changeStep(1)), keeping the file and its upload id: the state set up below. The
 * X there deleted the upload and its id list but no data, losing the list B-15 saved for the data-aware Delete.
 */
describe("useUploadContent: Remove file after an import was started (B-15)", () => {
    const file = new File(["rows"], "E2E_TEST_individual.csv");

    function pageAfterCancel(getById: (id: string) => FutureData<StoredUpload>, role: "primary" | "secondary") {
        const page = renderPage({ orgUnitId: "countryA", getById });
        act(() => {
            if (role === "primary") {
                page.result.current.setPrimaryUploadId("upload1");
                page.result.current.setPrimaryFile(file);
            } else {
                page.result.current.setSecondaryUploadId("upload1");
                page.result.current.setSecondaryFile(file);
            }
        });
        return page;
    }

    it.each(["primary", "secondary"] as const)(
        "an upload with an id list is kept, with its file and list, and nothing is deleted (%s file)",
        async role => {
            const page = pageAfterCancel(id => Future.success({ id, eventListFileId: "idListDoc" }), role);

            act(() =>
                role === "primary"
                    ? page.result.current.removePrimaryFile(click)
                    : page.result.current.removeSecondaryFile(click)
            );

            await waitFor(() => expect(page.result.current.errorMessage).toBe(REMOVE_REFUSED_IMPORT_STARTED));
            expect(page.getById).toHaveBeenCalledWith("upload1");
            expect(page.requestDeletion).not.toHaveBeenCalled();
            expect(page.deleteByUploadId).not.toHaveBeenCalled();
            const kept =
                role === "primary"
                    ? [page.result.current.primaryUploadId, page.result.current.primaryFile]
                    : [page.result.current.secondaryUploadId, page.result.current.secondaryFile];
            expect(kept).toEqual(["upload1", file]);
            expect(page.result.current.isLoadingPrimary || page.result.current.isLoadingSecondary).toBe(false);
        }
    );

    it("a failed lookup of the upload does not count as 'no list': nothing is deleted", async () => {
        const page = pageAfterCancel(() => Future.error("socket hang up"), "primary");

        act(() => page.result.current.removePrimaryFile(click));

        await waitFor(() =>
            expect(page.result.current.errorMessage).toBe(`${REMOVE_REFUSED_UPLOAD_NOT_READ} (socket hang up)`)
        );
        expect(page.requestDeletion).not.toHaveBeenCalled();
        expect(page.deleteByUploadId).not.toHaveBeenCalled();
        expect(page.result.current.primaryUploadId).toBe("upload1");
        expect(page.result.current.primaryFile).toBe(file);
    });

    it("an upload with no list (no import started) is removed as before", async () => {
        const page = pageAfterCancel(id => Future.success({ id }), "primary");

        act(() => page.result.current.removePrimaryFile(click));

        await waitFor(() => expect(page.result.current.primaryFile).toBeNull());
        expect(page.requestDeletion).toHaveBeenCalledWith(expect.objectContaining({ uploadIds: ["upload1"] }));
        expect(page.deleteByUploadId).toHaveBeenCalledWith("upload1");
        expect(page.result.current.primaryUploadId).toBeUndefined();
        expect(page.result.current.errorMessage).toBe("");
    });

    it("the refusal shows again on a second click (the page shows the message when it changes)", async () => {
        // The lookup is a request to DHIS2, so it answers after the click has been rendered.
        const page = pageAfterCancel(
            id => Future.fromPromise(Promise.resolve<StoredUpload>({ id, eventListFileId: "idListDoc" })),
            "primary"
        );

        for (let i = 0; i < 2; i++) {
            act(() => page.result.current.removePrimaryFile(click));
            await waitFor(() => expect(page.result.current.errorMessage).toBe(REMOVE_REFUSED_IMPORT_STARTED));
        }

        const changes = page.renderedMessages.filter((message, i, all) => i === 0 || message !== all[i - 1]);
        expect(changes.filter(message => message === REMOVE_REFUSED_IMPORT_STARTED)).toHaveLength(2);
        expect(page.deleteByUploadId).not.toHaveBeenCalled();
    });
});
