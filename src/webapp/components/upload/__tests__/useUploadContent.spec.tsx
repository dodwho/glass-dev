import React from "react";
import { vi } from "vitest";
import { act, render, waitFor } from "@testing-library/react";
import { Future } from "../../../../domain/entities/Future";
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

function renderPage(page: { orgUnitId: string } = { orgUnitId: "countryA" }) {
    const requestDeletion = vi.fn((_params: { uploadIds: string[] }) => Future.success(undefined));
    const deleteByUploadId = vi.fn((_id: string) => Future.success(undefined));
    const context = {
        compositionRoot: { glassUploads: { requestDeletion }, glassDocuments: { deleteByUploadId } },
        currentUser: { username: "tester" },
    } as unknown as AppContextState;

    const result = {} as { current: UploadContentState };
    const Page: React.FC = () => {
        result.current = useUploadContent();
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
    return { result, requestDeletion, deleteByUploadId, rerenderFor };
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
