import { useEffect, useState } from "react";
import { useSnackbar } from "@eyeseetea/d2-ui-components";
import i18n from "@eyeseetea/d2-ui-components/locales";
import { LineListDetails } from "../../domain/entities/GlassModule";
import { OrgUnitAccess } from "../../domain/entities/User";
import { useAppContext } from "../contexts/app-context";
import { useCurrentModuleContext } from "../contexts/current-module-context";
import { useCurrentOrgUnitContext } from "../contexts/current-orgUnit-context";

export function useDownloadAllData() {
    const { compositionRoot } = useAppContext();
    const { currentModuleAccess } = useCurrentModuleContext();
    const { currentOrgUnitAccess } = useCurrentOrgUnitContext();
    const snackbar = useSnackbar();
    const [downloadAllLoading, setDownloadAllLoading] = useState(false);
    const [moduleLineListings, setModuleLineListings] = useState<LineListDetails[]>();

    useEffect(() => {
        setDownloadAllLoading(true);
        compositionRoot.downloads.getDownloadButtonDetails(currentModuleAccess.moduleName).run(
            lineListDetails => {
                setModuleLineListings(lineListDetails);
                setDownloadAllLoading(false);
            },
            err => {
                snackbar.error(`${i18n.t("The download buttons could not be loaded")}: ${err}`);
                setDownloadAllLoading(false);
            }
        );
    }, [compositionRoot.downloads, currentModuleAccess.moduleName, snackbar]);

    const downloadAllData = (lineList: LineListDetails) => {
        // Taken at the click, so switching country while the request runs cannot mislabel the file.
        const country = currentOrgUnitAccess;
        const lineListName = lineList.name ?? lineList.id;
        const sameNameCount = moduleLineListings?.filter(other => other.name === lineList.name).length ?? 0;
        const fileName = downloadAllFileName(
            lineListName,
            country,
            new Date(),
            sameNameCount > 1 ? lineList.id : undefined
        );

        setDownloadAllLoading(true);
        compositionRoot.downloads.downloadAllData(lineList, country.orgUnitId).run(
            file => {
                const downloadSimulateAnchor = document.createElement("a");
                downloadSimulateAnchor.href = URL.createObjectURL(file);
                downloadSimulateAnchor.download = fileName;
                document.body.appendChild(downloadSimulateAnchor);
                downloadSimulateAnchor.click();
                setDownloadAllLoading(false);
                void hasDataRows(file).then(hasRows => {
                    if (!hasRows)
                        snackbar.info(
                            i18n.t("No records for {{country}} in {{lineList}}: the file holds only the column names", {
                                country: country.orgUnitName,
                                lineList: lineListName,
                            })
                        );
                });
            },
            error => {
                snackbar.error(`${i18n.t("Download failed, no file was saved")}: ${error}`);
                setDownloadAllLoading(false);
            }
        );
    };

    return { moduleLineListings, downloadAllData, downloadAllLoading };
}

/**
 * `<line list>-<country code>-<YYYY-MM-DD>.csv`, the `-<orgUnitCode>-` pattern of the app's other downloads. Each
 * part is reduced to letters, accents, digits, space, dot, underscore and hyphen, so no path separator or reserved
 * character reaches the file system. Only metadata (line list name, country code, date) goes into it.
 */
export function downloadAllFileName(
    lineListName: string,
    country: Pick<OrgUnitAccess, "orgUnitId" | "orgUnitCode" | "orgUnitName">,
    date: Date,
    lineListId?: string
): string {
    const name = [safeFileNamePart(lineListName) || "line-list", lineListId && safeFileNamePart(lineListId)]
        .filter(Boolean)
        .join("-");
    const countryPart =
        safeFileNamePart(country.orgUnitCode) ||
        safeFileNamePart(country.orgUnitName) ||
        safeFileNamePart(country.orgUnitId);
    const day = [date.getFullYear(), date.getMonth() + 1, date.getDate()]
        .map(part => String(part).padStart(2, "0"))
        .join("-");

    return `${name}-${countryPart}-${day}.csv`;
}

function safeFileNamePart(value: string | undefined): string {
    return (value ?? "")
        .replace(/\s+/g, " ")
        .replace(/[^\p{L}\p{M}\p{N} ._-]+/gu, "_")
        .replace(/^[\s._-]+|[\s._-]+$/g, "")
        .slice(0, 80);
}

/** Whether the CSV has a row after the header (analytics answers a header only when the country has no data). */
async function hasDataRows(file: Blob): Promise<boolean> {
    const head = await file.slice(0, 128 * 1024).text();
    return head
        .split(/\r?\n/)
        .slice(1)
        .some(line => line.trim() !== "");
}
