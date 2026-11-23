import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { flag, option, optional, string } from "cmd-ts";
import { getInstanceKey, PREPROD_INSTANCE, PROD_INSTANCE } from "../common";

/*
 * One safety contract for glass-dev operator scripts that change DHIS2 (B-11, ported from the Python client's write
 * guard in "Python projects\dhis2_client.py"). A script supplies its plan (the objects, each with its own GLASS
 * ownership test) and the change for one object; the guard decides whether anything is written:
 *
 *   1. --target dev|preprod|prod and --expected-host are required and must both agree with the URL the script is
 *      configured to call. Nothing falls back to another instance. Checked before any DHIS2 request.
 *   2. Without --execute nothing is changed: the plan is printed and an audit record says DRY_RUN.
 *   3. With --execute the plan must pass the caller's policy (object limit, expected count, concurrency, scope) and
 *      every object must have passed its ownership test; on PROD the operator must also type a phrase naming the
 *      target, the operation and the count, at a real terminal.
 *   4. Only then is a permit issued, and executePlan runs only with a permit issued here.
 *   5. A script may give a read-back that must confirm the end state; if it does not, the run counts as failed.
 *   6. Every run ends with a machine-readable audit record without secrets, and a non-zero exit when refused or failed.
 */

export const DEV_INSTANCE = "extranet.who.int/dhis2-dev";

export const OPERATOR_TARGETS = {
    dev: DEV_INSTANCE,
    preprod: PREPROD_INSTANCE,
    prod: PROD_INSTANCE,
} as const;

export type OperatorTarget = keyof typeof OPERATOR_TARGETS;

export const GUARD_REFUSED_EXIT_CODE = 2;
export const RUN_FAILED_EXIT_CODE = 1;

const MAX_LISTED_FAILURES = 20;
const MAX_ERROR_LENGTH = 500;

/** A refusal by the guard: unsafe or ambiguous configuration, or a plan the policy does not allow. */
export class OperatorGuardError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "OperatorGuardError";
    }
}

export interface OperatorRunRequest {
    target?: string;
    expectedHost?: string;
    execute?: boolean;
}

export interface OperatorRun {
    target: OperatorTarget;
    /** Host plus first path segment, e.g. "portal-uat.who.int/dhis2-indiv". */
    host: string;
    mode: "dry-run" | "execute";
}

function isTarget(value: string): value is OperatorTarget {
    return Object.prototype.hasOwnProperty.call(OPERATOR_TARGETS, value);
}

