import fs from "node:fs";
import { array, command, flag, multioption, option, optional, run, string, number } from "cmd-ts";
import dotenv from "dotenv";
import { describeAuth, getEnvVars, getInstance, warmUpSession } from "./common";
import { getD2APiFromInstance } from "../utils/d2-api";
import { getUploadsFormDataBuilder } from "../utils/getUploadsFormDataBuilder";
import { DataStoreClient } from "../data/data-store/DataStoreClient";
import { DataStoreKeys } from "../data/data-store/DataStoreKeys";
import { GlassDataSubmissionProgramRepository } from "../data/repositories/GlassDataSubmissionProgramRepository";
import { GlassUploadsProgramRepository } from "../data/repositories/GlassUploadsProgramRepository";
import { GlassModule } from "../domain/entities/GlassModule";
import { GlassAsyncUpload } from "../domain/entities/GlassAsyncUploads";
import { GlassAsyncDeletion } from "../domain/entities/GlassAsyncDeletions";
import { GUARD_REFUSED_EXIT_CODE, OperatorGuardError, RUN_FAILED_EXIT_CODE } from "./utils/operatorGuard";
import { DiagnosticReaders, runDiagnostics } from "./utils/consistencyDiagnosticsRun";

dotenv.config();

/*
================================================================
Consistency diagnostics. READ ONLY: no write path, no --execute that changes anything, no repair.

Default is a DRY RUN: it prints what it would read and makes no DHIS2 request. --execute performs GET reads only.
Needs --target, --expected-host, --module and --country (or --all-countries). PROD also needs --prod-approved-scope.
The report is one JSON file (--out, must not exist): ids, counts, module and period only, no patient-level data.

Checks: see CHECK_IDS in utils/consistencyDiagnostics.ts (ten).
Live readers: uploads, submissions (status and events), upload and deletion queues. Checks that need record counts,
questionnaire state, Tracker keys or AMC records take them from --evidence <json> and say NOT_EVALUATED without it.

Exit codes: 0 clean; 10 warnings only; 20 critical findings; 3 a selected check was not evaluated; 2 refused request;
1 crash. Run:
  yarn consistency-diagnostics --target preprod --expected-host portal-uat.who.int/dhis2-indiv --module AMC --country <uid> --execute --out <new file>
================================================================
*/

