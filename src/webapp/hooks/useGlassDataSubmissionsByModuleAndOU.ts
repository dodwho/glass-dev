import _ from "lodash";
import { useEffect, useState } from "react";
import { DataSubmissionsRead, DataSubmissionStatusTypes } from "../../domain/entities/GlassDataSubmission";
import { useAppContext } from "../contexts/app-context";
import { GlassState } from "./State";

/**
 * One line of the History page. A blocked submission (MF-10) is a row with no real status: it carries no diagnostic, so
 * no screen can show one to a country.
 */
export type DataSubmissionRow =
    | { kind: "submission"; id: string; period: string; status: DataSubmissionStatusTypes }
    | { kind: "blocked"; id: string; period: string; status: "BLOCKED" };

type GlassDataSubmissionsState = GlassState<DataSubmissionRow[]>;

export function toDataSubmissionRows(read: DataSubmissionsRead): DataSubmissionRow[] {
    const rows: DataSubmissionRow[] = [
        ...read.submissions.map(
            ({ id, period, status }): DataSubmissionRow => ({ kind: "submission", id, period, status })
        ),
        ...read.blocked.map(
            ({ id, period }): DataSubmissionRow => ({ kind: "blocked", id, period, status: "BLOCKED" })
        ),
    ];
    return _.orderBy(rows, ["period"], ["desc"]);
}

export function useGlassDataSubmissionsByModuleAndOU(moduleId: string, orgUnit: string) {
    const { compositionRoot } = useAppContext();
    const [dataSubmissions, setDataSubmissions] = useState<GlassDataSubmissionsState>({
        kind: "loading",
    });
    const [refetch, setRefetch] = useState({});

    useEffect(() => {
        if (moduleId !== "" && orgUnit !== "")
            compositionRoot.glassDataSubmission.getDataSubmissionsByModuleAndOU(moduleId, orgUnit).run(
                dataSubmissionsByModule => {
                    setDataSubmissions({ kind: "loaded", data: toDataSubmissionRows(dataSubmissionsByModule) });
                },
                error => setDataSubmissions({ kind: "error", message: error })
            );
    }, [setDataSubmissions, compositionRoot.glassDataSubmission, moduleId, orgUnit, refetch]);

    return { dataSubmissions, setDataSubmissions, setRefetch };
}