/** Accepts "portal-uat.who.int/dhis2-indiv" or a URL form of it. A bare host name is ambiguous and refused. */
function normaliseHost(value: string): string | undefined {
    const trimmed = value.trim().toLowerCase();
    if (!trimmed) return undefined;
    const key = getInstanceKey(/^[a-z]+:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`);
    return key && !key.endsWith("/") ? key : undefined;
}

/**
 * The target, the operator's expected host and the configured URL must name the same instance. Call it before any
 * DHIS2 request, so a wrong configuration never reaches a server.
 */
export function resolveOperatorRun(request: OperatorRunRequest, actualUrl: string): OperatorRun {
    const targets = Object.keys(OPERATOR_TARGETS).join(", ");
    if (request.target === undefined) throw new OperatorGuardError(`--target is required: one of ${targets}.`);
    if (!isTarget(request.target))
        throw new OperatorGuardError(`Unknown --target "${request.target}": use one of ${targets} (lower case).`);
    if (request.expectedHost === undefined)
        throw new OperatorGuardError(
            `--expected-host is required: the instance you expect, e.g. ${OPERATOR_TARGETS[request.target]}.`
        );

    const expected = normaliseHost(request.expectedHost);
    if (!expected)
        throw new OperatorGuardError(
            `--expected-host "${request.expectedHost}" is ambiguous: give host and instance path, e.g. ` +
                `${OPERATOR_TARGETS[request.target]} (DEV and PROD share extranet.who.int).`
        );

    const actual = getInstanceKey(actualUrl);
    const targetHost = OPERATOR_TARGETS[request.target];
    if (expected !== targetHost)
        throw new OperatorGuardError(
            `--target ${request.target} is ${targetHost}, but --expected-host is ${expected}. Nothing was done.`
        );
    if (actual !== targetHost)
        throw new OperatorGuardError(
            `This script is configured for ${actual ?? "an unreadable URL"}, not ${targetHost} ` +
                `(--target ${request.target}). Fix REACT_APP_DHIS2_BASE_URL in the .env file; nothing was done.`
        );

    return { target: request.target, host: actual, mode: request.execute === true ? "execute" : "dry-run" };
}

export type OwnershipResult = { owned: true } | { owned: false; reason: string };

/** Shows that one object belongs to GLASS (and to the run's scope) before it is changed. Required for every plan. */
export type OwnershipCheck<T> = (item: T) => OwnershipResult;

export type OperatorScope = Record<string, string | number>;

export interface PlannedItem<T> {
    item: T;
    /** Ids and codes only: no secrets, no patient-level content. */
    label: string;
    ownership: OwnershipResult;
}

export interface OperatorPlan<T> {
    operation: string;
    objectType: string;
    /** Why these objects are GLASS's, in words, e.g. "upload record of the AMR submission for this country". */
    ownershipBasis: string;
    scope: OperatorScope;
    items: PlannedItem<T>[];
    concurrency: number;
}

export interface OperatorPlanInput<T> {
    operation: string;
    objectType: string;
    ownershipBasis: string;
    scope: OperatorScope;
    items: T[];
    describe: (item: T) => string;
    checkOwnership: OwnershipCheck<T>;
    concurrency: number;
}

const builtPlans = new WeakSet<object>();

/** Used in file names and in the PROD phrase, so it is limited to lower case words joined by "-" or "_". */
const OPERATION_NAME = /^[a-z0-9][a-z0-9_-]*$/;

/**
 * The only way to build a plan: every object goes through the caller's ownership test, and the plan names its
 * operation and the reason the objects are GLASS's. A plan made any other way is refused by the guard.
 */
export function buildOperatorPlan<T>(input: OperatorPlanInput<T>): OperatorPlan<T> {
    const { items, describe, checkOwnership, ...rest } = input;
    if (!OPERATION_NAME.test(input.operation))
        throw new OperatorGuardError(`Operation name "${input.operation}" must be lower case words joined by "-".`);
    if (!input.ownershipBasis.trim())
        throw new OperatorGuardError("A plan must state why its objects belong to GLASS (ownershipBasis).");
    if (typeof checkOwnership !== "function") throw new OperatorGuardError("A plan needs an ownership check.");
    const plan = {
        ...rest,
        items: items.map(item => ({ item, label: describe(item), ownership: checkOwnership(item) })),
    };
    builtPlans.add(plan);
    return plan;
}

function assertBuiltPlan<T>(plan: OperatorPlan<T>): void {
    if (!builtPlans.has(plan))
        throw new OperatorGuardError("The plan was not built with buildOperatorPlan, so ownership was not checked.");
}

/** The caller's bounds. There is no default limit: each script states its own. */
export interface OperatorPolicy {
    /** Most objects one run may change. Must be a positive whole number. */
    maxObjects: number;
    /** The operator's own count from the dry run; the plan must match it exactly. */
    expectedCount?: number;
    /** Refuse --execute unless expectedCount is given. */
    requireExpectedCount?: boolean;
    maxConcurrency: number;
    /** Scope fields the plan must state, e.g. ["module", "period", "countries"]. */
    requiredScope: string[];
}

/** Why the plan cannot be executed under the policy; empty when it can. */
export function checkPlan<T>(plan: OperatorPlan<T>, policy: OperatorPolicy, mode: OperatorRun["mode"]): string[] {
    const problems: string[] = [];
    const count = plan.items.length;

    if (!Number.isInteger(policy.maxObjects) || policy.maxObjects < 1)
        problems.push(`object limit must be a positive whole number, got ${policy.maxObjects}`);
    else if (count > policy.maxObjects)
        problems.push(`${count} objects is over this command's limit of ${policy.maxObjects}`);

    if (policy.expectedCount !== undefined && policy.expectedCount !== count)
        problems.push(`the plan has ${count} objects, expected ${policy.expectedCount}`);
    if (mode === "execute" && policy.requireExpectedCount && policy.expectedCount === undefined)
        problems.push(`--execute needs the expected count from the dry run (${count})`);

    if (!Number.isInteger(plan.concurrency) || plan.concurrency < 1 || plan.concurrency > policy.maxConcurrency)
        problems.push(`concurrency ${plan.concurrency} is outside 1 to ${policy.maxConcurrency}`);

    const missing = policy.requiredScope.filter(key => {
        const value = plan.scope[key];
        return value === undefined || (typeof value === "string" && value.trim() === "");
    });
    if (missing.length > 0) problems.push(`the plan does not state its scope: ${missing.join(", ")}`);

    const notOwned = plan.items.flatMap(planned => (planned.ownership.owned ? [] : [planned.ownership.reason]));
    if (notOwned.length > 0)
        problems.push(
            `${notOwned.length} object(s) failed the GLASS ownership check: ${notOwned.slice(0, 5).join("; ")}` +
                (notOwned.length > 5 ? `; and ${notOwned.length - 5} more` : "")
        );

    return problems;
}

export function prodConfirmationPhrase<T>(run: OperatorRun, plan: OperatorPlan<T>): string {
    return `${run.target.toUpperCase()} ${plan.operation} ${plan.items.length}`;
}

/** Returns what the operator typed, or undefined when nobody can be asked (no terminal). */
export type ConfirmationReader = (prompt: string) => Promise<string | undefined>;

export const terminalConfirmation: ConfirmationReader = async prompt => {
    if (!process.stdin.isTTY) return undefined;
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
        return await rl.question(prompt);
    } finally {
        rl.close();
    }
};

