import { command, number, option, optional, run, string } from "cmd-ts";
import dotenv from "dotenv";
import { describeAuth, getEnvVars, getInstance, warmUpSession } from "./common";
import { getD2APiFromInstance } from "../utils/d2-api";
import { getUploadsFormDataBuilder } from "../utils/getUploadsFormDataBuilder";
import { DataStoreClient } from "../data/data-store/DataStoreClient";
import { GlassModuleDefaultRepository } from "../data/repositories/GlassModuleDefaultRepository";
import { GlassUploadsProgramRepository } from "../data/repositories/GlassUploadsProgramRepository";
import { createAmcD2Reader } from "./utils/amcDeletePeriodOuD2";
import { checkFlagsSet, planUploadReconcile, reconcilePolicy } from "./utils/amcReconcileUpload";
import {
    exitCodeFor,
    operatorGuardArgs,
    OperatorGuardError,
    runGuardedOperation,
    terminalConfirmation,
} from "./utils/operatorGuard";

dotenv.config();

/*
================================================================
AMC: reconcile an upload that is stuck at UPLOADED with a saved id list (bulkUploadAMUFiles.ts reports it as
NEEDS_REVIEW), so that it can be deleted.

Why it exists: the delete scripts (delete_file_by_uploadId.ts and the two others) refuse an upload whose id list is not
marked as deleted, because deleting the upload would lose the only list of the records the import may have saved. The
app marks the list when it deletes the records. This tool is the route for an upload the app cannot delete.

What it does: DELETES NOTHING. It reads DHIS2 and, only if no AMC record (tracked entity or event, in any of the AMC
programs) of the upload's country and year is left, sets the upload's "data deleted" flag(s). If any record is left it
refuses and tells you to delete the data first. Records of another upload of the same country and year also stop it.

Recovery, in order:
 0. Wait until the import job has ended: the tool refuses an upload less than 3 hours old and while any tracker
    import job is unfinished, because a job shows no record until it commits.
 1. Run this tool (dry run). It names the upload's country and year and either plans the flag(s) or says what is left.
 2. If records are left: delete them (the app's delete of the upload, or amc_delete_data_for_period_ou.ts: dry run,
    then --execute), then run this tool again.
 3. Run it with --execute --expected-count <flags in the dry run>. It re-reads the upload to confirm the flags.
 4. Run delete_file_by_uploadId.ts (it now accepts the upload), then the bulk upload again.

SAFETY (operator guard, utils/operatorGuard.ts): --target and --expected-host are required and must match
REACT_APP_DHIS2_BASE_URL; a dry run is the default; on PROD --execute asks you to type a phrase at a terminal.
Exit code 0 = done (or clean dry run), 2 = refused, 1 = failed.

Run (dry run): npx ts-node -r dotenv/config src/scripts/amc_reconcile_upload.ts --target preprod --expected-host portal-uat.who.int/dhis2-indiv --uploadId <upload id>
================================================================
*/

function main() {
    const cmd = command({
        name: "amc_reconcile_upload",
        description:
            "Mark the lists of a stuck AMC upload (UPLOADED, id list saved) as deleted, only if no AMC record of its country and year is left in DHIS2. Deletes nothing. Dry run unless --execute is passed.",
        args: {
            ...operatorGuardArgs,
            uploadId: option({ type: string, long: "uploadId", description: "The id of the upload" }),
            expectedCount: option({
                type: optional(number),
                long: "expected-count",
                description: "With --execute: the number of flags the dry run planned",
            }),
        },
        handler: async args => {
            const envVars = getEnvVars();
            console.log(`Target instance: ${envVars.url} (auth: ${describeAuth(envVars)})`);
            const { username, password } = envVars.auth ?? {};
            const secrets = [
                envVars.token,
                password,
                username && password ? `${username}:${password}` : undefined,
            ].filter((secret): secret is string => typeof secret === "string");

            const instance = getInstance(envVars);
            const api = getD2APiFromInstance(instance);
            const uploadsRepository = new GlassUploadsProgramRepository(api, getUploadsFormDataBuilder("node"));
            const modulesRepository = new GlassModuleDefaultRepository(new DataStoreClient(instance));
            const reader = createAmcD2Reader(api);

            const { audit } = await runGuardedOperation({
                request: { target: args.target, expectedHost: args.expectedHost, execute: args.execute },
                actualUrl: envVars.url,
                // Called by the guard only after --target, --expected-host and the configured URL agree.
                buildPlan: async () => {
                    await warmUpSession(api);
                    const upload = await uploadsRepository.getById(args.uploadId).toPromise();
                    const modules = await modulesRepository.getAll().toPromise();
                    const moduleName = modules.find(module => module.id === upload.module)?.name;
                    return planUploadReconcile({
                        upload,
                        moduleName,
                        reader,
                        readImportJobs: () => api.get<unknown>("/system/tasks/TRACKER_IMPORT_JOB").getData(),
                        warn: line => console.warn(`  ${line}`),
                    });
                },
                policy: reconcilePolicy({ expectedCount: args.expectedCount }),
                apply: async change =>
                    change.flag === "eventListDataDeleted"
                        ? uploadsRepository.setEventListDataDeleted(change.uploadId).toPromise()
                        : uploadsRepository.setCalculatedEventListDataDeleted(change.uploadId).toPromise(),
                verify: plan => checkFlagsSet(id => uploadsRepository.getById(id).toPromise(), plan),
                confirm: terminalConfirmation,
                secrets,
                auditDir: args.auditDir,
            });
            process.exit(exitCodeFor(audit));
        },
    });

    run(cmd, process.argv.slice(2)).catch(err => {
        // Message only: a d2-api error object carries the request headers, including the access token.
        console.error(err instanceof OperatorGuardError ? `Refused: ${err.message}` : `Fatal error: ${err}`);
        process.exit(exitCodeFor(err));
    });
}

main();
