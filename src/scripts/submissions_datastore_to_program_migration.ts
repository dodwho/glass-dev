/**
 * SUB-4: move the data submissions (DataStore glass/data-submissions) into the submissions tracker program: one tracked
 * entity and enrolment per submission, one event per status change (mapping and stages: dataSubmissionsProgram.ts).
 * The tracked entity keeps the submission's own id, so the uploads that point at it still find it.
 * The DataStore key is only read, never changed.
 *
 * Every run first checks the source and stops, writing nothing, if a submission cannot be moved as it is (two entries
 * for one key, an empty history, an unknown status or module...). Submissions whose key is already in the program are
 * skipped, so a second run writes 0 and an interrupted run can be started again.
 *
 *   Offline (no server):   --source <data-submissions.json> --modules-file <glass-modules.json> --out <folder>
 *                          checks, counts and a read-back check of the mapping for every submission.
 *   Against an instance:   --target dev|preprod|prod --out <folder>
 *                          also sends the missing submissions with importMode=VALIDATE (nothing is stored).
 *   A checked file:        --target ... --source <file> [--modules-file <file>]: sends the file instead of the key.
 *   Write:                 --target ... --out <folder> --commit
 *                          sends them for real, then reads the whole program back and compares every submission's
 *                          history, change by change, with the source. PROD asks for "prod" to be typed first.
 *
 * Credentials (from the env file given in DOTENV_CONFIG_PATH; never printed): DEV DHIS2_AUTH (user:password),
 * PREPROD DHIS2_TOKEN_PREPROD, PROD DHIS2_TOKEN_PROD. The URLs are fixed here, so a token cannot reach another server.
 *   DOTENV_CONFIG_PATH=../glass-dev/.env.local yarn migrate-submissions-to-program --target dev --out <folder>
 */
import crypto from "crypto";
import fs from "fs";
import path from "path";
import readline from "readline";
import _ from "lodash";
import { command, flag, oneOf, option, optional, run, string } from "cmd-ts";
import { TrackerPostRequest } from "@eyeseetea/d2-api/api/tracker";
import { D2TrackedEntityInstanceToPost } from "@eyeseetea/d2-api/api/trackerTrackedEntities";
import { warmUpSession } from "./common";
import { Instance } from "../data/entities/Instance";
import { DataStoreClient } from "../data/data-store/DataStoreClient";
import { DataStoreKeys } from "../data/data-store/DataStoreKeys";
import { waitForJob } from "../data/repositories/utils/waitForJob";
import {
    dataSubmissionKey,
    dataSubmissionsProgramIds,
    findDataSubmissionProblems,
    findHistoryDifference,
    historyFromEvents,
    problemInEvents,
    stageOfStatusChange,
    StoredStageEvent,
    toTrackedEntity,
} from "../data/repositories/utils/dataSubmissionsProgram";
import { GlassDataSubmission, StatusHistoryType } from "../domain/entities/GlassDataSubmission";
import { D2Api } from "../types/d2-api";
import { getD2APiFromInstance } from "../utils/d2-api";
import { GlassGeneralInfo } from "../domain/entities/GlassGeneralInfo";
import { TRACKED_ENTITIES_PAGING_ORDER } from "../data/repositories/utils/pagingOrder";

const TARGETS = {
    dev: { url: "https://extranet.who.int/dhis2-dev" },
    preprod: { url: "https://portal-uat.who.int/dhis2-indiv" },
    prod: { url: "https://extranet.who.int/dhis2-indiv" },
} as const;
type Target = keyof typeof TARGETS;

/** Submissions per tracker request (about three events each); a failed request is retried one submission at a time. */
const CHUNK_SIZE = 25;
const READ_PAGE_SIZE = 200;

function getTargetInstance(target: Target): Instance {
    const url = TARGETS[target].url;
    if (target === "dev") {
        const auth = process.env.DHIS2_AUTH ?? "";
        const separator = auth.indexOf(":");
        if (separator < 1) throw new Error("DHIS2_AUTH (user:password) is not set for DEV");
        return new Instance({ url, username: auth.slice(0, separator), password: auth.slice(separator + 1) });
    }
    const token = process.env[target === "prod" ? "DHIS2_TOKEN_PROD" : "DHIS2_TOKEN_PREPROD"];
    if (!token) throw new Error(`No token for ${target} in the env file`);
    return new Instance({ url, token });
}

async function confirmProdWrite(): Promise<void> {
    const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise<string>(resolve =>
        prompt.question('Writing to PROD. Type "prod" to go on: ', resolve)
    );
    prompt.close();
    if (answer.trim() !== "prod") throw new Error("Not confirmed: nothing written");
}

