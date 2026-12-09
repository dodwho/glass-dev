import fs from "node:fs";
import { command, flag, number, option, optional, run, string } from "cmd-ts";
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
import { DEFAULT_MAX_KEYS, runPrepareBulk } from "./utils/submissionsPrepareBulk";
import { readLegacyRecords } from "./utils/submissionsReadinessReaders";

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
- A key that exists is left alone. A key only in the DataStore copy stops with LEGACY_MIGRATE_REQUIRED: nothing
  is created, because a new id would orphan its uploads; the key is handled by hand (no tool). A deleted derived id
  (E1114) stops: there is no replacement id and no option to make one.
- The period must be one the module's History page shows on --as-of (default: today). EAR has no History: refused.
- BULK: --from <readiness.json> prepares ONLY the keys that file lists as candidates (dry run by default; --execute needs
  --expected-count from the dry run, --legacy-frozen, a readiness result with legacy-only = 0, and on PROD one typed
  phrase). It stops at the first key that is not CREATED. See utils/submissionsPrepareBulk.ts.
- LEGACY FREEZE GATE: EVERY --execute (one key or bulk) needs --legacy-frozen, the operator's statement that the cutover
  runbook gate holds: (1) the legacy-key lock/freeze is enabled; (2) no legacy GLASS build or session is used to create
  submissions; (3) superusers and operators were told not to open or use legacy submission creation during the freeze;
  (4) a readiness run inside the freeze shows legacy-only = 0; (5) the readiness reader is run again right after this
  preparation. The command prints the gate before it writes. It CANNOT prove that no old browser or session can still
  write: its DataStore fingerprint and per-key re-read only catch a legacy write that already happened.
- Exit code 0 = done, nothing to do or clean dry run, 2 = refused or stopped before a write, 1 = failed.

Run (dry run):  yarn submissions-prepare-key --target preprod --expected-host portal-uat.who.int/dhis2-indiv --module AMC --org-unit <org unit id> --period 2025
Run (create):   the same, plus --execute --legacy-frozen (only inside the freeze, gate above)

(set DOTENV_CONFIG_PATH=.env.local the same way you run the other scripts)
================================================================
*/

function main() {
    const cmd = command({
        name: "submissions_prepare_key",
        description: "Prepare one Tracker data submission (module, org unit, period). Dry run unless --execute.",
        args: {
            ...operatorGuardArgs,
            module: option({ type: optional(string), long: "module", description: "Module id or name, e.g. AMC" }),
            orgUnit: option({
                type: optional(string),
                long: "org-unit",
                description: "Org unit id (not the code or name)",
            }),
            period: option({
                type: optional(string),
                long: "period",
                description: "Year, e.g. 2025, or quarter, e.g. 2025Q1",
            }),
            from: option({
                type: optional(string),
                long: "from",
                description: "BULK: the readiness.json of the readiness reader; only the keys it lists as candidates",
            }),
            scope: option({
                type: string,
                long: "scope",
                defaultValue: () => "current",
                description: "BULK: current (default) or history candidates",
            }),
            max: option({
                type: number,
                long: "max",
                defaultValue: () => DEFAULT_MAX_KEYS,
                description: "BULK: most keys one run may prepare",
            }),
            expectedCount: option({
                type: optional(number),
                long: "expected-count",
                description: "BULK with --execute: the number of keys the dry run showed",
            }),
            legacyFrozen: flag({
                long: "legacy-frozen",
                description:
                    "Required with --execute (one key or bulk): the legacy freeze gate of the cutover runbook holds",
            }),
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

            if (args.from) {
                if (args.module || args.orgUnit || args.period)
                    throw new OperatorGuardError(
                        "--from prepares the keys of a readiness result: do not also give --module, --org-unit or --period."
                    );
                if (args.scope !== "current" && args.scope !== "history")
                    throw new OperatorGuardError(`--scope must be current or history, not "${args.scope}".`);
                const bulk = await runPrepareBulk({
                    request: { target: args.target, expectedHost: args.expectedHost, execute: args.execute },
                    actualUrl: envVars.url,
                    readinessText: fs.readFileSync(args.from, "utf8"),
                    scope: args.scope,
                    max: args.max,
                    expectedCount: args.expectedCount,
                    legacyFrozen: args.legacyFrozen,
                    now: new Date(),
                    repository: new GlassDataSubmissionProgramRepository(api, dataStoreClient),
                    legacy: new GlassDataSubmissionsDefaultRepository(dataStoreClient),
                    readModules: () => dataStoreClient.listCollection<GlassModule>(DataStoreKeys.MODULES).toPromise(),
                    readLegacyRecords: () => readLegacyRecords(api),
                    beforeReads: () => warmUpSession(api),
                    confirm: terminalConfirmation,
                    secrets,
                    auditDir: args.auditDir,
                });
                process.exit(bulk.exitCode);
            }
            if (!args.module || !args.orgUnit || !args.period)
                throw new OperatorGuardError(
                    "Give --module, --org-unit and --period for one key, or --from for a readiness result."
                );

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
                legacyFrozen: args.legacyFrozen,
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
