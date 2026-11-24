import _ from "lodash";
import { Future, FutureData } from "../entities/Future";
import { checkEditMode } from "../entities/GlassDataSubmission";
import { GlassDataSubmissionsRepository } from "../repositories/GlassDataSubmissionRepository";

export type DataSubmissionKey = { module: string; orgUnit: string; period: string };

/**
 * Fails, before anything is written, unless the stored submission of every key is in edit mode. The screens hide the
 * actions outside edit mode; this covers a page left open while the status changed, a direct URL and another tab.
 * It reads then writes, and the store has no compare-and-set: a status change between the read and the write is not
 * caught. It runs in the browser, so it is a correctness check, not access control (DHIS2 does not enforce it).
 */
export function ensureEditMode(
    repository: GlassDataSubmissionsRepository,
    keys: DataSubmissionKey[],
    action: string
): FutureData<void> {
    const uniqueKeys = _.uniqBy(keys, ({ module, orgUnit, period }) => [module, orgUnit, period].join("|"));
    return Future.sequential(
        uniqueKeys.map(({ module, orgUnit, period }) =>
            repository.getSpecificDataSubmission(module, orgUnit, period).map(checkEditMode)
        )
    ).flatMap(checks => {
        const notAllowed = checks.flatMap(check => (check.kind === "allowed" ? [] : [check]))[0];
        return notAllowed
            ? Future.error(`${action} refused: ${notAllowed.reason}. Please reload the page.`)
            : Future.success(undefined);
    });
}