const issuedPermits = new WeakSet<object>();

export interface ExecutionPermit<T> {
    readonly run: OperatorRun;
    readonly plan: OperatorPlan<T>;
}

/** Issues a permit only for an execute run whose plan passes the policy and ownership, and on PROD the typed phrase. */
export async function authorizeExecution<T>(
    run: OperatorRun,
    plan: OperatorPlan<T>,
    policy: OperatorPolicy,
    confirm: ConfirmationReader
): Promise<ExecutionPermit<T>> {
    if (run.mode !== "execute") throw new OperatorGuardError("Dry run: nothing is changed without --execute.");
    assertBuiltPlan(plan);

    const problems = checkPlan(plan, policy, run.mode);
    if (problems.length > 0) throw new OperatorGuardError(problems.join("; "));

    if (run.target === "prod") {
        const phrase = prodConfirmationPhrase(run, plan);
        const answer = await confirm(
            `About to ${plan.operation} on PROD (${run.host}): ${plan.items.length} ${plan.objectType}(s).\n` +
                `Type "${phrase}" to continue: `
        );
        if (answer === undefined)
            throw new OperatorGuardError("PROD needs a typed confirmation at a terminal; none is possible here.");
        if (answer.trim() !== phrase)
            throw new OperatorGuardError("PROD confirmation did not match. Nothing was done.");
    }

    const permit: ExecutionPermit<T> = Object.freeze({ run, plan });
    issuedPermits.add(permit);
    return permit;
}

export type OperatorOutcome = "DRY_RUN" | "REFUSED" | "SUCCEEDED" | "FAILED";

export interface OperatorAudit {
    timestamp: string;
    operation: string;
    objectType: string;
    ownershipBasis: string;
    target: OperatorTarget;
    host: string;
    mode: OperatorRun["mode"];
    scope: OperatorScope;
    outcome: OperatorOutcome;
    /** Why a run was refused, or what would refuse it (dry run). */
    reason?: string;
    plannedCount: number;
    attemptedCount: number;
    succeededCount: number;
    failedCount: number;
    /** Planned but not attempted. */
    skippedCount: number;
    /** The first failures only, with secrets removed. */
    failures: { item: string; error: string }[];
}

