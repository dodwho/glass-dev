import React from "react";
import { vi } from "vitest";
import { render, waitFor } from "@testing-library/react";
import { Future, FutureData } from "../../../../domain/entities/Future";
import { MODULE_NAMES } from "../../../../domain/entities/GlassModule";
import { GlassUploads } from "../../../../domain/entities/GlassUploads";
import {
    FileToUpload,
    GetAlreadyImportedUploadUseCase,
} from "../../../../domain/usecases/GetAlreadyImportedUploadUseCase";
import { AppContext, AppContextState } from "../../../contexts/app-context";
import { CurrentModuleContext, defaultModuleContextState } from "../../../contexts/current-module-context";
import { CurrentOrgUnitContext, defaultOrgUnitContextState } from "../../../contexts/current-orgUnit-context";
import { CurrentPeriodContext, defaultPeriodContextState } from "../../../contexts/current-period-context";
import { useStoreUnlessAlreadyUploaded } from "../useStoreUnlessAlreadyUploaded";

/*
 * B-15 re-upload safeguard. The page forgets its upload after a reload, so the same file dropped again would start a
 * second import while the first one's outcome is unknown. The check runs the real use case against the uploads read.
 */

const snackbar = { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() };

vi.mock("@eyeseetea/d2-ui-components", async importOriginal => ({
    ...(await importOriginal<typeof import("@eyeseetea/d2-ui-components")>()),
    useSnackbar: () => snackbar,
}));

const file = { fileName: "individual_2025.csv", fileType: "RIS Individual", rows: 150 };

function upload(overrides: Partial<GlassUploads>): GlassUploads {
    return {
        id: "upload1",
        batchId: "DS1",
        countryCode: "KOR",
        fileType: "RIS Individual",
        fileId: "file1",
        fileName: "individual_2025.csv",
        inputLineNb: 0,
        outputLineNb: 0,
        period: "2025",
        specimens: [],
        status: "UPLOADED",
        uploadDate: "2026-11-24T10:00:00.000",
        dataSubmission: "ds1",
        module: "module1",
        orgUnit: "ou1",
        rows: 150,
        correspondingRisUploadId: "",
        ...overrides,
    };
}

function check(uploadsRead: FutureData<GlassUploads[]>, candidate: FileToUpload = file) {
    const getAlreadyImported = new GetAlreadyImportedUploadUseCase({
        glassUploadsRepository: { getUploadsByModuleOUPeriod: () => uploadsRead },
        glassAsyncUploadsRepository: { getAsyncUploads: () => Future.success([]) },
    } as unknown as ConstructorParameters<typeof GetAlreadyImportedUploadUseCase>[0]);
    const context = {
        compositionRoot: { glassUploads: { getAlreadyImported: getAlreadyImported.execute.bind(getAlreadyImported) } },
    } as unknown as AppContextState;
    const moduleContext = {
        ...defaultModuleContextState,
        currentModuleAccess: {
            ...defaultModuleContextState.currentModuleAccess,
            moduleName: MODULE_NAMES.AMR_INDIVIDUAL,
        },
    };

    const setIsLoading = vi.fn();
    const storeFile = vi.fn();
    const Page: React.FC = () => {
        const storeUnlessAlreadyUploaded = useStoreUnlessAlreadyUploaded({ isSecondaryFile: false, setIsLoading });
        React.useEffect(() => storeUnlessAlreadyUploaded(candidate, storeFile), [storeUnlessAlreadyUploaded]);
        return null;
    };
    render(
        <AppContext.Provider value={context}>
            <CurrentModuleContext.Provider value={moduleContext}>
                <CurrentOrgUnitContext.Provider value={defaultOrgUnitContextState}>
                    <CurrentPeriodContext.Provider value={defaultPeriodContextState}>
                        <Page />
                    </CurrentPeriodContext.Provider>
                </CurrentOrgUnitContext.Provider>
            </CurrentModuleContext.Provider>
        </AppContext.Provider>
    );
    return { storeFile, setIsLoading };
}

