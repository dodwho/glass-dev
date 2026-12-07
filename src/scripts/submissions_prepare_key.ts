import { command, option, optional, run, string } from "cmd-ts";
import dotenv from "dotenv";
import { describeAuth, getEnvVars, getInstance, warmUpSession } from "./common";
import { getD2APiFromInstance } from "../utils/d2-api";
import { DataStoreClient } from "../data/data-store/DataStoreClient";
import { DataStoreKeys } from "../data/data-store/DataStoreKeys";
import { GlassDataSubmissionsDefaultRepository } from "../data/repositories/GlassDataSubmissionDefaultRepository";
import { GlassDataSubmissionProgramRepository } from "../data/repositories/GlassDataSubmissionProgramRepository";
import { GlassModule } from "../domain/entities/GlassModule";
import { asOfFromDate, HistoryConfigError, parseAsOf } from "../domain/utils/historyPeriods";
import { exitCodeFor, operatorGuardArgs, OperatorGuardError, terminalConfirmation } from "./utils/operatorGuard";
import { runPrepareKey } from "./utils/submissionsPrepareKeyRun";

dotenv.config();

/*
================================================================
Prepare ONE data submission in the Tracker submissions program: module + org unit + period.

In Tracker mode a page load never creates a submission (decision 7 Dec 2026); a key nobody prepared shows "not prepared"
to the country. This command is the explicit way to create it, with the id derived from the key, so every later upload
and History row finds the same entity.

SAFETY
- GET only unless --execute. Dry run by default: it reads the key in the program, the legacy DataStore copy and the
  derived id (deleted entities included), prints one outcome and writes an audit record.
- --target and --expected-host are required and must match REACT_APP_DHIS2_BASE_URL (utils/operatorGuard.ts); on PROD
  you must also type a phrase at a terminal.
- A POST happens only for a key stored nowhere (NEW), once. An answer that is lost is settled by reading the exact id
  back (3 reads at most); it is never posted again, so an uncertain result ends as COULD_NOT_VERIFY: run the dry run later.
- A key that exists is left alone. A key only in the DataStore copy stops with LEGACY_MIGRATE_REQUIRED: use
  yarn migrate-submissions-to-program for it. A deleted derived id (E1114) stops: there is no replacement id and no
  option to make one.
- The period must be one the module's History page shows on --as-of (default: today). EAR has no History: refused.
- Exit code 0 = done, nothing to do or clean dry run, 2 = refused or stopped before a write, 1 = failed.

Run (dry run):  yarn submissions-prepare-key --target preprod --expected-host portal-uat.who.int/dhis2-indiv --module AMC --org-unit <org unit id> --period 2025
Run (create):   the same, plus --execute

(set DOTENV_CONFIG_PATH=.env.local the same way you run the other scripts)
================================================================
*/

function main() {
    const cmd = command({
        name: "submissions_prepare_key",
        description: "Prepare one Tracker data submission (module, org unit, period). Dry run unless --execute.",
        args: {
            ...operatorGuardArgs,
            module: option({ type: string, long: "module", description: "Module id or name, e.g. AMC" }),
            orgUnit: option({ type: string, long: "org-unit", description: "Org unit id (not the code or name)" }),
            period: option({ type: string, long: "period", description: "Year, e.g. 2025, or quarter, e.g. 2025Q1" }),
            asOf: option({
                type: optional(string),
                long: "as-of",
                description: "Date YYYY-MM-DD that decides which periods the History page shows (default: today)",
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

            let asOf;
            try {
                asOf = args.asOf ? parseAsOf(args.asOf) : asOfFromDate(new Date());
            } catch (error) {
                if (error instanceof HistoryConfigError) throw new OperatorGuardError(error.message);
                throw error;
            }

            const instance = getInstance(envVars);
            const api = getD2APiFromInstance(instance);
            const dataStoreClient = new DataStoreClient(instance);

            const result = await runPrepareKey({
                request: { target: args.target, expectedHost: args.expectedHost, execute: args.execute },
                actualUrl: envVars.url,
                input: { module: args.module, orgUnit: args.orgUnit, period: args.period },
                asOf,
                now: new Date(),
                // The Tracker repository itself, never the one chosen by `dataSubmissionsStore`.
                repository: new GlassDataSubmissionProgramRepository(api, dataStoreClient),
                legacy: new GlassDataSubmissionsDefaultRepository(dataStoreClient),
                readModules: () => dataStoreClient.listCollection<GlassModule>(DataStoreKeys.MODULES).toPromise(),
                beforeReads: () => warmUpSession(api),
                confirm: terminalConfirmation,
                secrets,
                auditDir: args.auditDir,
            });
            process.exit(result.exitCode);
        },
    });

    run(cmd, process.argv.slice(2)).catch(err => {
        // Message only: a d2-api error object carries the request headers, including the access token.
        console.error(err instanceof OperatorGuardError ? `Refused: ${err.message}` : `Fatal error: ${err}`);
        process.exit(exitCodeFor(err));
    });
}

main();
