import fs from "node:fs";
import path from "node:path";
import { DataSubmissionStatusTypes } from "../../domain/entities/GlassDataSubmission";
import { GlassModule } from "../../domain/entities/GlassModule";
import { RepairAppended, RepairRead } from "../../data/repositories/GlassDataSubmissionProgramRepository";
import {
    DATA_SUBMISSION_STATUSES,
    parseDataSubmissionKey,
    stageOfStatusChange,
    whoStageOfModule,
} from "../../data/repositories/utils/dataSubmissionsProgram";
import {
    buildOperatorPlan,
    ConfirmationReader,
    exitCodeFor,
    OperatorAudit,
    OperatorRunRequest,
    runGuardedOperation,
} from "./operatorGuard";

/*
 * `yarn submissions-repair-status`: the WHO repair of ONE blocked submission (MF-10 design, package M-repair). A country
 * can delete its own status events, or two tabs can write at once; the app then refuses the submission (fail closed)
 * until WHO appends ONE event that follows on from the newest live one. This file decides whether that is allowed and
 * what the event is; the write itself is the repository's `appendRepairStatus`: one POST, a bounded read-back, never
 * posted again. Nothing here is called by the readiness reader.
 */

export type RepairInput = {
    /** The submission's tracked entity id. */
    id: string;
    /** The exact key (module|org unit|period) the operator expects it to hold. */
    key: string;
    /** The uid of the newest live status event the operator saw in the dry run. */
    tail: string;
    to: string;
    /** A ticket or a reason: it is in the plan, the audit record and the report. */
    reason: string;
};

/**
 * The account as read from `/me`: its user groups and its capture org units decide, never its authorities. The view
 * and search org units are never read: they cannot widen what the account may repair.
 */
export type RepairUser = {
    id: string;
    username: string;
    userGroups: { id: string }[];
    organisationUnits?: OrgUnitPath[];
};

/** An org unit as the server returns it: `path` is `/<root id>/.../<id>`. */
export type OrgUnitPath = { id: string; path: string };

/**
 * The sharing of the WHO decision stage of the key's module (`whoStageOfModule`), as DHIS2 returns it. Its user groups
 * with data write ARE that module's WHO operator groups: owner direction of 9 Dec 2026, one WHO decision stage per
 * module, writable (data) by that module's admin group only, public access none, no user. (Before it, one stage was
 * writable by all six admin groups: owner decision of 6 Nov 2026.)
 */
export type WhoStageSharing = {
    publicAccess?: unknown;
    userGroupAccesses?: unknown;
};

/** The WHO decision stage whose sharing decides who may repair this key: its module's own, or none (EAR, unknown, no key). */
export const whoStageOfKey = (key: string): string | undefined => whoStageOfModule(parseDataSubmissionKey(key)?.module);

export interface RepairRun {
    request: OperatorRunRequest;
    actualUrl: string;
    input: RepairInput;
    repository: {
        readForRepair(id: string): { toPromise(): Promise<RepairRead> };
        appendRepairStatus(repair: {
            id: string;
            key: string;
            enrollment: string;
            from: DataSubmissionStatusTypes;
            to: DataSubmissionStatusTypes;
            changedBy: { id: string; username: string };
        }): { toPromise(): Promise<RepairAppended> };
    };
    readUser: () => Promise<RepairUser>;
    /** glass/modules: each module's approval user groups. */
    readModules: () => Promise<GlassModule[]>;
    /** The WHO decision stage's sharing: which user groups are WHO operators. */
    readWhoStageSharing: () => Promise<WhoStageSharing>;
    /** The org unit the key names, read from the server: its path decides the region, never the operator's input. */
    readOrgUnit: (id: string) => Promise<OrgUnitPath>;
    beforeReads?: () => Promise<void>;
    confirm: ConfirmationReader;
    secrets: string[];
    auditDir: string;
    log?: (line: string) => void;
}

export type RepairPlan = {
    id: string;
    key: string;
    enrollment: string;
    from: DataSubmissionStatusTypes;
    to: DataSubmissionStatusTypes;
    stage: "COUNTRY" | "WHO";
    reason: string;
    changedBy: { id: string; username: string };
};

