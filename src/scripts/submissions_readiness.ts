import fs from "node:fs";
import { array, command, flag, multioption, option, optional, run, string } from "cmd-ts";
import dotenv from "dotenv";
import { describeAuth, getEnvVars, getInstance, warmUpSession } from "./common";
import { getD2APiFromInstance } from "../utils/d2-api";
import { getUploadsFormDataBuilder } from "../utils/getUploadsFormDataBuilder";
import { DataStoreClient } from "../data/data-store/DataStoreClient";
import { GlassDataSubmissionProgramRepository } from "../data/repositories/GlassDataSubmissionProgramRepository";
import { GlassUploadsProgramRepository } from "../data/repositories/GlassUploadsProgramRepository";
import { asOfFromDate } from "../domain/utils/historyPeriods";
import { GUARD_REFUSED_EXIT_CODE, OperatorGuardError, RUN_FAILED_EXIT_CODE } from "./utils/operatorGuard";
import { buildReadinessReaders } from "./utils/submissionsReadinessReaders";
import { runReadiness } from "./utils/submissionsReadinessRun";
import { ReadinessInputError } from "./utils/submissionsReadiness";

dotenv.config();

/*
================================================================
Is the Tracker submissions program ready to become the store of record? (owner decision D3, 7 Dec 2026)

READ ONLY. This command has no --execute and no write path: it reads the program, the DataStore list, the uploads, glass/modules and
the enrolments, and writes four files into a NEW folder on this computer. It never prepares, repairs or migrates anything.

READY (exit 0) only when ALL hold, on every --as-of date:
  - every read completed, and the program and the DataStore did not change while they were read;
  - 0 current-period keys missing;                 - 0 legacy-only keys (in the DataStore, not READY in the program);
  - 0 upload links broken by the migration;        - 0 duplicate, burned, key-mismatch, wrong-org-unit, unreadable or unknown-stage keys;
  - every older missing key is on the owner's list given with --accepted-missing (one key per line, # comments);
  - every link that was already broken before the migration is on the owner's list given with --accepted-broken-links
    (one upload id per line, # comments), which needs --links-before. Without --links-before every broken link is NO.
"Current" is the app's open period (previous year or quarter) on an --as-of date. A later period the History page can
show (the running year of a module that populates it) is reported apart and never blocks.
No owner exception is built in: without the two lists, any older missing key and any broken link is NO.

Exit codes: 0 ready; 10 gate not met (missing, legacy-only or broken links); 20 an unresolved class; 30 the data moved
while reading; 3 a read is incomplete; 4 a read was refused; 2 refused request. Anything else is a crash: NOT ready.

Upload links, before and after a migration:
  1. before:  --capture-legacy-links --out <folder A>        (where every upload points in the DataStore)
  2. after:   --links-before <folder A>\upload-links.json [--accepted-broken-links <file>] --out <folder B>
              (compared in upload-links-compare.json). A newly broken link is always NO. A baseline that is cut
              short, edited or not JSON stops the run (exit 3).

Run:  yarn submissions-readiness --target preprod --expected-host portal-uat.who.int/dhis2-indiv --as-of 2026-12-20 --as-of 2027-01-01 --out <new folder>
(set DOTENV_CONFIG_PATH=.env.local the same way you run the other scripts)
================================================================
*/

function main() {
    const cmd = command({
        name: "submissions_readiness",
        description: "Read-only readiness of the Tracker submissions program for the switch. Never writes to DHIS2.",
        args: {
            target: option({ type: optional(string), long: "target", description: "Required: dev, preprod or prod" }),
            expectedHost: option({
                type: optional(string),
                long: "expected-host",
                description: "Required: the instance you expect, e.g. portal-uat.who.int/dhis2-indiv",
            }),
            asOf: multioption({
                type: array(string),
                long: "as-of",
                description: "A date YYYY-MM-DD the History range is judged on; repeat it (default: today)",
            }),
            out: option({ type: string, long: "out", description: "A new, empty folder for the four result files" }),
            acceptedMissing: option({
                type: optional(string),
                long: "accepted-missing",
                description: "The owner-approved list of older keys that may stay missing (one per line)",
            }),
            linksBefore: option({
                type: optional(string),
                long: "links-before",
                description: "upload-links.json captured before the migration, to compare with",
            }),
            acceptedBrokenLinks: option({
                type: optional(string),
                long: "accepted-broken-links",
                description: "The owner-approved list of upload ids already broken before the migration (one per line)",
            }),
            captureLegacyLinks: flag({
                long: "capture-legacy-links",
                description: "Only record where the uploads point in the DataStore (the baseline before a migration)",
            }),
        },
        handler: async args => {
            const envVars = getEnvVars();
            console.log(`Target instance: ${envVars.url} (auth: ${describeAuth(envVars)})`);
            const instance = getInstance(envVars);
            const api = getD2APiFromInstance(instance);
            const dataStoreClient = new DataStoreClient(instance);
            await warmUpSession(api);

            const repository = new GlassDataSubmissionProgramRepository(api, dataStoreClient);
            const uploads = new GlassUploadsProgramRepository(api, getUploadsFormDataBuilder("node"));
            const asOfDates = args.asOf.length > 0 ? args.asOf : [isoDay(new Date())];

            const result = await runReadiness({
                request: { target: args.target, expectedHost: args.expectedHost },
                actualUrl: envVars.url,
                asOfDates,
                now: new Date(),
                readers: buildReadinessReaders(api, dataStoreClient, repository, uploads),
                acceptedMissingText: args.acceptedMissing ? fs.readFileSync(args.acceptedMissing, "utf8") : undefined,
                mode: args.captureLegacyLinks ? "capture-legacy-links" : "readiness",
                linksBeforeText: args.linksBefore ? fs.readFileSync(args.linksBefore, "utf8") : undefined,
                acceptedBrokenLinksText: args.acceptedBrokenLinks
                    ? fs.readFileSync(args.acceptedBrokenLinks, "utf8")
                    : undefined,
                outDir: args.out,
            });
            process.exit(result.exitCode);
        },
    });

    run(cmd, process.argv.slice(2)).catch(err => {
        // Message only: a d2-api error object carries the request headers, including the access token.
        const refused = err instanceof OperatorGuardError || err instanceof ReadinessInputError;
        console.error(refused ? `Refused: ${err.message}` : `Fatal error: ${err}`);
        process.exit(refused ? GUARD_REFUSED_EXIT_CODE : RUN_FAILED_EXIT_CODE);
    });
}

function isoDay(date: Date): string {
    const { year, month } = asOfFromDate(date);
    return `${year}-${String(month).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
}

main();
