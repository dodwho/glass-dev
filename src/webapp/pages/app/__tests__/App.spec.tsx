import { vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { Future } from "../../../../domain/entities/Future";
import { Instance } from "../../../../data/entities/Instance";
import { D2Api } from "../../../../types/d2-api";
import { App } from "../App";

/*
 * What the user sees while the app starts. A start-up call that fails used to leave a blank page (3B-06): the error
 * went nowhere and the app kept showing nothing.
 */

const startup = vi.hoisted(() => ({
    getCurrentUser: undefined as unknown as () => unknown,
    getAllCountries: undefined as unknown as () => unknown,
    validateModules: undefined as unknown as () => unknown,
}));

vi.mock("libsodium-wrappers", () => ({ default: { ready: Promise.resolve() } }));
vi.mock("../../../../app-config", () => ({ appConfig: { appKey: "glass" } }));
vi.mock("../../Router", () => ({ Router: () => <div>Landing page</div> }));
vi.mock("../../../../CompositionRoot", () => ({
    getCompositionRoot: () => ({
        instance: { getCurrentUser: () => startup.getCurrentUser() },
        countries: { getAll: () => startup.getAllCountries() },
        glassModules: { validate: () => startup.validateModules() },
    }),
}));

const user = { id: "u", username: "user" };

function renderApp() {
    return render(<App api={{} as D2Api} d2={{}} instance={new Instance({ url: "http://dhis2" })} />);
}

describe("App start-up", () => {
    beforeEach(() => {
        startup.getCurrentUser = () => Future.success(user);
        startup.getAllCountries = () => Future.success([]);
        startup.validateModules = () => Future.success(undefined);
        vi.spyOn(console, "error").mockImplementation(() => {});
    });

    it("opens the app when everything loads", async () => {
        renderApp();

        await waitFor(() => expect(screen.getByText("Landing page")).toBeTruthy());
    });

    it("shows a message and a reload link when the user cannot be loaded", async () => {
        startup.getCurrentUser = () => Future.error("Network Error");

        renderApp();

        await waitFor(() => expect(screen.getByText(/The GLASS app could not start/)).toBeTruthy());
        expect(screen.getByText(/Network Error/)).toBeTruthy();
        expect(screen.getByRole("link", { name: /Reload/ })).toBeTruthy();
        expect(screen.queryByText("Landing page")).toBeNull();
    });

    it("shows a message when nobody is logged in", async () => {
        startup.getCurrentUser = () => Future.success(undefined);

        renderApp();

        await waitFor(() => expect(screen.getByText(/User not logged in/)).toBeTruthy());
    });

    it("shows a message when the module settings are invalid", async () => {
        startup.validateModules = () => Future.error("Module AMC has no groups");

        renderApp();

        await waitFor(() => expect(screen.getByText(/Module AMC has no groups/)).toBeTruthy());
        expect(screen.queryByText("Landing page")).toBeNull();
    });
});
