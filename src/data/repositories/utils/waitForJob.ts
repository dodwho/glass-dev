import _ from "lodash";
import { WaitForResponse } from "@eyeseetea/d2-api/api/system";
import { Future, FutureData } from "../../../domain/entities/Future";
import { D2Api } from "../../../types/d2-api";
import consoleLogger from "../../../utils/consoleLogger";
import { apiToFuture } from "../../../utils/futures";

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// Longer than any real import or delete chunk, but short enough that a hung job frees its upload for a retry.
const DEFAULT_MAX_JOB_WAIT_MS = 3 * 60 * 60 * 1000;
// A job queued behind another of its type may show no notification for a while: 10 minutes at the default interval.
const DEFAULT_MAX_EMPTY_CHECKS = 600;

/**
 * Waits for a DHIS2 background job (an async import) and returns its summary, as api.system.waitFor does, except that
 * a status check that fails or hangs is retried instead of failing the save. The job goes on in DHIS2 either way, so
 * giving up on one dropped check reported "the import stopped" for data that was being stored. Each check is a read
 * with its own time limit; the job itself may run as long as it needs, up to maxWaitMs.
 *
 * Two cases end the wait with an error instead of waiting for ever (the status checks keep being answered, so
 * neither the request time limit nor the "sign of life" rule would ever notice them):
 * - DHIS2 knows nothing of the job (its task list stays empty for maxEmptyChecks checks): it was lost, for example
 *   in a DHIS2 restart.
 * - the job is still not completed after maxWaitMs.
 * The caller then treats the save as failed, as for any other error, and its own retry or undo rules apply.
 */
export function waitForJob<Type extends keyof WaitForResponse>(
    api: Pick<D2Api, "request">,
    jobType: Type,
    id: string,
    options: {
        intervalMs?: number;
        checkTimeoutMs?: number;
        attemptsPerCheck?: number;
        retryDelayMs?: number;
        maxWaitMs?: number;
        maxEmptyChecks?: number;
    } = {}
): FutureData<WaitForResponse[Type] | null> {
    const {
        intervalMs = 1000,
        checkTimeoutMs = 60_000,
        attemptsPerCheck = 5,
        retryDelayMs = 2000,
        maxWaitMs = DEFAULT_MAX_JOB_WAIT_MS,
        maxEmptyChecks = DEFAULT_MAX_EMPTY_CHECKS,
    } = options;

    const read = async <Data>(url: string): Promise<Data> => {
        for (let attempt = 1; ; attempt++) {
            try {
                return await apiToFuture(
                    api.request<Data>({ method: "get", url, timeout: checkTimeoutMs })
                ).toPromise();
            } catch (error) {
                if (attempt >= attemptsPerCheck) throw error;
                consoleLogger.error(`Status check of job ${id} failed (attempt ${attempt}), retrying: ${error}`);
                await sleep(Math.min(retryDelayMs * 2 ** (attempt - 1), 30_000));
            }
        }
    };

    // Deferred so the checks start when the future runs, as with apiToFuture.
    return Future.success<void, string>(undefined).flatMap(() =>
        Future.fromPromise(
            (async () => {
                const startedAt = Date.now();
                let emptyChecks = 0;

                for (;;) {
                    const notifications = await read<{ completed?: boolean }[]>(`/system/tasks/${jobType}/${id}`);
                    if (_.some(notifications, "completed")) break;

                    emptyChecks = _.isEmpty(notifications) ? emptyChecks + 1 : 0;
                    if (emptyChecks >= maxEmptyChecks)
                        throw new Error(`DHIS2 has no record of ${jobType} job ${id} (${emptyChecks} checks): lost`);
                    if (Date.now() - startedAt > maxWaitMs)
                        throw new Error(
                            `${jobType} job ${id} did not finish within ${Math.round(maxWaitMs / 60_000)} min`
                        );

                    await sleep(intervalMs);
                }
                return read<WaitForResponse[Type] | null>(`/system/taskSummaries/${jobType}/${id}`);
            })()
        )
    );
}
