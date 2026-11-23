import { vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AppContext, AppContextState } from "../../../contexts/app-context";
import { CurrentModuleContext, defaultModuleContextState } from "../../../contexts/current-module-context";
import { CurrentOrgUnitContext, defaultOrgUnitContextState } from "../../../contexts/current-orgUnit-context";
import { CurrentPeriodContext, defaultPeriodContextState } from "../../../contexts/current-period-context";
import { UploadPrimaryFile } from "../UploadPrimaryFile";
import { UploadSecondary } from "../UploadSecondary";

/*
 * B-05. "Remove file" deletes the file's upload at once. With two tabs open on different countries, the user could not
 * see which upload a click would delete; it now asks first and names the file, country, module and year.
 */

const snackbar = { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() };

vi.mock("@eyeseetea/d2-ui-components", async importOriginal => ({
    ...(await importOriginal<typeof import("@eyeseetea/d2-ui-components")>()),
    useSnackbar: () => snackbar,
}));

const noop = () => {};

function renderPicker(kind: "RIS" | "SAMPLE") {
    const remove = vi.fn();
    const file = new File(["x"], kind === "RIS" ? "ris_2024.csv" : "sample_2024.csv");
    const picker =
        kind === "RIS" ? (
            <UploadPrimaryFile
                primaryFile={file}
                setPrimaryFile={noop}
                setPrimaryFileTotalRows={noop}
                validate={noop}
                batchId="DS1"
                removePrimaryFile={remove}
                isLoading={false}
                setIsLoading={noop}
                dataSubmissionId="submission-1"
                setPrimaryUploadId={noop}
            />
        ) : (
            <UploadSecondary
                secondaryFile={file}
                setSecondaryFile={noop}
                setSecondaryFileTotalRows={noop}
                setHasSecondaryFile={noop}
                batchId="DS1"
                validate={noop}
                removeSecondaryFile={remove}
                isLoading={false}
                setIsLoading={noop}
                dataSubmissionId="submission-1"
                setSecondaryUploadId={noop}
            />
        );

    render(
        <AppContext.Provider value={{ compositionRoot: {} } as unknown as AppContextState}>
            <CurrentModuleContext.Provider
                value={{
                    ...defaultModuleContextState,
                    currentModuleAccess: { ...defaultModuleContextState.currentModuleAccess, moduleName: "AMR" },
                }}
            >
                <CurrentOrgUnitContext.Provider
                    value={{
                        ...defaultOrgUnitContextState,
                        currentOrgUnitAccess: {
                            ...defaultOrgUnitContextState.currentOrgUnitAccess,
                            orgUnitId: "countryA",
                            orgUnitName: "Norway",
                        },
                    }}
                >
                    <CurrentPeriodContext.Provider value={{ ...defaultPeriodContextState, currentPeriod: "2024" }}>
                        {picker}
                    </CurrentPeriodContext.Provider>
                </CurrentOrgUnitContext.Provider>
            </CurrentModuleContext.Provider>
        </AppContext.Provider>
    );

    // The remove button sits next to the file name.
    const removeButton = () => {
        const button = screen.getByText(new RegExp(file.name)).closest("div")?.querySelector("button");
        if (!button) throw new Error("No remove button next to the file name");
        return button;
    };
    return { remove, removeButton, fileName: file.name };
}

describe.each(["RIS", "SAMPLE"] as const)("Remove file (%s file) asks first (B-05)", kind => {
    it("does not remove on the first click, and names the file, country, module and year", async () => {
        const { remove, removeButton, fileName } = renderPicker(kind);

        await userEvent.click(removeButton());

        const dialog = await screen.findByRole("dialog");
        expect(dialog.textContent).toContain(fileName);
        expect(dialog.textContent).toContain("Norway");
        expect(dialog.textContent).toContain("AMR");
        expect(dialog.textContent).toContain("2024");
        expect(remove).not.toHaveBeenCalled();
    });

    it("removes nothing when the user cancels", async () => {
        const { remove, removeButton } = renderPicker(kind);

        await userEvent.click(removeButton());
        await userEvent.click(await screen.findByRole("button", { name: /cancel/i }));

        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        expect(remove).not.toHaveBeenCalled();
    });

    it("removes the file once when the user confirms", async () => {
        const { remove, removeButton } = renderPicker(kind);

        await userEvent.click(removeButton());
        await userEvent.click(await screen.findByRole("button", { name: /^remove$/i }));

        expect(remove).toHaveBeenCalledTimes(1);
    });
});