type StoredSubmission = { trackedEntity: string; history: StatusHistoryType[] };

/**
 * Every submission already in the program, by key, with its history read back from the events, and the keys stored
 * under more than one tracked entity (two simultaneous creates can do that; only one of them is kept in the map).
 */
async function readProgram(api: D2Api): Promise<{ stored: Map<string, StoredSubmission>; seenTwice: string[] }> {
    const ids = dataSubmissionsProgramIds;
    const stored = new Map<string, StoredSubmission>();
    const seenTwice: string[] = [];
    for (let page = 1; ; page++) {
        const response = await api.tracker.trackedEntities
            .get({
                program: ids.program,
                ouMode: "ALL",
                fields: {
                    trackedEntity: true,
                    attributes: { attribute: true, value: true },
                    enrollments: {
                        program: true,
                        events: {
                            programStage: true,
                            occurredAt: true,
                            status: true,
                            dataValues: { dataElement: true, value: true },
                        },
                    },
                },
                page,
                pageSize: READ_PAGE_SIZE,
                order: TRACKED_ENTITIES_PAGING_ORDER,
            })
            .getData();
        const instances = response.instances ?? [];
        instances.forEach(instance => {
            const key = instance.attributes?.find(attribute => attribute.attribute === ids.keyAttribute)?.value;
            const events = (instance.enrollments ?? [])
                .filter(enrollment => enrollment.program === ids.program)
                .flatMap(enrollment => (enrollment.events ?? []) as StoredStageEvent[]);
            if (!key || !instance.trackedEntity) return;
            const problem = problemInEvents(events);
            if (problem) throw new Error(`Submission ${instance.trackedEntity} (${key}) in the program: ${problem}`);
            if (stored.has(String(key))) seenTwice.push(String(key));
            else stored.set(String(key), { trackedEntity: instance.trackedEntity, history: historyFromEvents(events) });
        });
        if (instances.length < READ_PAGE_SIZE) break;
    }
    return { stored, seenTwice };
}

type PostResult = { errors: string[]; created: number };

async function post(
    api: D2Api,
    trackedEntities: D2TrackedEntityInstanceToPost[],
    commit: boolean
): Promise<PostResult> {
    const request: TrackerPostRequest = { trackedEntities };
    const response = await api.tracker
        .postAsync(
            {
                importStrategy: "CREATE",
                importMode: commit ? "COMMIT" : "VALIDATE",
                // A submission is written whole or not at all: a half-moved history would pass the key check next run.
                atomicMode: "ALL",
                skipRuleEngine: true,
            },
            request
        )
        .getData();
    const result = await waitForJob(api, "TRACKER_IMPORT_JOB", response.response.id).toPromise();
    const report = result as unknown as {
        status?: string;
        bundleReport?: { typeReportMap?: Record<string, { stats?: { created?: number } }> };
        validationReport?: { errorReports?: { uid: string; message: string }[] };
    } | null;
    const errors = (report?.validationReport?.errorReports ?? []).map(error => `${error.uid}: ${error.message}`);
    if (!report) errors.push("no import report returned");
    else if (report.status === "ERROR" && errors.length === 0) errors.push("import status ERROR without error reports");
    return { errors, created: report?.bundleReport?.typeReportMap?.EVENT?.stats?.created ?? 0 };
}

/** Sends the submissions in chunks; a refused chunk is sent again one submission at a time, so one bad entry is named. */
async function send(
    api: D2Api,
    submissions: GlassDataSubmission[],
    commit: boolean,
    note: (line: string) => void
): Promise<{ failed: { key: string; errors: string[] }[]; events: number }> {
    const failed: { key: string; errors: string[] }[] = [];
    let events = 0;
    const chunks = _.chunk(submissions, CHUNK_SIZE);
    const started = Date.now();
    for (const [index, chunk] of chunks.entries()) {
        const result = await post(api, chunk.map(toTrackedEntity), commit);
        if (result.errors.length === 0) events += result.created;
        else
            for (const submission of chunk) {
                const single = await post(api, [toTrackedEntity(submission)], commit);
                if (single.errors.length) failed.push({ key: dataSubmissionKey(submission), errors: single.errors });
                else events += single.created;
            }
        const done = index + 1;
        const minutesLeft = (((Date.now() - started) / done) * (chunks.length - done)) / 60_000;
        note(`done ${done} of ${chunks.length} requests, about ${minutesLeft.toFixed(1)} min left`);
    }
    return { failed, events };
}

/** Checksum of (key, final status) over the whole list, to compare the source with the program. */
function checksum(pairs: [string, string | undefined][]): string {
    const lines = _.sortBy(pairs.map(([key, status]) => `${key}|${status}`)).join("\n");
    return crypto.createHash("sha256").update(lines).digest("hex").slice(0, 16);
}

