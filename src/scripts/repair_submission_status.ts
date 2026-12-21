import { command, option, optional, run, string } from "cmd-ts";
import dotenv from "dotenv";
import { describeAuth, getEnvVars, getInstance, warmUpSession } from "./common";
import { getD2APiFromInstance } from "../utils/d2-api";
import { DataStoreClient, dataStoreNamespace } from "../data/data-store/DataStoreClient";
import { DataStoreKeys } from "../data/data-store/DataStoreKeys";
import { GlassModule } from "../domain/entities/GlassModule";
import { GlassDataSubmissionProgramRepository } from "../data/repositories/GlassDataSubmissionProgramRepository";
import { exitCodeFor, operatorGuardArgs, OperatorGuardError, terminalConfirmation } from "./utils/operatorGuard";
import { OrgUnitPath, runRepair, whoStageOfKey, WhoStageSharing } from "./utils/repairSubmissionStatus";

dotenv.config();

/*
================================================================
WHO repair of ONE blocked Tracker data submission (MF-10 design, package M-repair).

When a country deleted its own latest status change, or two tabs wrote at once, the apps refuse that submission until WHO
appends ONE event that follows on from the newest live one. This command is that append, and nothing else.

SAFETY
- One submission per run. GET only unless --execute (dry run by default): it prints the events, why the submission is blocked, and the
  newest live status event, whose uid you must give back with --expected-tail-event.
- WHO operators who approve the key's module only: the account must be in ONE user group that is both
  A. a WHO operator group: data write on the WHO decision stage of the key's module (one stage per module; read
     from the stage's sharing at every run), and
  B. an approval group of that module (glass/modules, userGroups.approveAccess, the rule the WHO apps use).
  A country account is refused even where a module's approval list names its capture group (AMC), and so is the admin
  of another module. The DHIS2 ALL authority does not count: a superuser outside those groups is refused. If the
  account's groups, glass/modules or the stage's sharing cannot be read, the run is refused. This is checked before
  the submission is read.
- Region (owner decision 8 Dec 2026): the key's org unit must lie at or under one of the account's CAPTURE org units,
  both paths read from the server. A regional admin repairs only in its region; view/search org units and ALL never
  widen it; no readable capture org unit or org-unit path refuses. The submission must also be registered in that org unit.
  This tool's checks are not the security boundary for a direct API call: DHIS2's own capture scope and stage sharing are.
- Exact identity: --id and --key must be what the submission holds; it must really be blocked; the newest live event must be the one named.
- --execute makes ONE write. If the answer is lost or the server fails, the command does NOT write again: it reads the
  submission back (3 reads at most) and ends COULD_NOT_VERIFY if that does not settle it. Then read the submission before anything else.
- On PROD you must also type a phrase at a terminal. The report file in --audit-dir says exactly what was found, done and verified.
- It is never run by the readiness reader.
- Exit code 0 = done or a clean dry run, 2 = refused or stopped before a write, 1 = failed or not confirmed.

Run (dry run):  yarn submissions-repair-status --target preprod --expected-host portal-uat.who.int/dhis2-indiv --id <entity id> --key "<module>|<org unit>|<period>" --expected-tail-event <event uid> --to COMPLETE --reason "<ticket>"
Run (repair):   the same, plus --execute

(set DOTENV_CONFIG_PATH=.env.local the same way you run the other scripts)
================================================================
*/

function main() {
    const cmd = command({
        name: "repair_submission_status",
        description: "WHO repair of one blocked Tracker submission: append one event. Dry run unless --execute.",
        args: {
            ...operatorGuardArgs,
            id: option({ type: string, long: "id", description: "The submission's tracked entity id" }),
            key: option({
                type: string,
                long: "key",
                description: 'The key it must hold: "<module id>|<org unit id>|<period>"',
            }),
            expectedTailEvent: option({
                type: string,
                long: "expected-tail-event",
                description: "The uid of the newest live status event, as the dry run printed it",
            }),
            to: option({ type: string, long: "to", description: "The status the repair event sets, e.g. COMPLETE" }),
            reason: option({
                type: optional(string),
                long: "reason",
                description: "A ticket or a few words (required)",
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
            const dataStoreClient = new DataStoreClient(instance);

            const result = await runRepair({
                request: { target: args.target, expectedHost: args.expectedHost, execute: args.execute },
                actualUrl: envVars.url,
                input: {
                    id: args.id,
                    key: args.key,
                    tail: args.expectedTailEvent,
                    to: args.to,
                    reason: args.reason ?? "",
                },
                repository: new GlassDataSubmissionProgramRepository(api, dataStoreClient),
                readUser: async () => {
                    const me = await api.currentUser
                        .get({
                            fields: {
                                id: true,
                                userGroups: { id: true },
                                organisationUnits: { id: true, path: true },
                                userCredentials: { username: true },
                            },
                        })
                        .getData();
                    return {
                        id: me.id,
                        username: me.userCredentials.username,
                        userGroups: me.userGroups,
                        organisationUnits: me.organisationUnits,
                    };
                },
                readOrgUnit: id => api.get<OrgUnitPath>(`/organisationUnits/${id}`, { fields: "id,path" }).getData(),
                // No `?? []` default: an absent or unreadable list must refuse, never mean "no module".
                readModules: async () => {
                    const modules = await api
                        .dataStore(dataStoreNamespace)
                        .get<GlassModule[]>(DataStoreKeys.MODULES)
                        .getData();
                    if (!Array.isArray(modules)) throw new Error("glass/modules is absent or not a list");
                    return modules;
                },
                // The WHO decision stage of the key's own module: its data-write groups are that module's WHO operators.
                readWhoStageSharing: async () => {
                    const stage = whoStageOfKey(args.key);
                    if (!stage) throw new Error(`the module in --key "${args.key}" has no WHO decision stage`);
                    return api
                        .get<WhoStageSharing>(`/programStages/${stage}`, {
                            fields: "publicAccess,userGroupAccesses[id,access]",
                        })
                        .getData();
                },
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
