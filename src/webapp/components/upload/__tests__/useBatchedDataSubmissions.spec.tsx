import React from "react";
import { vi } from "vitest";
import { act, render, waitFor } from "@testing-library/react";
import { Future } from "../../../../domain/entities/Future";
import { AppContext, AppContextState } from "../../../contexts/app-context";
import { useBatchedDataSubmissions } from "../useBatchedDataSubmissions";

/*
 * B-05. Changing the dataset (Batch ID) on the upload page saves it on the page's stored files. The ids came from
 * browser storage, which every tab shares, so the change could land on another tab's upload, or, after a reload, on an
 * upload this page never stored.
 */

const snackbar = { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() };

vi.mock("@eyeseetea/d2-ui-components", async importOriginal => ({
    ...(await importOriginal<typeof import("@eyeseetea/d2-ui-components")>()),
    useSnackbar: () => snackbar,
}));

const OTHER_TAB_UPLOAD = "uploadOtherTab";

function renderPage(ids: { primaryUploadId?: string; secondaryUploadId?: string }) {
    const setBatchId = vi.fn((_params: { id: string; batchId: string }) => Future.success(undefined));
    const context = { compositionRoot: { glassUploads: { setBatchId } } } as unknown as AppContextState;

    const result = {} as { current: ReturnType<typeof useBatchedDataSubmissions> };
    const Page: React.FC = () => {
        const [batchId, setPageBatchId] = React.useState("DS1");
        result.current = useBatchedDataSubmissions({
            currentModuleProperties: undefined,
            batchId,
            setBatchId: setPageBatchId,
            uploadFileType: undefined,
            currentPeriod: "2024",
            orgUnitId: "countryA",
            setLoading: () => {},
            primaryUploadId: ids.primaryUploadId,
            secondaryUploadId: ids.secondaryUploadId,
        });
        return null;
    };
    render(
        <AppContext.Provider value={context}>
            <Page />
        </AppContext.Provider>
    );
    const chooseDataset = (value: string) =>
        act(() => {
            result.current.changeBatchId({ target: { value } } as React.ChangeEvent<{ value: unknown }>);
        });
    return { chooseDataset, setBatchId };
}

describe("useBatchedDataSubmissions: changing the dataset (B-05)", () => {
    beforeEach(() => {
        // Another tab stored a file last.
        localStorage.setItem("primaryUploadId", OTHER_TAB_UPLOAD);
        localStorage.setItem("secondaryUploadId", OTHER_TAB_UPLOAD);
    });
    afterEach(() => localStorage.clear());

    it("saves the new dataset on this page's uploads only", async () => {
        const { chooseDataset, setBatchId } = renderPage({
            primaryUploadId: "upload-1",
            secondaryUploadId: "upload-2",
        });

        chooseDataset("DS2");

        await waitFor(() => expect(setBatchId).toHaveBeenCalledTimes(2));
        expect(setBatchId.mock.calls.map(([params]) => params)).toEqual([
            { id: "upload-1", batchId: "DS2" },
            { id: "upload-2", batchId: "DS2" },
        ]);
    });

    it("a reloaded page that has stored no file changes no upload's dataset", async () => {
        const { chooseDataset, setBatchId } = renderPage({});

        chooseDataset("DS2");

        await new Promise(resolve => setTimeout(resolve, 0));
        expect(setBatchId).not.toHaveBeenCalled();
    });
});
