import { command, number, option, optional, run } from "cmd-ts";
import dotenv from "dotenv";
import { describeAuth, getEnvVars, getInstance, StringsSeparatedByCommas, warmUpSession } from "./common";
import { getD2APiFromInstance } from "../utils/d2-api";
import {
    amcDeletePolicy,
    applyAmcBatch,
    checkAmcRequest,
    checkDeleted,
    DEFAULT_MAX_RECORDS,
    MAX_ORG_UNITS,
    MAX_PERIODS,
    planAmcDeletion,
} from "./utils/amcDeletePeriodOu";
import { createAmcD2Reader, createAmcD2Writer } from "./utils/amcDeletePeriodOuD2";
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
AMC: delete all Tracker data for a given org unit + period.

Use this to clean up partially-imported / orphaned AMC data so a
country+year can be re-uploaded cleanly.

For each (orgUnit, period) it clears every program in TARGET_PROGRAM_IDS
(utils/amcDeletePeriodOu.ts): the product register (a tracker program: deleting a TEI cascades to its enrollment,
raw-product-consumption events and calculated stage events), the raw and calculated substance consumption event
programs, and the APVD copies of those programs. Whether a program is deleted as tracked entities or as events is
read from the instance's own metadata (programType). Program ids that do not exist on the target instance are
reported and skipped.

SAFETY (operator guard, utils/operatorGuard.ts):
- --target and --expected-host are required and must match REACT_APP_DHIS2_BASE_URL; checked before any DHIS2 request.
- Dry run by default: prints the plan (counts, no patient data) and writes an audit record. Nothing is deleted.
- --execute deletes. It needs --expected-count (the record count of the dry run), stays under --max-records, and
  on PROD asks you to type a phrase naming the target, the operation and the count, at a terminal.
- At most 5 org units and 5 years per run. The deletes run one batch of 100 at a time and stop at the first failure
  (a delete job that ends in ERROR is a failure; before the guard the script logged it and went on).
- After the last batch the same org units and years are read again; any deleted record still readable fails the run.
- Exit code 0 = done (or clean dry run), 2 = refused, 1 = failed.

Run (dry run):   yarn amc-delete-data --target preprod --expected-host portal-uat.who.int/dhis2-indiv --orgUnits ARM --periods 2014
Run (delete):    the same, plus --execute --expected-count <records from the dry run>

Several countries / years at once (cross product of the two lists): --orgUnits ARM,ESP --periods 2014,2015

(set DOTENV_CONFIG_PATH=.env.local the same way you run the bulk upload script)
================================================================
*/

function main() {
    const cmd = command({
        name: "amc_delete_data_for_period_ou",
        description:
            "Delete all AMC tracker data (product register, raw/calculated substance consumption, and their APVD copies) for the given org units and periods. Dry run unless --execute is passed.",
        args: {
            ...operatorGuardArgs,
            orgUnits: option({
                type: StringsSeparatedByCommas,
                long: "orgUnits",
                description: `Comma-separated org unit CODES, e.g. ARM,ESP (601624 for Kosovo); at most ${MAX_ORG_UNITS}`,
            }),
            periods: option({
                type: StringsSeparatedByCommas,
                long: "periods",
                description: `Comma-separated periods (years), e.g. 2014,2015; at most ${MAX_PERIODS}`,
            }),
            expectedCount: option({
                type: optional(number),
                long: "expected-count",
                description: "With --execute: the number of records the dry run reported",
            }),
            maxRecords: option({
                type: number,
                long: "max-records",
                defaultValue: () => DEFAULT_MAX_RECORDS,
                description: "Refuse a run that would delete more records than this",
            }),
        },
        handler: async args => {
            const request = checkAmcRequest({ orgUnitCodes: args.orgUnits, periods: args.periods });

            const envVars = getEnvVars();
            console.log(`Target instance: ${envVars.url} (auth: ${describeAuth(envVars)})`);
            const { username, password } = envVars.auth ?? {};
            const secrets = [
                envVars.token,
                password,
                username && password ? `${username}:${password}` : undefined,
            ].filter((secret): secret is string => typeof secret === "string");
            const api = getD2APiFromInstance(getInstance(envVars));
            const reader = createAmcD2Reader(api);

            const { audit } = await runGuardedOperation({
                request: { target: args.target, expectedHost: args.expectedHost, execute: args.execute },
                actualUrl: envVars.url,
                // Called by the guard only after --target, --expected-host and the configured URL agree.
                buildPlan: async () => {
                    await warmUpSession(api);
                    return planAmcDeletion(reader, request, line => console.warn(`  ${line}`));
                },
                policy: amcDeletePolicy({ expectedCount: args.expectedCount, maxRecords: args.maxRecords }),
                apply: applyAmcBatch(createAmcD2Writer(api)),
                // After every batch succeeded: none of the deleted records may still be readable.
                verify: plan => checkDeleted(reader, request, plan),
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