const REFUSED = (text: string) => ({ refusal: text } as const);

export const hasIds = (list: unknown): list is { id: string }[] =>
    Array.isArray(list) && list.every(item => typeof item?.id === "string" && item.id !== "");

/** `rwrw----`: characters 3-4 are data access; the fourth is data write. */
export const writesData = (access: unknown): boolean | undefined =>
    typeof access === "string" && /^[r-][w-][r-][w-]/.test(access) ? access[3] === "w" : undefined;

/**
 * The WHO operator groups: the user groups that may write data on the WHO decision stage, or a refusal. A stage anyone
 * can write (public data write) has no WHO-only group; sharing that cannot be read exactly refuses.
 */
export function whoOperatorGroups(sharing: WhoStageSharing): { groups: string[] } | { refusal: string } {
    const publicWrite = writesData(sharing?.publicAccess);
    if (publicWrite === undefined)
        return REFUSED(
            "The WHO decision stage's public access could not be read: the WHO operator groups are unknown."
        );
    if (publicWrite)
        return REFUSED("The WHO decision stage is writable by everyone (public data write): no group is WHO-only.");
    const accesses = sharing.userGroupAccesses as { id: string; access?: unknown }[] | undefined;
    if (!Array.isArray(accesses) || !hasIds(accesses) || accesses.some(item => writesData(item.access) === undefined))
        return REFUSED("The WHO decision stage's user group sharing could not be read exactly.");
    const groups = accesses.filter(item => writesData(item.access)).map(item => item.id);
    if (groups.length === 0) return REFUSED("No user group may write the WHO decision stage: no WHO operator group.");
    return { groups };
}

/**
 * WHO only, by two rules that must BOTH hold through one and the same user group of the account:
 * A. a WHO operator group: a group with data write on the WHO decision stage (`whoOperatorGroups`; owner decision of
 *    6 Nov 2026: the six module admin groups);
 * B. an approval group of the module the key names (`userGroups.approveAccess` in glass/modules: the rule the WHO apps
 *    use, d2-reports `getUserModules`).
 * B alone is not enough: the AMC approval list holds the country group "AMR-AMC data capture". A alone is not enough:
 * the admin group of another module does not approve this one. The DHIS2 `ALL` authority is not part of either: a
 * superuser of the shared instance in neither group is refused. Anything that cannot be read or matched exactly (no
 * such module, no approval groups, stage sharing or membership not readable) is a refusal.
 */
export function authorizeRepair(
    user: RepairUser,
    modules: GlassModule[],
    whoStage: WhoStageSharing,
    key: string
): { refusal?: string } {
    const parts = parseDataSubmissionKey(key);
    if (!parts) return REFUSED(`--key "${key}" is not a submission key (module|org unit|period).`);
    if (!Array.isArray(modules)) return REFUSED("glass/modules could not be read: the account cannot be checked.");
    const matching = modules.filter(item => item?.id === parts.module);
    if (matching.length !== 1)
        return REFUSED(`glass/modules has ${matching.length} modules with the id ${parts.module}: not one.`);
    const [glassModule] = matching;
    const approvers = glassModule?.userGroups?.approveAccess;
    if (!hasIds(approvers) || approvers.length === 0)
        return REFUSED(`Module ${glassModule?.name ?? parts.module} has no readable approval user groups.`);
    const operators = whoOperatorGroups(whoStage);
    if ("refusal" in operators) return operators;
    if (!hasIds(user.userGroups))
        return REFUSED(`The user groups of ${user.username} could not be read: the account cannot be checked.`);
    const mine = new Set(user.userGroups.map(group => group.id));
    const operatorIds = new Set(operators.groups);
    const eligible = approvers.filter(group => operatorIds.has(group.id));
    if (eligible.length === 0)
        return REFUSED(
            `No approval user group of module ${glassModule?.name} is a WHO operator group (data write on the WHO decision stage).`
        );
    if (!eligible.some(group => mine.has(group.id)))
        return REFUSED(
            `${user.username} is not in a user group that both approves module ${glassModule?.name} and is a WHO operator ` +
                `group (data write on the WHO decision stage): a country account, the admin of another module, or a ` +
                `superuser outside those groups never repairs it.`
        );
    return {};
}

