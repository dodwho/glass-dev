import { vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Future, FutureData } from "../../../../domain/entities/Future";
import { MODULE_NAMES } from "../../../../domain/entities/GlassModule";
import { GlassUploads } from "../../../../domain/entities/GlassUploads";
import { GetAlreadyImportedUploadUseCase } from "../../../../domain/usecases/GetAlreadyImportedUploadUseCase";
import { AppContext, AppContextState } from "../../../contexts/app-context";
import { CurrentModuleContext, defaultModuleContextState } from "../../../contexts/current-module-context";
import { CurrentOrgUnitContext, defaultOrgUnitContextState } from "../../../contexts/current-orgUnit-context";
import { CurrentPeriodContext, defaultPeriodContextState } from "../../../contexts/current-period-context";
import { UploadPrimaryFile } from "../UploadPrimaryFile";
import { UploadSecondary } from "../UploadSecondary";

/*
 * G1 (unresolved-upload guard). The guard is tested on its own (use case and hook specs); this proves the two upload
 * screens really route a picked file through it: when it refuses, the screen must not create an upload record.
 */

const snackbar = { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() };

vi.mock("@eyeseetea/d2-ui-components", async importOriginal => ({
    ...(await importOriginal<typeof import("@eyeseetea/d2-ui-components")>()),
    useSnackbar: () => snackbar,
}));

const noop = () => {};

function earlierUpload(overrides: Partial<GlassUploads>): GlassUploads {
    return {
        id: "earlier1",
        batchId: "DS1",
        countryCode: "KOR",
        fileType: "RIS Individual",
        fileId: "file1",
        fileName: "individual_2025_v1.csv",
        inputLineNb: 0,
        outputLineNb: 0,
        period: "2025",
        specimens: [],
        status: "IMPORTED",
        uploadDate: "2026-11-24T10:00:00.000",
        dataSubmission: "ds1",
        module: "module1",
        orgUnit: "ou1",
        rows: 150,
        correspondingRisUploadId: "",
        ...overrides,
    };
}

// Real use case over a fake uploads read; every other dependency is a spy that must stay untouched.
function setup(props: { moduleName: string; uploadsRead: FutureData<GlassUploads[]> }) {
    const getAlreadyImported = new GetAlreadyImportedUploadUseCase({
        glassUploadsRepository: { getUploadsByModuleOUPeriod: () => props.uploadsRead },
        glassAsyncUploadsRepository: { getAsyncUploads: () => Future.success([]) },
    } as unknown as ConstructorParameters<typeof GetAlreadyImportedUploadUseCase>[0]);

    const validFile = Future.success({ isValid: true, rows: 160, specimens: [] });
    const upload = vi.fn(() => Future.success("new-upload-id"));
    const context = {
        compositionRoot: {
            fileSubmission: { validatePrimaryFile: () => validFile, validateSecondaryFile: () => validFile },
            glassUploads: { getAlreadyImported: getAlreadyImported.execute.bind(getAlreadyImported) },
            glassDocuments: { upload },
        },
    } as unknown as AppContextState;

    const setIsLoading = vi.fn();
    const setUploadId = vi.fn();
    const setFile = vi.fn();
    const screen_ =
        props.moduleName === MODULE_NAMES.AMC ? (
            <UploadSecondary
                secondaryFile={null}
                setSecondaryFile={setFile}
                setSecondaryFileTotalRows={noop}
                setHasSecondaryFile={noop}
                batchId="DS1"
                validate={noop}
                removeSecondaryFile={noop}
                isLoading={false}
                setIsLoading={setIsLoading}
                dataSubmissionId="submission-1"
                setSecondaryUploadId={setUploadId}
            />
        ) : (
            <UploadPrimaryFile
                primaryFile={null}
                setPrimaryFile={setFile}
                setPrimaryFileTotalRows={noop}
                validate={noop}
                batchId="DS1"
                removePrimaryFile={noop}
                isLoading={false}
                setIsLoading={setIsLoading}
                dataSubmissionId="submission-1"
                setPrimaryUploadId={setUploadId}
            />
        );

    const { container } = render(
        <AppContext.Provider value={context}>
            <CurrentModuleContext.Provider
                value={{
                    ...defaultModuleContextState,
                    currentModuleAccess: {
                        ...defaultModuleContextState.currentModuleAccess,
                        moduleName: props.moduleName,
                    },
                }}
            >
                <CurrentOrgUnitContext.Provider value={defaultOrgUnitContextState}>
                    <CurrentPeriodContext.Provider value={{ ...defaultPeriodContextState, currentPeriod: "2025" }}>
                        {screen_}
                    </CurrentPeriodContext.Provider>
                </CurrentOrgUnitContext.Provider>
            </CurrentModuleContext.Provider>
        </AppContext.Provider>
    );

    const drop = (name: string) => {
        const input = container.querySelector<HTMLInputElement>("input[type=file]");
        if (!input) throw new Error("No file input on the screen");
        return userEvent.upload(input, new File(["x"], name, { type: "text/csv" }));
    };
    return { drop, upload, setUploadId, setFile, setIsLoading };
}

describe("Upload screens call the duplicate guard before creating an upload record (G1)", () => {
    beforeEach(() => vi.clearAllMocks());

    it("primary file: an unresolved IMPORTED upload refuses a renamed file, no upload is created", async () => {
        const { drop, upload, setUploadId, setFile, setIsLoading } = setup({
            moduleName: MODULE_NAMES.AMR_INDIVIDUAL,
            uploadsRead: Future.success([earlierUpload({ status: "IMPORTED" })]),
        });

        await drop("individual_2025_v2.csv");

        await waitFor(() => expect(snackbar.error).toHaveBeenCalledTimes(1));
        const message: string = snackbar.error.mock.calls[0]?.[0];
        expect(message).toContain("An earlier file for 2025 is unfinished");
        expect(message).toContain("individual_2025_v1.csv");
        expect(upload).not.toHaveBeenCalled();
        expect(setFile).not.toHaveBeenCalled();
        expect(setUploadId).not.toHaveBeenCalled();
        expect(setIsLoading).toHaveBeenLastCalledWith(false);
    });

    it("primary file: with no earlier upload the same screen does create the upload (the test can fail)", async () => {
        const { drop, upload, setUploadId } = setup({
            moduleName: MODULE_NAMES.AMR_INDIVIDUAL,
            uploadsRead: Future.success([]),
        });

        await drop("individual_2025_v2.csv");

        await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
        expect(setUploadId).toHaveBeenCalledWith("new-upload-id");
        expect(snackbar.error).not.toHaveBeenCalled();
    });

    it("secondary file (its own call site): the one-per-period rule refuses a second file, no upload is created", async () => {
        const { drop, upload, setUploadId } = setup({
            moduleName: MODULE_NAMES.AMC,
            uploadsRead: Future.success([
                earlierUpload({
                    fileType: "Substance Level Data",
                    fileName: "substance_2025.csv",
                    status: "COMPLETED",
                }),
            ]),
        });

        await drop("substance_2025_other.csv");

        await waitFor(() => expect(snackbar.error).toHaveBeenCalledTimes(1));
        expect(snackbar.error.mock.calls[0]?.[0]).toContain("Only one file can be uploaded per country and year");
        expect(upload).not.toHaveBeenCalled();
        expect(setUploadId).not.toHaveBeenCalled();
    });

    it("renders the file chooser (sanity)", () => {
        setup({ moduleName: MODULE_NAMES.AMR_INDIVIDUAL, uploadsRead: Future.success([]) });
        expect(screen.getByText("Select file")).toBeTruthy();
    });
});
