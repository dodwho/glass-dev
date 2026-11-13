import { vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { Suspense } from "react";
import { lazyPage, PageErrorBoundary } from "../lazyPage";

/*
 * A page that cannot be fetched (a tab left open across a release, or the network down) must reload once and then
 * show a message, never reload in a loop. A page that loads must come out of its named export.
 */

const reload = vi.fn();
const originalLocation = window.location;

beforeEach(() => {
    sessionStorage.clear();
    reload.mockClear();
    Object.defineProperty(window, "location", { configurable: true, value: { ...originalLocation, reload } });
    vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
    Object.defineProperty(window, "location", { configurable: true, value: originalLocation });
    vi.restoreAllMocks();
});

function renderPage(load: () => Promise<{ Page: React.ComponentType }>, resetKey = "/a") {
    const Page = lazyPage(load, "Page");
    return render(
        <PageErrorBoundary resetKey={resetKey}>
            <Suspense fallback={<div>loading</div>}>
                <Page />
            </Suspense>
        </PageErrorBoundary>
    );
}

describe("lazyPage", () => {
    it("renders the named export of the loaded module", async () => {
        renderPage(() => Promise.resolve({ Page: () => <div>the page</div> }));

        expect(await screen.findByText("the page")).toBeTruthy();
        expect(reload).not.toHaveBeenCalled();
    });

    it("reloads once when the page cannot be fetched", async () => {
        renderPage(() => Promise.reject(new Error("Failed to fetch dynamically imported module")));

        await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
        expect(sessionStorage.getItem("glass-page-chunk-reload")).toBe("1");
        expect(screen.queryByText("This page could not be loaded")).toBeNull();
    });

    it("shows the message and does not reload again when the page still cannot be fetched after a reload", async () => {
        sessionStorage.setItem("glass-page-chunk-reload", "1");

        renderPage(() => Promise.reject(new Error("Failed to fetch dynamically imported module")));

        expect(await screen.findByText("This page could not be loaded")).toBeTruthy();
        expect(reload).not.toHaveBeenCalled();
    });

    it("allows a new reload after a page has loaded", async () => {
        sessionStorage.setItem("glass-page-chunk-reload", "1");

        renderPage(() => Promise.resolve({ Page: () => <div>the page</div> }));

        expect(await screen.findByText("the page")).toBeTruthy();
        expect(sessionStorage.getItem("glass-page-chunk-reload")).toBeNull();
    });
});

describe("PageErrorBoundary", () => {
    it("clears the message when the user goes to another page", () => {
        const Broken = () => {
            throw new Error("broken");
        };
        const { rerender } = render(
            <PageErrorBoundary resetKey="/a">
                <Broken />
            </PageErrorBoundary>
        );
        expect(screen.getByText("This page stopped with an error")).toBeTruthy();

        rerender(
            <PageErrorBoundary resetKey="/b">
                <div>another page</div>
            </PageErrorBoundary>
        );

        expect(screen.getByText("another page")).toBeTruthy();
    });
});