const PATH_SEGMENT = /^[A-Za-z0-9]+$/;

/** The path's segments when it is well formed and ends with the org unit's own id; otherwise undefined. */
function segmentsOf(orgUnit: unknown): string[] | undefined {
    const { id, path } = (orgUnit ?? {}) as Partial<OrgUnitPath>;
    if (typeof id !== "string" || typeof path !== "string" || !path.startsWith("/")) return undefined;
    const segments = path.slice(1).split("/");
    return segments.every(segment => PATH_SEGMENT.test(segment)) && segments.at(-1) === id ? segments : undefined;
}

/**
 * Region rule (owner decision of 8 Dec 2026: regional users repair only in their region). The org unit the key names
 * must lie at or under one of the account's CAPTURE org units, both read from the server. A global admin passes because
 * their capture org unit is the root, and only for org units under it. The `ALL` authority, view and search org units
 * never widen it. Anything that cannot be read exactly (no capture org unit, a malformed path, an org unit other than
 * the key's) is a refusal.
 */
export function authorizeRegion(user: RepairUser, target: unknown, key: string): { refusal?: string } {
    const parts = parseDataSubmissionKey(key);
    if (!parts) return REFUSED(`--key "${key}" is not a submission key (module|org unit|period).`);
    const targetSegments = segmentsOf(target);
    if (!targetSegments || (target as OrgUnitPath).id !== parts.orgUnit)
        return REFUSED(`The path of org unit ${parts.orgUnit} could not be read exactly: its region is unknown.`);
    const captures = user.organisationUnits;
    if (!Array.isArray(captures) || captures.length === 0)
        return REFUSED(`The capture org units of ${user.username} could not be read: their region is unknown.`);
    const captureSegments = captures.map(segmentsOf);
    if (captureSegments.some(segments => segments === undefined))
        return REFUSED(`A capture org unit of ${user.username} has no exact path: their region is unknown.`);
    const inScope = captureSegments.some(
        segments => segments && segments.every((segment, index) => targetSegments[index] === segment)
    );
    return inScope
        ? {}
        : REFUSED(
              `Org unit ${parts.orgUnit} is outside the capture org units of ${user.username}: a regional account ` +
                  `repairs only in its own region, and no authority (ALL included) widens it.`
          );
}

/**
 * What the repair would do, or why it must not. The account was authorized for the key's module first
 * (`authorizeRepair`); every check here is on what was read: the exact identity, that the submission really is
 * blocked, and that the newest live event is the one the operator named.
 */
