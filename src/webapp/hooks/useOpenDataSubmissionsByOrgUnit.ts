import { useEffect, useState } from "react";
import { DataSubmissionsRead, GlassDataSubmission, isEditModeStatus } from "../../domain/entities/GlassDataSubmission";
import { GlassModule } from "../../domain/entities/GlassModule";
import { GlassState } from "./State";
import { useAppContext } from "../contexts/app-context";
import { useCurrentOrgUnitContext } from "../contexts/current-orgUnit-context";
import { useSideBarModulesContext } from "../contexts/sidebar-modules-context";

type GlassDataSubmissionData = {
    dataSubmission: GlassDataSubmission;
    module?: GlassModule;
};

/** A blocked submission (MF-10) is only a notice: the reference to quote to GLASS support, never a card or a status. */
export type BlockedOpenDataSubmission = { id: string; period: string; moduleName: string };

export type OpenDataSubmissions = { open: GlassDataSubmissionData[]; blocked: BlockedOpenDataSubmission[] };

export function splitOpenDataSubmissions(
    read: DataSubmissionsRead,
    accessibleModules: Pick<GlassModule, "id" | "name">[]
): OpenDataSubmissions {
    const open = read.submissions
        .filter(data => data.module !== undefined && isEditModeStatus(data.status))
        .map(dataSubmission => ({
            dataSubmission,
            module: accessibleModules.find(module => dataSubmission.module === module.id) as GlassModule | undefined,
        }));
    const blocked = read.blocked.flatMap(({ id, period, module }) => {
        const found = accessibleModules.find(accessible => accessible.id === module);
        return found ? [{ id, period, moduleName: found.name }] : [];
    });
    return { open, blocked };
}

export function useOpenDataSubmissionsByOrgUnit() {
    const { compositionRoot } = useAppContext();
    const { currentOrgUnitAccess } = useCurrentOrgUnitContext();
    const { accessibleModules, isLoading } = useSideBarModulesContext();
    const [openDataSubmissions, setOpenDataSubmissions] = useState<GlassState<OpenDataSubmissions>>({
        kind: "loading",
    });

    useEffect(() => {
        if (!isLoading) {
            compositionRoot.glassDataSubmission.getOpenDataSubmissionsByOU(currentOrgUnitAccess.orgUnitId).run(
                read =>
                    setOpenDataSubmissions({ kind: "loaded", data: splitOpenDataSubmissions(read, accessibleModules) }),
                error => setOpenDataSubmissions({ kind: "error", message: error })
            );
        }
    }, [accessibleModules, compositionRoot.glassDataSubmission, currentOrgUnitAccess.orgUnitId, isLoading]);

    return openDataSubmissions;
}
