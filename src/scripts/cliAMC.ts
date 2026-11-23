import { boolean, command, flag, number, option, optional, run, string } from "cmd-ts";

import { setupLogger, logger } from "../utils/logger";
import { getApiUrlOptions, getInstance, warmUpSession } from "./common";
import { getD2APiFromInstance } from "../utils/d2-api";
import { DataStoreClient } from "../data/data-store/DataStoreClient";
import { AMCProductDataDefaultRepository } from "../data/repositories/data-entry/AMCProductDataDefaultRepository";
import { GlassATCDefaultRepository } from "../data/repositories/GlassATCDefaultRepository";
import { AMCSubstanceDataDefaultRepository } from "../data/repositories/data-entry/AMCSubstanceDataDefaultRepository";
import { GlassModuleDefaultRepository } from "../data/repositories/GlassModuleDefaultRepository";
import { runAmcRecalculation } from "./commands/amcRecalculate";
import consoleLogger from "../utils/consoleLogger";

/**
 * Scheduled entry point: bundled by `yarn build-amc-recalculate` and run periodically by cron.
 * It only does work when the DataStore key glass/amc-recalculation has recalculate=true, and clears
 * that flag when it finishes, unless the request was cancelled or replaced meanwhile (then it stops
 * at the next pair and leaves the stored request alone). For ad-hoc local runs use cliAMCEnv.ts,
 * which takes its connection details from the environment and supports --force.
 *
 * Deployment contract: one cliAMC process at a time. Nothing in the code prevents two overlapping runs
 * (the DataStore has no compare-and-set to build a lock on); the host must, e.g. `flock -n` in the cron line.
 */
async function main() {
    const cmd = command({
        name: "cliAMC",
        description:
            "Recalculate AMC consumption (product level and substance level) for the org units and periods armed in the DataStore.",
        args: {
            ...getApiUrlOptions(),
            debug: flag({ type: boolean, long: "debug", description: "Print debug logs to the console" }),
            calculate: flag({
                type: boolean,
                long: "calculate",
                description: "Create calculated events that do not exist yet, not just update existing ones",
            }),
            delay: option({
                type: number,
                long: "delay",
                defaultValue: () => 0,
                description: "Milliseconds to pause between org unit/period pairs (default 0)",
            }),
            stateDir: option({
                type: optional(string),
                long: "state-dir",
                description:
                    "Writable folder for a checkpoint per request, so a killed or failed run resumes instead of starting over. Run one cliAMC at a time per folder (e.g. under flock -n).",
            }),
        },
        handler: async args => {
            const instance = getInstance(args);
            const api = getD2APiFromInstance(instance);
            await setupLogger(instance, { isDebug: args.debug });
            await warmUpSession(api);

            const dataStoreClient = new DataStoreClient(instance);
            const atcRepository = new GlassATCDefaultRepository(dataStoreClient);
            const repositories = {
                amcProductDataRepository: new AMCProductDataDefaultRepository(api),
                amcSubstanceDataRepository: new AMCSubstanceDataDefaultRepository(api),
                atcRepository,
                glassModuleRepository: new GlassModuleDefaultRepository(dataStoreClient),
            };

            try {
                logger.info(`[${new Date().toISOString()}] Starting AMC recalculations...`);

                const summary = await runAmcRecalculation(repositories, {
                    allowCreationIfNotExist: args.calculate,
                    force: false,
                    delayMs: args.delay,
                    dryRun: false,
                    checkpointDir: args.stateDir,
                });

                summary.failures.forEach(({ orgUnitId, period, error }) =>
                    logger.error(`[${new Date().toISOString()}] FAILED orgUnit=${orgUnitId} period=${period}: ${error}`)
                );

                // The flag stays on (see runAmcRecalculation), so the cron job runs again; the exit code tells it failed.
                if (summary.failures.length > 0) process.exitCode = 1;
                else logger.info(`[${new Date().toISOString()}] Waiting for next AMC recalculations...`);
            } catch (err) {
                // The flag is left as it is, so the next scheduled run tries again.
                await logger.error(
                    `[${new Date().toISOString()}] ERROR - AMC recalculations were not properly executed: ${err}. They will run again on the next iteration.`
                );
                consoleLogger.error(
                    `[${new Date().toISOString()}] AMC recalculations stopped with error: ${err}. Please restart.`
                );
                process.exit(1);
            }
        },
    });

    run(cmd, process.argv.slice(2));
}

main();
