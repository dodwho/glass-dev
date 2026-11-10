import React from "react";
import { CompositionRoot } from "../../CompositionRoot";
import { GlassUploads } from "../../domain/entities/GlassUploads";
import { useCurrentModuleContext } from "../contexts/current-module-context";
import { useCurrentOrgUnitContext } from "../contexts/current-orgUnit-context";
import { GlassState } from "./State";

export type GlassUploadsState = GlassState<GlassUploads[]>;

export function useGlassUploads(compositionRoot: CompositionRoot) {
    const {
        currentModuleAccess: { moduleId },
    } = useCurrentModuleContext();
    const {
        currentOrgUnitAccess: { orgUnitId },
    } = useCurrentOrgUnitContext();

    const [uploads, setUploads] = React.useState<GlassUploadsState>({
        kind: "loading",
    });

    React.useEffect(() => {
        // Switching country cancels the request of the previous one, so a slow answer cannot replace the list.
        return compositionRoot.glassUploads.getByModuleOU(moduleId, orgUnitId).run(
            uploads => setUploads({ kind: "loaded", data: uploads }),
            error => setUploads({ kind: "error", message: error })
        );
    }, [compositionRoot, moduleId, orgUnitId]);

    return uploads;
}