export function planRepair(
    read: RepairRead,
    user: { id: string; username: string },
    input: RepairInput
): { plan: RepairPlan } | { refusal: string } {
    if (!input.reason.trim()) return REFUSED("--reason (a ticket or a few words) is required.");
    if (!parseDataSubmissionKey(input.key))
        return REFUSED(`--key "${input.key}" is not a submission key (module|org unit|period).`);
    if (!DATA_SUBMISSION_STATUSES.includes(input.to as DataSubmissionStatusTypes))
        return REFUSED(`--to "${input.to}" is not a submission status.`);
    if (read.kind === "ABSENT") return REFUSED(`No submission ${input.id} can be read.`);

    if (read.id !== input.id) return REFUSED(`The entity read is ${read.id}, not ${input.id}.`);
    if (read.key !== input.key)
        return REFUSED(`${input.id} holds the key ${read.key ?? "(none)"}, not the expected ${input.key}.`);
    // The region was checked on the key's org unit: the entity must be registered there, whatever its key says.
    const keyOrgUnit = parseDataSubmissionKey(input.key)?.orgUnit;
    if (read.orgUnit !== keyOrgUnit)
        return REFUSED(
            `${input.id} is registered in org unit ${
                read.orgUnit ?? "(none)"
            }, not in ${keyOrgUnit}, the one its key names.`
        );
    if (!read.blocked)
        return REFUSED(
            read.problem
                ? `${input.id} cannot be trusted and a repair event would not help: ${read.problem}`
                : `${input.id} is not blocked: there is nothing to repair.`
        );
    if (!read.enrollment) return REFUSED(`${input.id} has no enrolment in the submissions program.`);
    if (read.tails.length === 0)
        return REFUSED(
            `${input.id} has no live status change to follow on from (every one was deleted): not supported by this tool.`
        );
    const tail = read.tails.find(item => item.event === input.tail);
    if (!tail)
        return REFUSED(
            `The newest live status event is ${read.tails.map(item => item.event).join(", ")}, not ${
                input.tail
            }: it changed since the dry run.`
        );
    if (!tail.status || !DATA_SUBMISSION_STATUSES.includes(tail.status))
        return REFUSED(`The newest status event ${tail.event} holds no valid status.`);

    const to = input.to as DataSubmissionStatusTypes;
    return {
        plan: {
            id: input.id,
            key: input.key,
            enrollment: read.enrollment,
            from: tail.status,
            to,
            stage: stageOfStatusChange({ from: tail.status, to }),
            reason: input.reason.trim(),
            changedBy: { id: user.id, username: user.username },
        },
    };
}

export interface RepairResult {
    exitCode: number;
    audit?: OperatorAudit;
    outcome: "DRY_RUN" | "REFUSED" | "SAVED" | "NOT_SAVED" | "COULD_NOT_VERIFY" | "FAILED";
    reportPath?: string;
}

/**
 * One target per run. Dry run by default (GET only). With --execute, and on PROD the typed phrase: one write attempt, no
 * replay when the answer is unclear, a bounded read-back, and a report file that says exactly what is known.
 */
