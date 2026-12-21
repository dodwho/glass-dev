import React, { useCallback } from "react";
import { GlassState } from "./State";
import { useAppContext } from "../contexts/app-context";
import { Id } from "../../domain/entities/Ref";
import { useSnackbar } from "@eyeseetea/d2-ui-components";
import { GlassAsyncDeletion } from "../../domain/entities/GlassAsyncDeletions";
import i18n from "@eyeseetea/d2-ui-components/locales";
import { withUserReason } from "../utils/userMessage";

export type GlassUploadsAsyncDeletionsState = GlassState<GlassAsyncDeletion[]>;

type State = {
    asyncDeletions: GlassUploadsAsyncDeletionsState;
    /** onQueued runs once the queue entry has been saved and read back; onFailed when it could not be (nothing is queued). */
    setToAsyncDeletions: (uploadIdToDelete: Id, onResult?: { onQueued?: () => void; onFailed?: () => void }) => void;
};

export function useGlassUploadsAsyncDeletions(): State {
    const { compositionRoot } = useAppContext();
    const snackbar = useSnackbar();

    const [asyncDeletions, setAsyncDeletions] = React.useState<GlassUploadsAsyncDeletionsState>({
        kind: "loading",
    });

    const getAsyncDeletions = useCallback(() => {
        compositionRoot.glassUploads.getAsyncDeletions().run(
            deletions => setAsyncDeletions({ kind: "loaded", data: deletions }),
            error => setAsyncDeletions({ kind: "error", message: error })
        );
    }, [compositionRoot.glassUploads]);

    React.useEffect(() => {
        getAsyncDeletions();
    }, [getAsyncDeletions]);

    const setToAsyncDeletions = useCallback(
        (uploadIdToDelete: Id, onResult?: { onQueued?: () => void; onFailed?: () => void }) => {
            compositionRoot.glassUploads.setToAsyncDeletions(uploadIdToDelete).run(
                () => {
                    // Accepted is not done: the files are still there until the server has deleted them.
                    snackbar.info(
                        i18n.t(
                            "The deletion was queued and has not happened yet: the server deletes the files in the background, which can take a while. You can leave this page; the Status column shows how far it is."
                        )
                    );
                    getAsyncDeletions();
                    onResult?.onQueued?.();
                },
                error => {
                    snackbar.error(
                        withUserReason(i18n.t("The deletion was not queued and nothing was deleted"), error)
                    );
                    console.error(error);
                    onResult?.onFailed?.();
                }
            );
        },
        [compositionRoot.glassUploads, getAsyncDeletions, snackbar]
    );

    return {
        asyncDeletions,
        setToAsyncDeletions,
    };
}