interface Counts {
    attempted: number;
    succeeded: number;
    failed: number;
    failures: { item: string; error: string }[];
}

const NO_COUNTS: Counts = { attempted: 0, succeeded: 0, failed: 0, failures: [] };

/** Removes the given secrets, URL credentials and token-shaped strings from text. */
export function redactSecrets(text: string, secrets: string[]): string {
    const removed = secrets
        .filter(secret => secret.length > 0)
        .reduce((result, secret) => result.split(secret).join("[redacted]"), text);
    return removed
        .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1[redacted]@")
        .replace(/d2pat_[A-Za-z0-9_-]+/g, "[redacted]")
        .replace(/\b(ApiToken|Bearer|Basic)\s+[^\s"',]+/g, "$1 [redacted]");
}

/** Secrets are removed before the cut: a secret cut in two would no longer be recognised. */
function boundedMessage(text: string, secrets: string[]): string {
    return redactSecrets(text, secrets).slice(0, MAX_ERROR_LENGTH);
}

function redactDeep<V>(value: V, secrets: string[]): V {
    if (typeof value === "string") return redactSecrets(value, secrets) as unknown as V;
    if (Array.isArray(value)) return value.map(entry => redactDeep(entry, secrets)) as unknown as V;
    if (value && typeof value === "object")
        return Object.fromEntries(
            Object.entries(value).map(([key, entry]) => [key, redactDeep(entry, secrets)])
        ) as unknown as V;
    return value;
}

function makeAudit<T>(params: {
    run: OperatorRun;
    plan: OperatorPlan<T>;
    outcome: OperatorOutcome;
    counts: Counts;
    reason?: string;
    secrets: string[];
    now: () => Date;
}): OperatorAudit {
    const { run, plan, outcome, counts, reason, secrets, now } = params;
    return redactDeep(
        {
            timestamp: now().toISOString(),
            operation: plan.operation,
            objectType: plan.objectType,
            ownershipBasis: plan.ownershipBasis,
            target: run.target,
            host: run.host,
            mode: run.mode,
            scope: plan.scope,
            outcome,
            ...(reason ? { reason } : {}),
            plannedCount: plan.items.length,
            attemptedCount: counts.attempted,
            succeededCount: counts.succeeded,
            failedCount: counts.failed,
            skippedCount: plan.items.length - counts.attempted,
            failures: counts.failures,
        },
        secrets
    );
}

/** One change per object, or one change per group of up to batchSize objects (bulk DHIS2 writes are chunked). */
export type ApplyChange<T> =
    | ((item: T) => Promise<void>)
    | { batchSize: number; applyBatch: (items: T[]) => Promise<void> };

function batchesOf<T>(items: PlannedItem<T>[], apply: ApplyChange<T>): PlannedItem<T>[][] {
    if (typeof apply === "function") return items.map(planned => [planned]);
    if (!Number.isInteger(apply.batchSize) || apply.batchSize < 1)
        throw new OperatorGuardError(`batchSize must be a positive whole number, got ${apply.batchSize}`);
    const batches: PlannedItem<T>[][] = [];
    for (let start = 0; start < items.length; start += apply.batchSize)
        batches.push(items.slice(start, start + apply.batchSize));
    return batches;
}

/**
 * Applies the plan, at most plan.concurrency changes (or batches) at once. With stopOnFailure (the default) no new
 * change starts after a failure; the rest are counted as skipped. A failed batch counts every object in it as failed.
 */
export async function executePlan<T>(
    permit: ExecutionPermit<T>,
    apply: ApplyChange<T>,
    options: { secrets: string[]; stopOnFailure?: boolean; now?: () => Date }
): Promise<OperatorAudit> {
    if (!issuedPermits.has(permit))
        throw new OperatorGuardError("executePlan needs a permit from authorizeExecution. Nothing was done.");

    const { run, plan } = permit;
    const stopOnFailure = options.stopOnFailure ?? true;
    const counts: Counts = { attempted: 0, succeeded: 0, failed: 0, failures: [] };
    const batches = batchesOf(plan.items, apply);
    let next = 0;
    let stopped = false;

    const worker = async () => {
        while (!stopped && next < batches.length) {
            const batch = batches[next++] as PlannedItem<T>[];
            counts.attempted += batch.length;
            try {
                if (typeof apply === "function") await apply((batch[0] as PlannedItem<T>).item);
                else await apply.applyBatch(batch.map(planned => planned.item));
                counts.succeeded += batch.length;
            } catch (error) {
                counts.failed += batch.length;
                if (counts.failures.length < MAX_LISTED_FAILURES)
                    counts.failures.push({
                        item:
                            batch.length > 1
                                ? `${(batch[0] as PlannedItem<T>).label} (+${batch.length - 1} more in the batch)`
                                : (batch[0] as PlannedItem<T>).label,
                        error: boundedMessage(error instanceof Error ? error.message : String(error), options.secrets),
                    });
                if (stopOnFailure) stopped = true;
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(plan.concurrency, batches.length) }, worker));

    return makeAudit({
        run,
        plan,
        outcome: counts.failed > 0 ? "FAILED" : "SUCCEEDED",
        counts,
        secrets: options.secrets,
        now: options.now ?? (() => new Date()),
    });
}

/** The plan as a bounded list of lines: the header, then at most maxListed objects. */
export function formatPlan<T>(run: OperatorRun, plan: OperatorPlan<T>, maxListed = 20): string[] {
    const scope = Object.entries(plan.scope).map(([key, value]) => `${key}=${value}`);
    const notOwned = plan.items.filter(planned => !planned.ownership.owned).length;
    const shown = plan.items.slice(0, maxListed).map(planned => {
        const mark = planned.ownership.owned ? "" : `  NOT OWNED: ${planned.ownership.reason}`;
        return `  - ${planned.label}${mark}`;
    });
    return [
        `=== ${run.mode === "execute" ? "EXECUTE" : "DRY RUN (nothing is changed)"}: ${plan.operation} ===`,
        `Target: ${run.target} (${run.host})`,
        `Objects: ${plan.items.length} ${plan.objectType}(s); ${notOwned} failed the ownership check`,
        `Ownership basis: ${plan.ownershipBasis}`,
        `Scope: ${scope.join(", ")}`,
        `Concurrency: ${plan.concurrency}`,
        ...shown,
        ...(plan.items.length > maxListed ? [`  ... and ${plan.items.length - maxListed} more`] : []),
    ];
}

export function writeAudit(directory: string, audit: OperatorAudit): string {
    fs.mkdirSync(directory, { recursive: true });
    const stamp = audit.timestamp.replace(/[:.]/g, "-");
    const file = path.join(directory, `${audit.operation}_${audit.target}_${audit.mode}_${stamp}.json`);
    fs.writeFileSync(file, JSON.stringify(audit, null, 2) + "\n", { flag: "wx" });
    return file;
}

export interface GuardedOperation<T> {
    request: OperatorRunRequest;
    /** The URL the script's DHIS2 client is configured with. */
    actualUrl: string;
    /** Reads only. Called after the target and host are checked. */
    buildPlan: (run: OperatorRun) => Promise<OperatorPlan<T>>;
    policy: OperatorPolicy;
    apply: ApplyChange<T>;
    /**
     * Reads only. Called after a fully applied plan to check the end state; returns a problem in words, or undefined
     * when the change is confirmed. A problem (or an error while checking) makes the outcome FAILED in the audit.
     */
    verify?: (plan: OperatorPlan<T>) => Promise<string | undefined>;
    confirm: ConfirmationReader;
    /** Values that must never reach the output or the audit record (tokens, passwords). */
    secrets: string[];
    auditDir?: string;
    stopOnFailure?: boolean;
    maxListed?: number;
    log?: (line: string) => void;
    now?: () => Date;
}

/**
 * The whole contract in one call: resolve the run (throws OperatorGuardError before any DHIS2 request), build and
 * print the plan, then dry run, refuse or execute; write the audit record. Exit with exitCodeFor(result.audit).
 */
export async function runGuardedOperation<T>(
    operation: GuardedOperation<T>
): Promise<{ audit: OperatorAudit; auditPath?: string }> {
    const { request, actualUrl, buildPlan, policy, apply, confirm, secrets, auditDir } = operation;
    const log = operation.log ?? console.log;
    const now = operation.now ?? (() => new Date());

    const run = resolveOperatorRun(request, actualUrl);
    const plan = await buildPlan(run);
    assertBuiltPlan(plan);
    formatPlan(run, plan, operation.maxListed).forEach(line => log(redactSecrets(line, secrets)));

    let audit: OperatorAudit;
    if (run.mode === "dry-run") {
        const problems = checkPlan(plan, policy, run.mode);
        const reason = problems.length > 0 ? `--execute would be refused: ${problems.join("; ")}` : undefined;
        audit = makeAudit({ run, plan, outcome: "DRY_RUN", counts: NO_COUNTS, reason, secrets, now });
        if (run.target === "prod")
            log(`With --execute you will be asked to type: ${prodConfirmationPhrase(run, plan)}`);
    } else {
        try {
            const permit = await authorizeExecution(run, plan, policy, confirm);
            audit = await executePlan(permit, apply, { secrets, stopOnFailure: operation.stopOnFailure, now });
            if (audit.outcome === "SUCCEEDED" && operation.verify) {
                const problem = await operation
                    .verify(plan)
                    .catch(error => `could not be done: ${error instanceof Error ? error.message : String(error)}`);
                if (problem)
                    audit = {
                        ...audit,
                        outcome: "FAILED",
                        reason: boundedMessage(`read-back: ${problem}`, secrets),
                    };
            }
        } catch (error) {
            if (!(error instanceof OperatorGuardError)) throw error;
            audit = makeAudit({
                run,
                plan,
                outcome: "REFUSED",
                counts: NO_COUNTS,
                reason: error.message,
                secrets,
                now,
            });
        }
    }

    log(
        `Result: ${audit.outcome}. planned ${audit.plannedCount}, attempted ${audit.attemptedCount}, ` +
            `succeeded ${audit.succeededCount}, failed ${audit.failedCount}, skipped ${audit.skippedCount}` +
            (audit.reason ? `. ${audit.reason}` : "")
    );
    audit.failures.forEach(failure => log(`  FAILED ${failure.item}: ${failure.error}`));

    const auditPath = auditDir ? writeAudit(auditDir, audit) : undefined;
    if (auditPath) log(`Audit record: ${auditPath}`);
    return { audit, auditPath };
}

function isAudit(value: unknown): value is OperatorAudit {
    return !!value && typeof value === "object" && "outcome" in value && "plannedCount" in value;
}

/** 0 for a clean dry run or a fully applied plan; 2 when the guard refused (or would refuse); 1 for any failure. */
export function exitCodeFor(result: unknown): number {
    if (result instanceof OperatorGuardError) return GUARD_REFUSED_EXIT_CODE;
    if (!isAudit(result)) return RUN_FAILED_EXIT_CODE;
    switch (result.outcome) {
        case "SUCCEEDED":
            return 0;
        case "DRY_RUN":
            return result.reason ? GUARD_REFUSED_EXIT_CODE : 0;
        case "REFUSED":
            return GUARD_REFUSED_EXIT_CODE;
        case "FAILED":
            return RUN_FAILED_EXIT_CODE;
    }
}

/** The command-line options every guarded script takes. */
export const operatorGuardArgs = {
    target: option({
        type: optional(string),
        long: "target",
        description: "Required: dev, preprod or prod. Must match the URL in the .env file",
    }),
    expectedHost: option({
        type: optional(string),
        long: "expected-host",
        description: "Required: the instance you expect, e.g. portal-uat.who.int/dhis2-indiv",
    }),
    execute: flag({
        long: "execute",
        description: "Change DHIS2. Without it the command is a dry run and changes nothing",
    }),
    auditDir: option({
        type: string,
        long: "audit-dir",
        defaultValue: () => "operator-audit",
        description: "Folder for the audit record (JSON) of this run",
    }),
};