export async function runRepair(run: RepairRun): Promise<RepairResult> {
    const lines: string[] = [];
    const log = (line: string) => {
        lines.push(line);
        (run.log ?? console.log)(line);
    };
    let appended: RepairAppended | undefined;
    let before: RepairRead | undefined;
    let refusal: string | undefined;

    const finish = (outcome: RepairResult["outcome"], exitCode: number, audit?: OperatorAudit): RepairResult => {
        log(`Outcome: ${outcome} for ${run.input.id} (${run.input.key})`);
        fs.mkdirSync(run.auditDir, { recursive: true });
        const reportPath = path.join(
            run.auditDir,
            `repair-${run.input.id}_${new Date().toISOString().replace(/[:.]/g, "-")}.txt`
        );
        fs.writeFileSync(reportPath, lines.join("\n") + "\n", { flag: "wx" });
        return { exitCode, audit, outcome, reportPath };
    };

    const repairPlan = (items: RepairPlan[]) =>
        buildOperatorPlan<RepairPlan>({
            operation: "repair-submission-status",
            objectType: "submission",
            ownershipBasis:
                "a Tracker data submission whose key and id are the ones named, blocked in its status chain, repaired by a " +
                "WHO operator (a group with data write on the WHO decision stage) that approves its module (approval user groups " +
                "in glass/modules) and whose capture org units hold the key's org unit, by appending one event after the " +
                "newest live status event",
            scope: {
                id: run.input.id,
                key: run.input.key,
                tailEvent: run.input.tail,
                to: run.input.to,
                reason: run.input.reason,
            },
            items,
            describe: item => `${item.id} ${item.from} -> ${item.to}`,
            checkOwnership: () => (refusal ? { owned: false, reason: refusal } : { owned: true }),
            concurrency: 1,
        });
    const refusedPlan = (reason: string) => {
        refusal = reason;
        return repairPlan([]);
    };

    const { audit } = await runGuardedOperation<RepairPlan>({
        request: run.request,
        actualUrl: run.actualUrl,
        buildPlan: async () => {
            await run.beforeReads?.();
            // The account first: a refused or unreadable account never reads the submission. A failed read refuses.
            let user: RepairUser | undefined;
            try {
                user = await run.readUser();
                refusal = authorizeRepair(
                    user,
                    await run.readModules(),
                    await run.readWhoStageSharing(),
                    run.input.key
                ).refusal;
                const orgUnit = parseDataSubmissionKey(run.input.key)?.orgUnit;
                // The id goes into a request path: only a plain id is ever read.
                if (!refusal && orgUnit)
                    refusal = PATH_SEGMENT.test(orgUnit)
                        ? authorizeRegion(user, await run.readOrgUnit(orgUnit), run.input.key).refusal
                        : `--key names "${orgUnit}", which is not an org unit id: its region is unknown.`;
            } catch (error) {
                // Message only: a d2-api error object carries the request headers, including the access token.
                refusal = `The account, glass/modules, the WHO decision stage's sharing or the key's org unit could not be read, so the account cannot be checked: ${
                    error instanceof Error ? error.message : String(error)
                }`;
            }
            if (!user || refusal) {
                log(`REFUSED: ${refusal}`);
                return refusedPlan(refusal ?? "the account could not be read");
            }
            before = await run.repository.readForRepair(run.input.id).toPromise();
            if (before.kind === "FOUND")
                log(
                    `Before: ${before.id} key ${before.key ?? "(none)"} blocked=${
                        before.blocked
                    }; newest live status event(s): ${
                        before.tails
                            .map(item => `${item.event} ${item.status ?? "?"} at ${item.occurredAt}`)
                            .join("; ") || "none"
                    }${before.problem ? `; reason: ${before.problem}` : ""}`
                );
            const planned = planRepair(before, user, run.input);
            refusal = "refusal" in planned ? planned.refusal : undefined;
            if (refusal) log(`REFUSED: ${refusal}`);
            else if ("plan" in planned)
                log(
                    `Plan: append ${planned.plan.stage} event ${planned.plan.from} -> ${planned.plan.to} to ${planned.plan.id} (${planned.plan.reason})`
                );
            return repairPlan("plan" in planned ? [planned.plan] : []);
        },
        policy: {
            maxObjects: 1,
            expectedCount: 1,
            requireExpectedCount: false,
            maxConcurrency: 1,
            requiredScope: ["id", "key", "tailEvent", "to", "reason"],
        },
        stopOnFailure: true,
        apply: async plan => {
            appended = await run.repository.appendRepairStatus(plan).toPromise();
            if (appended.result === "SAVED") return;
            // Never posted again: say what is known and what is not.
            throw new Error(
                appended.result === "NOT_SAVED"
                    ? `NOT_SAVED (DHIS2 refused it): ${appended.reason}`
                    : `COULD_NOT_VERIFY: ${appended.reason}. The event may still be stored. Do not run this again: read the submission first.`
            );
        },
        verify: async () => {
            const after = await run.repository.readForRepair(run.input.id).toPromise();
            if (after.kind !== "FOUND") return "the submission cannot be read after the repair";
            log(
                `After: blocked=${after.blocked}; newest live status event(s): ${after.tails
                    .map(item => `${item.event} ${item.status ?? "?"}`)
                    .join("; ")}`
            );
            if (after.blocked || after.problem) return `the submission is still blocked: ${after.problem ?? "unknown"}`;
            return undefined;
        },
        confirm: run.confirm,
        secrets: run.secrets,
        auditDir: run.auditDir,
        log,
    });

    if (audit.mode === "dry-run") return finish(refusal ? "REFUSED" : "DRY_RUN", exitCodeFor(audit), audit);
    if (audit.outcome === "REFUSED") return finish("REFUSED", exitCodeFor(audit), audit);
    if (audit.outcome === "SUCCEEDED") return finish("SAVED", 0, audit);
    // After the write: the repository's own word when it spoke, otherwise the write was not attempted or the read-back failed.
    if (appended?.result === "SAVED") return finish("COULD_NOT_VERIFY", exitCodeFor(audit), audit);
    return finish(appended ? appended.result : "FAILED", exitCodeFor(audit), audit);
}
