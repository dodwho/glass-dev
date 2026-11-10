import { render } from "@testing-library/react";
import { useWarnBeforeLeaving } from "../useWarnBeforeLeaving";

const Screen = ({ working }: { working: boolean }) => {
    useWarnBeforeLeaving(working);
    return null;
};

/** True when the browser would ask the user before closing the tab. */
function wouldAskBeforeLeaving(): boolean {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
}

describe("useWarnBeforeLeaving", () => {
    it("does not ask while nothing is running", () => {
        render(<Screen working={false} />);

        expect(wouldAskBeforeLeaving()).toBe(false);
    });

    it("asks while an import or delete is running", () => {
        render(<Screen working={true} />);

        expect(wouldAskBeforeLeaving()).toBe(true);
    });

    it("stops asking when the work ends", () => {
        const { rerender } = render(<Screen working={true} />);
        expect(wouldAskBeforeLeaving()).toBe(true);

        rerender(<Screen working={false} />);

        expect(wouldAskBeforeLeaving()).toBe(false);
    });

    it("stops asking when the screen is closed", () => {
        const { unmount } = render(<Screen working={true} />);

        unmount();

        expect(wouldAskBeforeLeaving()).toBe(false);
    });
});
