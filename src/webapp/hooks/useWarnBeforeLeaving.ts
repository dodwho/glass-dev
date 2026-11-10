import { useEffect } from "react";

/**
 * While `active` (an import or a delete is running), the browser asks for confirmation before the tab is closed or
 * reloaded: leaving would stop the work half-way. The text of the question is the browser's own.
 */
export function useWarnBeforeLeaving(active: boolean): void {
    useEffect(() => {
        if (!active) return;

        const warn = (event: BeforeUnloadEvent) => {
            event.preventDefault();
            event.returnValue = ""; // older browsers only ask when this is set
        };
        window.addEventListener("beforeunload", warn);
        return () => window.removeEventListener("beforeunload", warn);
    }, [active]);
}
