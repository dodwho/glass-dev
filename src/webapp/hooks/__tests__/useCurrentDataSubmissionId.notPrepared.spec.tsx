import { render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Future, FutureData } from "../../../domain/entities/Future";
import { GlassDataSubmission, submissionNotPreparedMessage } from "../../../domain/entities/GlassDataSubmission";
import { AppContext, AppContextState } from "../../contexts/app-context";
import { useCurrentDataSubmissionId } from "../useCurrentDataSubmissionId";

/* The current-period screens ask for one submission. A country whose submission was not prepared gets one clear message. */

const snackbar = { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() };
vi.mock("@eyeseetea/d2-ui-components", async importOriginal => ({
    ...(await importOriginal<typeof import("@eyeseetea/d2-ui-components")>()),
    useSnackbar: () => snackbar,
}));

function setup(result: () => FutureData<GlassDataSubmission>) {
    const getSpecificDataSubmission = vi.fn(result);
    const appContext = {
        compositionRoot: { glassDataSubmission: { getSpecificDataSubmission } },
        currentUser: { quarterlyPeriodModules: [] },
    } as unknown as AppContextState;
    const Probe: React.FC = () => <div data-testid="id">{useCurrentDataSubmissionId("m1", "AMC", "ou1", "2025")}</div>;
    const view = render(
        <AppContext.Provider value={appContext}>
            <Probe />
        </AppContext.Provider>
    );
    return { view, getSpecificDataSubmission };
}

describe("useCurrentDataSubmissionId: submission not prepared", () => {
    beforeEach(() => vi.clearAllMocks());

    it("shows only the not-prepared message, without the generic 'Error fetching' prefix", async () => {
        setup(() => Future.error(submissionNotPreparedMessage()));

        await waitFor(() => expect(snackbar.error).toHaveBeenCalledTimes(1));
        expect(snackbar.error).toHaveBeenCalledWith(submissionNotPreparedMessage());
    });

    it("any other error keeps the existing text", async () => {
        setup(() => Future.error("Cannot find data submission"));

        await waitFor(() => expect(snackbar.error).toHaveBeenCalledTimes(1));
        expect(snackbar.error).toHaveBeenCalledWith("Error fetching data submission : Cannot find data submission");
    });

    it("a present submission: its id is returned and nothing is shown", async () => {
        const { view } = setup(() => Future.success({ id: "sub1" } as GlassDataSubmission));

        await waitFor(() => expect(view.getByTestId("id").textContent).toBe("sub1"));
        expect(snackbar.error).not.toHaveBeenCalled();
    });
});