function summarise(submissions: GlassDataSubmission[], moduleNames: Map<string, string>): string[] {
    const changes = submissions.flatMap(submission => submission.statusHistory);
    const byStage = _.countBy(changes, stageOfStatusChange);
    const byModule = _.countBy(submissions, submission => moduleNames.get(submission.module) ?? submission.module);
    return [
        `submissions: ${submissions.length}; status changes: ${changes.length} (country stage ${
            byStage.COUNTRY ?? 0
        }, WHO stage ${byStage.WHO ?? 0})`,
        `per module: ${JSON.stringify(byModule)}`,
        `countries: ${_.uniqBy(submissions, "orgUnit").length}`,
    ];
}

function writeCsv(file: string, header: string[], rows: (string | number | undefined)[][]): void {
    const cell = (value: string | number | undefined) => `"${String(value ?? "").replace(/"/g, '""')}"`;
    fs.writeFileSync(file, [header, ...rows].map(row => row.map(cell).join(",")).join("\n") + "\n", "utf8");
}

async function main() {
    const cmd = command({
        name: "migrate-submissions-to-program",
        description: "Move glass/data-submissions into the submissions tracker program (dry run unless --commit).",
        args: {
            target: option({ type: optional(oneOf(["dev", "preprod", "prod"] as const)), long: "target" }),
            source: option({ type: optional(string), long: "source", description: "saved data-submissions JSON" }),
            modulesFile: option({ type: optional(string), long: "modules-file", description: "saved glass/modules" }),
            out: option({ type: string, long: "out", description: "folder for the report files" }),
            commit: flag({ long: "commit", description: "write (default: nothing is stored)" }),
        },
        handler: async args => {
            if (!args.target && !(args.source && args.modulesFile))
                throw new Error("Give --target, or --source with --modules-file for an offline run");
            if (args.commit && !args.target) throw new Error("--commit needs --target");
            fs.mkdirSync(args.out, { recursive: true });
            const log: string[] = [];
            const note = (line: string) => {
                console.log(line);
                log.push(line);
            };
            const stamp = new Date().toISOString().replace(/[:.]/g, "").slice(0, 15);
            const name = `${args.target ?? "offline"}_${args.commit ? "commit" : "dryrun"}_${stamp}`;
            const file = (suffix: string) => path.join(args.out, `${name}_${suffix}`);
            const finish = (code: number) => {
                fs.writeFileSync(file("log.txt"), log.join("\n") + "\n", "utf8");
                console.log(`Report files: ${file("*")}`);
                process.exit(code);
            };

            if (args.commit && args.target === "prod") await confirmProdWrite();
            const instance = args.target ? getTargetInstance(args.target) : undefined;
            const api = instance ? getD2APiFromInstance(instance) : undefined;
            note(
                args.target
                    ? `[target] ${args.target} ${TARGETS[args.target].url} (${args.commit ? "WRITE" : "dry run"})`
                    : `[offline] ${args.source}`
            );
            if (api) await warmUpSession(api);

            // A saved, checked copy can be sent to an instance instead of its own key (--source with --target).
            const dataStore = instance ? new DataStoreClient(instance) : undefined;
            if (args.commit && dataStore) {
                const general = await dataStore.getObject<GlassGeneralInfo>(DataStoreKeys.GENERAL).toPromise();
                if (general?.dataSubmissionsStore === "program")
                    throw new Error(
                        "Not run: the app already uses the program (glass/general dataSubmissionsStore), so the DataStore copy may be stale"
                    );
            }
            const submissions: GlassDataSubmission[] = args.source
                ? JSON.parse(fs.readFileSync(args.source, "utf8"))
                : await dataStore?.listCollection<GlassDataSubmission>(DataStoreKeys.DATA_SUBMISSIONS).toPromise();
            const modules: { id: string; name: string }[] = args.modulesFile
                ? JSON.parse(fs.readFileSync(args.modulesFile, "utf8"))
                : await dataStore?.listCollection<{ id: string; name: string }>(DataStoreKeys.MODULES).toPromise();
            if (!submissions || !modules) throw new Error("No source: give --target or --source");
            note(`source: ${args.source ?? `${args.target} ${DataStoreKeys.DATA_SUBMISSIONS}`}`);
            if (!args.source) fs.writeFileSync(file("source.json"), JSON.stringify(submissions), "utf8");
            const moduleNames = new Map(modules.map(module => [module.id, module.name]));

            summarise(submissions, moduleNames).forEach(note);
            const sourceChecksum = checksum(submissions.map(s => [dataSubmissionKey(s), s.status]));
            note(`source checksum (key, status): ${sourceChecksum}`);

            const problems = findDataSubmissionProblems(submissions, new Set(moduleNames.keys()));
            if (problems.length) {
                fs.writeFileSync(file("problems.txt"), problems.join("\n") + "\n", "utf8");
                note(`STOP: ${problems.length} problems in the source, nothing written. First 20:`);
                problems.slice(0, 20).forEach(problem => note(`  ${problem}`));
                return finish(1);
            }
            note("source checks: OK");

            // The mapping must read back to the same history for every submission before anything is sent.
            const mappingDifferences = submissions.flatMap(submission => {
                const events = toTrackedEntity(submission).enrollments.flatMap(enrollment => enrollment.events);
                const difference = findHistoryDifference(submission.statusHistory, historyFromEvents(events));
                return difference ? [`${dataSubmissionKey(submission)}: ${difference}`] : [];
            });
            note(`mapping read-back: ${submissions.length - mappingDifferences.length} of ${submissions.length} same`);
            if (mappingDifferences.length) {
                fs.writeFileSync(file("mapping_differences.txt"), mappingDifferences.join("\n") + "\n", "utf8");
                return finish(1);
            }
            writeCsv(
                file("plan.csv"),
                ["key", "submission", "module", "status", "changes", "country events", "WHO events"],
                submissions.map(s => {
                    const stages = _.countBy(s.statusHistory, stageOfStatusChange);
                    return [
                        dataSubmissionKey(s),
                        s.id,
                        moduleNames.get(s.module),
                        s.status,
                        s.statusHistory.length,
                        stages.COUNTRY ?? 0,
                        stages.WHO ?? 0,
                    ];
                })
            );
            if (!api) return finish(0);

            const { stored: before, seenTwice: twiceBefore } = await readProgram(api);
            if (twiceBefore.length)
                note(
                    `keys stored twice in the program before: ${twiceBefore.length} (${twiceBefore
                        .slice(0, 20)
                        .join(", ")})`
                );
            const sourceKeys = new Set(submissions.map(dataSubmissionKey));
            const programOnly = [...before.keys()].filter(key => !sourceKeys.has(key));
            const toSend = submissions.filter(submission => !before.has(dataSubmissionKey(submission)));
            note(
                `program before: ${before.size} submissions (${programOnly.length} not in the source); to send: ${toSend.length}`
            );

            const sent = await send(api, toSend, args.commit, note);
            note(
                `${args.commit ? "written" : "validated"}: ${toSend.length - sent.failed.length} of ${
                    toSend.length
                } submissions; ${args.commit ? `${sent.events} events created` : "nothing stored"}; refused: ${
                    sent.failed.length
                }`
            );
            if (sent.failed.length) {
                writeCsv(
                    file("refused.csv"),
                    ["key", "errors"],
                    sent.failed.map(f => [f.key, f.errors.join(" | ")])
                );
                sent.failed.slice(0, 20).forEach(f => note(`  ${f.key}: ${f.errors[0]}`));
            }
            if (!args.commit) return finish(sent.failed.length ? 1 : 0);

            // Check back: every source submission, change by change, against what the program now holds.
            const { stored: after, seenTwice: twiceAfter } = await readProgram(api);
            const twice = twiceAfter.map(key => [key, "", "stored under more than one tracked entity"]);
            const differences = [
                ...twice,
                ...submissions.flatMap(submission => {
                    const stored = after.get(dataSubmissionKey(submission));
                    const difference = !stored
                        ? "not in the program"
                        : stored.trackedEntity !== submission.id
                        ? `stored under id ${stored.trackedEntity}, expected ${submission.id}`
                        : findHistoryDifference(submission.statusHistory, stored.history);
                    return difference ? [[dataSubmissionKey(submission), submission.id, difference]] : [];
                }),
            ];
            const programChecksum = checksum(
                submissions.map(s => [dataSubmissionKey(s), _.last(after.get(dataSubmissionKey(s))?.history)?.to])
            );
            note(`check-back: ${submissions.length - differences.length} of ${submissions.length} histories the same`);
            note(`program checksum (key, latest status): ${programChecksum} (source ${sourceChecksum})`);
            if (differences.length) {
                writeCsv(file("differences.csv"), ["key", "submission", "difference"], differences);
                differences.slice(0, 20).forEach(row => note(`  ${row.join(" ")}`));
            }
            finish(differences.length || sent.failed.length || programChecksum !== sourceChecksum ? 1 : 0);
        },
    });

    await run(cmd, process.argv.slice(2));
}

main().catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
});