describe("useStoreUnlessAlreadyUploaded: same file after a started import (B-15)", () => {
    beforeEach(() => vi.clearAllMocks());

    it("refuses the same file after a reload while the earlier import's outcome is not recorded", async () => {
        const { storeFile, setIsLoading } = check(
            Future.success([upload({ status: "UPLOADED", eventListFileId: "id-list" })])
        );

        await waitFor(() => expect(snackbar.error).toHaveBeenCalledTimes(1));
        const message: string = snackbar.error.mock.calls[0]?.[0];
        expect(message).toContain("An import was started");
        // An unknown outcome must not be sent to Delete: the text says when to delete and when to contact GLASS.
        expect(message).toContain("If that import showed its result, delete that upload");
        expect(message).toContain("do not delete it: contact the GLASS team");
        expect(message).not.toContain("delete the earlier upload first");
        expect(storeFile).not.toHaveBeenCalled();
        expect(setIsLoading).toHaveBeenCalledWith(false);
    });

    it("stores the file again once the rejected upload was deleted", async () => {
        const { storeFile } = check(
            Future.success([upload({ status: "UPLOADED", eventListFileId: "id-list", eventListDataDeleted: true })])
        );

        await waitFor(() => expect(storeFile).toHaveBeenCalledTimes(1));
        expect(snackbar.error).not.toHaveBeenCalled();
    });

    it("stores an ordinary new file", async () => {
        const { storeFile } = check(Future.success([upload({ status: "UPLOADED", fileName: "other.csv" })]));

        await waitFor(() => expect(storeFile).toHaveBeenCalledTimes(1));
        expect(snackbar.error).not.toHaveBeenCalled();
    });

    it("keeps the earlier wording for a file whose data is recorded as imported", async () => {
        const { storeFile } = check(Future.success([upload({ status: "VALIDATED", eventListFileId: "id-list" })]));

        await waitFor(() => expect(snackbar.error).toHaveBeenCalledTimes(1));
        expect(snackbar.error.mock.calls[0]?.[0]).toContain("delete the earlier upload first");
        expect(storeFile).not.toHaveBeenCalled();
    });

    // IMPORTED outside AMC means DHIS2 saved the file with errors: the file stays blocked, and the message says why.
    it("refuses the same file while the earlier upload is IMPORTED, and says it was imported with errors", async () => {
        const { storeFile, setIsLoading } = check(Future.success([upload({ status: "IMPORTED" })]));

        await waitFor(() => expect(snackbar.error).toHaveBeenCalledTimes(1));
        const message: string = snackbar.error.mock.calls[0]?.[0];
        expect(message).toContain("imported with errors");
        expect(message).toContain("some of its data may already be in GLASS");
        expect(message).toContain("delete the earlier upload first");
        expect(storeFile).not.toHaveBeenCalled();
        expect(setIsLoading).toHaveBeenCalledWith(false);
    });

    it("stores the file again once the IMPORTED upload's data was deleted", async () => {
        const { storeFile } = check(Future.success([upload({ status: "IMPORTED", eventListDataDeleted: true })]));

        await waitFor(() => expect(storeFile).toHaveBeenCalledTimes(1));
        expect(snackbar.error).not.toHaveBeenCalled();
    });

    it("fails closed: if the uploads cannot be read, the file is not stored", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        const { storeFile, setIsLoading } = check(Future.error("network down"));

        await waitFor(() => expect(snackbar.error).toHaveBeenCalledTimes(1));
        expect(snackbar.error.mock.calls[0]?.[0]).toContain("Could not check whether this file was already uploaded");
        expect(storeFile).not.toHaveBeenCalled();
        expect(setIsLoading).toHaveBeenCalledWith(false);
    });
});

describe("useStoreUnlessAlreadyUploaded: a different file beside an unresolved upload", () => {
    beforeEach(() => vi.clearAllMocks());

    const corrected = { ...file, fileName: "individual_2025_corrected.csv", rows: 140 };

    it("refuses a corrected file while the earlier upload was imported with errors, and says to delete it first", async () => {
        const { storeFile, setIsLoading } = check(Future.success([upload({ status: "IMPORTED" })]), corrected);

        await waitFor(() => expect(snackbar.error).toHaveBeenCalledTimes(1));
        const message: string = snackbar.error.mock.calls[0]?.[0];
        expect(message).toContain("An earlier file for");
        expect(message).toContain("is unfinished");
        expect(message).toContain("Delete that upload in the list of uploads");
        expect(message).toContain("individual_2025.csv");
        expect(storeFile).not.toHaveBeenCalled();
        expect(setIsLoading).toHaveBeenCalledWith(false);
    });

    it("keeps the started-import wording (do not delete if the outcome is unconfirmed) for a different file", async () => {
        const { storeFile } = check(
            Future.success([upload({ status: "UPLOADED", eventListFileId: "id-list" })]),
            corrected
        );

        await waitFor(() => expect(snackbar.error).toHaveBeenCalledTimes(1));
        const message: string = snackbar.error.mock.calls[0]?.[0];
        expect(message).toContain("An import was started");
        expect(message).toContain("do not delete it: contact the GLASS team");
        expect(storeFile).not.toHaveBeenCalled();
    });

    it("does not tell the user to delete when the deletion already failed and Delete is disabled", async () => {
        const { storeFile } = check(
            Future.success([upload({ status: "COMPLETED", errorAsyncDeleting: true })]),
            corrected
        );

        await waitFor(() => expect(snackbar.error).toHaveBeenCalledTimes(1));
        const message: string = snackbar.error.mock.calls[0]?.[0];
        expect(message).toContain("deletion of an earlier upload");
        expect(message).toContain("contact the GLASS team");
        expect(message).not.toContain("delete the earlier upload first");
        expect(storeFile).not.toHaveBeenCalled();
    });

    it("keeps the same-file wording when the identical file was imported with errors", async () => {
        const { storeFile } = check(Future.success([upload({ status: "IMPORTED" })]));

        await waitFor(() => expect(snackbar.error).toHaveBeenCalledTimes(1));
        expect(snackbar.error.mock.calls[0]?.[0]).toContain("This file was already uploaded");
        expect(storeFile).not.toHaveBeenCalled();
    });

    it.each(["VALIDATED", "COMPLETED"] as const)(
        "stores a distinct second file beside a healthy %s upload",
        async status => {
            const { storeFile } = check(Future.success([upload({ status })]), corrected);

            await waitFor(() => expect(storeFile).toHaveBeenCalledTimes(1));
            expect(snackbar.error).not.toHaveBeenCalled();
        }
    );

    it("stores the corrected file once the earlier upload was deleted", async () => {
        const { storeFile } = check(Future.success([]), corrected);

        await waitFor(() => expect(storeFile).toHaveBeenCalledTimes(1));
        expect(snackbar.error).not.toHaveBeenCalled();
    });
});