function main() {
    const cmd = command({
        name: "consistency_diagnostics",
        description: "Read-only consistency diagnostics. Dry run unless --execute. Never writes to DHIS2.",
        args: {
            target: option({ type: optional(string), long: "target", description: "Required: dev, preprod or prod" }),
            expectedHost: option({
                type: optional(string),
                long: "expected-host",
                description: "Required: e.g. portal-uat.who.int/dhis2-indiv",
            }),
            module: multioption({
                type: array(string),
                long: "module",
                description: "Module name, e.g. AMC; repeat for several",
            }),
            country: multioption({
                type: array(string),
                long: "country",
                description: "Country org unit id; repeat for several",
            }),
            allCountries: flag({ long: "all-countries", description: "Every country that has uploads (explicit)" }),
            period: option({ type: optional(string), long: "period", description: "Optional: 2025 or 2025Q2" }),
            check: multioption({
                type: array(string),
                long: "check",
                description: "Run only this check (repeat); default all",
            }),
            evidence: option({
                type: optional(string),
                long: "evidence",
                description: "JSON file with the optional evidence sections",
            }),
            out: option({ type: optional(string), long: "out", description: "A new file for the JSON report" }),
            maxFindings: option({
                type: optional(number),
                long: "max-findings",
                description: "Findings kept per check (default 200)",
            }),
            prodApprovedScope: option({
                type: optional(string),
                long: "prod-approved-scope",
                description: "PROD only: the approval for this scope",
            }),
            execute: flag({ long: "execute", description: "Perform the read-only requests (default: dry run)" }),
        },
        handler: async args => {
            const envVars = getEnvVars();
            console.log(`Target instance: ${envVars.url} (auth: ${describeAuth(envVars)})`);
            const instance = getInstance(envVars);
            const api = getD2APiFromInstance(instance);
            const dataStoreClient = new DataStoreClient(instance);
            if (args.execute) await warmUpSession(api);

            const submissions = new GlassDataSubmissionProgramRepository(api, dataStoreClient);
            const uploads = new GlassUploadsProgramRepository(api, getUploadsFormDataBuilder("node"));
            const readers: DiagnosticReaders = {
                readModules: async () =>
                    (await dataStoreClient.listCollection<GlassModule>(DataStoreKeys.MODULES).toPromise()).map(
                        item => ({ id: item.id, name: item.name })
                    ),
                readUploads: async () =>
                    (await uploads.getAllUploads().toPromise()).map(item => ({
                        id: item.id,
                        module: item.module,
                        orgUnit: item.orgUnit,
                        period: item.period,
                        status: item.status,
                        dataSubmission: item.dataSubmission,
                        fileType: item.fileType,
                        correspondingRisUploadId: item.correspondingRisUploadId || undefined,
                        deleted: item.deleted,
                        hasDeletionRequest: item.deletionRequest !== undefined,
                        errorAsyncUploading: item.errorAsyncUploading,
                        errorAsyncDeleting: item.errorAsyncDeleting,
                        records: item.records,
                        eventListFileId: item.eventListFileId,
                        calculatedEventListFileId: item.calculatedEventListFileId,
                        eventListDataDeleted: item.eventListDataDeleted,
                        calculatedEventListDataDeleted: item.calculatedEventListDataDeleted,
                    })),
                readSubmissions: async (moduleId, orgUnit) => {
                    const read = await submissions.getDataSubmissionsByModuleAndOU(moduleId, orgUnit).toPromise();
                    return read.submissions.map(item => ({
                        id: item.id,
                        module: item.module,
                        orgUnit: item.orgUnit,
                        period: item.period,
                        status: item.status,
                        statusHistory: item.statusHistory.map(entry => ({ from: entry.from, to: entry.to })),
                    }));
                },
                readQueue: async () => {
                    const up = await dataStoreClient
                        .listCollection<GlassAsyncUpload>(DataStoreKeys.ASYNC_UPLOADS)
                        .toPromise();
                    const del = await dataStoreClient
                        .listCollection<GlassAsyncDeletion>(DataStoreKeys.ASYNC_DELETIONS)
                        .toPromise();
                    return [
                        ...up.map(item => ({
                            kind: "upload" as const,
                            uploadId: item.uploadId,
                            status: item.status,
                            type: item.type,
                            startedAt: item.uploadingStartedAt,
                        })),
                        ...del.map(item => ({
                            kind: "deletion" as const,
                            uploadId: item.uploadId,
                            status: item.status,
                            startedAt: item.deletingStartedAt,
                            lastSeenAt: item.lastSeenAt,
                        })),
                    ];
                },
            };

            const result = await runDiagnostics({
                request: { target: args.target, expectedHost: args.expectedHost, execute: args.execute },
                actualUrl: envVars.url,
                modules: args.module,
                countries: args.country,
                allCountries: args.allCountries,
                period: args.period,
                checks: args.check,
                prodApprovedScope: args.prodApprovedScope,
                evidenceText: args.evidence ? fs.readFileSync(args.evidence, "utf8") : undefined,
                outFile: args.out,
                maxFindings: args.maxFindings,
                now: new Date(),
                readers,
                log: line => console.log(line),
            });
            process.exit(result.exitCode);
        },
    });

    run(cmd, process.argv.slice(2)).catch(err => {
        // Message only: a d2-api error object carries the request headers, including the access token.
        const refused = err instanceof OperatorGuardError;
        console.error(
            refused ? `Refused: ${err.message}` : `Fatal error: ${err instanceof Error ? err.message : "unknown error"}`
        );
        process.exit(refused ? GUARD_REFUSED_EXIT_CODE : RUN_FAILED_EXIT_CODE);
    });
}

main();
