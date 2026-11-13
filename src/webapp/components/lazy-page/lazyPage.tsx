import i18n from "@eyeseetea/d2-ui-components/locales";
import { CircularProgress } from "@material-ui/core";
import React, { ComponentType, lazy } from "react";

const RELOAD_FLAG = "glass-page-chunk-reload";

/**
 * A page whose code is downloaded the first time it is opened, not with the first screen.
 *
 * After a release the files of the old version are gone, so a tab left open since before it fails to fetch a page.
 * One reload then loads the new version. A second failure in a row is not a stale tab (e.g. the network is down):
 * it is thrown to the PageErrorBoundary instead of reloading in a loop.
 */
export function lazyPage<Name extends string>(load: () => Promise<Record<Name, ComponentType>>, name: Name) {
    return lazy(() =>
        load().then(
            pages => {
                clearReloadFlag();
                return { default: pages[name] };
            },
            error => reloadOnce(error)
        )
    );
}

/** The page's code could not be downloaded (stale tab after a release, or no connection), as opposed to a crash. */
class PageLoadError extends Error {}

function reloadOnce(error: unknown): Promise<never> {
    try {
        if (sessionStorage.getItem(RELOAD_FLAG)) throw new PageLoadError(String(error));
        sessionStorage.setItem(RELOAD_FLAG, "1");
    } catch {
        throw new PageLoadError(String(error));
    }
    window.location.reload();
    return new Promise(() => {});
}

function clearReloadFlag(): void {
    try {
        sessionStorage.removeItem(RELOAD_FLAG);
    } catch {
        // Storage can be blocked: the only effect is that a later stale tab shows the message instead of reloading.
    }
}

export const PageLoading: React.FC = () => (
    <div style={{ display: "flex", justifyContent: "center", padding: 40 }}>
        <CircularProgress />
    </div>
);

type PageErrorBoundaryProps = { resetKey: string };
type PageErrorBoundaryState = { error?: Error; resetKey: string };

/** Shows why a page could not be loaded, and clears itself when the user goes to another page. */
export class PageErrorBoundary extends React.Component<PageErrorBoundaryProps, PageErrorBoundaryState> {
    state: PageErrorBoundaryState = { resetKey: this.props.resetKey };

    static getDerivedStateFromError(error: Error): Partial<PageErrorBoundaryState> {
        return { error };
    }

    static getDerivedStateFromProps(
        props: PageErrorBoundaryProps,
        state: PageErrorBoundaryState
    ): Partial<PageErrorBoundaryState> | null {
        return props.resetKey === state.resetKey ? null : { error: undefined, resetKey: props.resetKey };
    }

    componentDidCatch(error: Error): void {
        console.error(error);
    }

    render() {
        const { error } = this.state;
        if (!error) return this.props.children;
        const isLoadError = error instanceof PageLoadError;
        return (
            <div style={{ margin: 20 }}>
                <h3>
                    {isLoadError ? i18n.t("This page could not be loaded") : i18n.t("This page stopped with an error")}
                </h3>
                <p>
                    {isLoadError
                        ? i18n.t("The app may have been updated or the connection lost. Reload the page to try again.")
                        : `${i18n.t("Please report this error to the GLASS team")}: ${error.message}`}
                </p>
                <a
                    href={window.location.href}
                    onClick={event => {
                        event.preventDefault();
                        window.location.reload();
                    }}
                >
                    {i18n.t("Reload the page")}
                </a>
            </div>
        );
    }
}
