import { vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route } from "react-router-dom";
import { PrivateRoute } from "../PrivateRoute";

/*
 * PrivateRoute sends a user without the right access back to the landing page. The upload page needs capture access;
 * every other page needs read access. The router matches "/upload/" and "/upload" to the same page, so both must be
 * checked the same way (3A-18).
 */

const snackbar = { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() };
const access: { capture: boolean | undefined; read: boolean | undefined } = { capture: undefined, read: undefined };

vi.mock("@eyeseetea/d2-ui-components", async importOriginal => ({
    ...(await importOriginal<typeof import("@eyeseetea/d2-ui-components")>()),
    useSnackbar: () => snackbar,
}));
vi.mock("../../../hooks/useGlassCaptureAccess", () => ({ useGlassCaptureAccess: () => access.capture }));
vi.mock("../../../hooks/useGlassReadAccess", () => ({ useGlassReadAccess: () => access.read }));
// One value for every render, as the real context gives: the effect depends on it and would run on every render.
vi.mock("../../../contexts/sidebar-modules-context", () => {
    const context = { accessibleModules: [] };
    return { useSideBarModulesContext: () => context };
});

/** Opens `path` as a user with the given access and returns the path the user ends on. */
async function open(path: string, userAccess: { capture: boolean; read: boolean }) {
    cleanup();
    access.capture = userAccess.capture;
    access.read = userAccess.read;
    render(
        <MemoryRouter initialEntries={[path]}>
            <Route
                path="*"
                render={({ location }) => (
                    <PrivateRoute pathname={location.pathname}>
                        <div data-testid="path">{location.pathname}</div>
                    </PrivateRoute>
                )}
            />
        </MemoryRouter>
    );
    // Give the effect time to redirect before reading where the user is.
    await waitFor(() => expect(screen.getByTestId("path")).toBeTruthy());
    return screen.getByTestId("path").textContent;
}

describe("PrivateRoute", () => {
    beforeEach(() => vi.clearAllMocks());

    const readOnlyUser = { capture: false, read: true };

    it("sends a user without capture access away from /upload", async () => {
        expect(await open("/upload", readOnlyUser)).toBe("/");
        expect(snackbar.warning).toHaveBeenCalledWith("You don't have capture access to this page");
    });

    // 3A-18: this page used to open for such a user (only the read-access check ran).
    it("sends a user without capture access away from /upload/ with a trailing slash", async () => {
        expect(await open("/upload/", readOnlyUser)).toBe("/");
        expect(snackbar.warning).toHaveBeenCalledWith("You don't have capture access to this page");
    });

    it("does not treat a page whose name only starts with upload as the upload page", async () => {
        expect(await open("/uploads-report", readOnlyUser)).toBe("/uploads-report");
        expect(snackbar.warning).not.toHaveBeenCalled();
    });

    it("lets a user with capture access open /upload and /upload/", async () => {
        expect(await open("/upload", { capture: true, read: true })).toBe("/upload");
        expect(await open("/upload/", { capture: true, read: true })).toBe("/upload/");
    });

    it("lets a read-only user open the other pages", async () => {
        expect(await open("/data-file-history", readOnlyUser)).toBe("/data-file-history");
        expect(snackbar.warning).not.toHaveBeenCalled();
    });

    it("sends a user without read access away from the other pages", async () => {
        expect(await open("/data-file-history", { capture: false, read: false })).toBe("/");
        expect(snackbar.warning).toHaveBeenCalledWith("You don't have read access to this page");
    });
});
