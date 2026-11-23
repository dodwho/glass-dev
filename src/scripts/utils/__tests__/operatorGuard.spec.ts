import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { vi } from "vitest";
import {
    authorizeExecution,
    buildOperatorPlan,
    executePlan,
    exitCodeFor,
    formatPlan,
    OperatorGuardError,
    OperatorPlan,
    OperatorPlanInput,
    OperatorPolicy,
    OperatorRun,
    OperatorRunRequest,
    OperatorScope,
    OwnershipCheck,
    prodConfirmationPhrase,
    redactSecrets,
    resolveOperatorRun,
    runGuardedOperation,
    terminalConfirmation,
} from "../operatorGuard";

const PROD_URL = "https://extranet.who.int/dhis2-indiv";
const PREPROD_URL = "https://portal-uat.who.int/dhis2-indiv";
const DEV_URL = "https://extranet.who.int/dhis2-dev";

const PROD_HOST = "extranet.who.int/dhis2-indiv";
const PREPROD_HOST = "portal-uat.who.int/dhis2-indiv";
const DEV_HOST = "extranet.who.int/dhis2-dev";

type Item = { id: string; owned: boolean };

const ownedByFlag: OwnershipCheck<Item> = item =>
    item.owned ? { owned: true } : { owned: false, reason: `${item.id} is not a GLASS object` };

function plan(items: Item[], overrides: Partial<OperatorPlanInput<Item>> = {}) {
    return buildOperatorPlan<Item>({
        operation: "delete-test-objects",
        objectType: "test object",
        ownershipBasis: "flag on the test object",
        scope: { module: "AMR", period: "2023", countries: "all" },
        items,
        describe: item => item.id,
        checkOwnership: ownedByFlag,
        concurrency: 1,
        ...overrides,
    });
}

const items = (n: number, owned = true): Item[] => Array.from({ length: n }, (_, i) => ({ id: `obj${i + 1}`, owned }));

const policy = (overrides: Partial<OperatorPolicy> = {}): OperatorPolicy => ({
    maxObjects: 10,
    maxConcurrency: 1,
    requiredScope: ["module", "period", "countries"],
    ...overrides,
});

const neverAsked = vi.fn(async (): Promise<string | undefined> => {
    throw new Error("confirmation must not be asked");
});

async function run(
    request: OperatorRunRequest,
    actualUrl: string,
    options: {
        planItems?: Item[];
        policy?: OperatorPolicy;
        confirm?: (prompt: string) => Promise<string | undefined>;
        apply?: (item: Item) => Promise<void>;
        secrets?: string[];
        auditDir?: string;
        scopeOverride?: OperatorScope;
    } = {}
) {
    const apply = vi.fn(options.apply ?? (async () => undefined));
    const buildPlan = vi.fn(async () =>
        plan(options.planItems ?? items(3), options.scopeOverride ? { scope: options.scopeOverride } : {})
    );
    const lines: string[] = [];
    const result = await runGuardedOperation({
        request,
        actualUrl,
        buildPlan,
        policy: options.policy ?? policy(),
        apply,
        confirm: options.confirm ?? neverAsked,
        secrets: options.secrets ?? [],
        auditDir: options.auditDir,
        log: line => lines.push(line),
        now: () => new Date("2026-11-19T10:00:00.000Z"),
    });
    return { result, apply, buildPlan, lines };
}

describe("resolveOperatorRun: explicit target and expected host", () => {
    it("fails when the target is missing", () => {
        expect(() => resolveOperatorRun({ expectedHost: PREPROD_HOST, execute: false }, PREPROD_URL)).toThrow(
            OperatorGuardError
        );
    });

    it.each(["production", "PROD", "uat", "", " preprod"])("fails on the unknown target %j", target => {
        expect(() => resolveOperatorRun({ target, expectedHost: PREPROD_HOST, execute: false }, PREPROD_URL)).toThrow(
            /target/
        );
    });

    it("fails when the expected host is missing", () => {
        expect(() => resolveOperatorRun({ target: "preprod", execute: false }, PREPROD_URL)).toThrow(/expected-host/);
    });

    it("fails when the expected host differs from the configured instance", () => {
        expect(() =>
            resolveOperatorRun({ target: "preprod", expectedHost: PREPROD_HOST, execute: false }, DEV_URL)
        ).toThrow(OperatorGuardError);
    });

    it("fails when only the host name is given, because DEV and PROD share extranet.who.int", () => {
        expect(() =>
            resolveOperatorRun({ target: "prod", expectedHost: "extranet.who.int", execute: false }, PROD_URL)
        ).toThrow(OperatorGuardError);
    });

    it("fails when the operator's expected host names another instance than the target, even if the URL fits the target", () => {
        expect(() =>
            resolveOperatorRun({ target: "preprod", expectedHost: DEV_HOST, execute: true }, PREPROD_URL)
        ).toThrow(/--expected-host is/);
        expect(() => resolveOperatorRun({ target: "prod", expectedHost: DEV_HOST, execute: true }, PROD_URL)).toThrow(
            /--expected-host is/
        );
    });

    it("names the problem: unknown target, ambiguous host", () => {
        expect(() => resolveOperatorRun({ target: "uat", expectedHost: PREPROD_HOST }, PREPROD_URL)).toThrow(
            /Unknown --target "uat"/
        );
        expect(() => resolveOperatorRun({ target: "prod", expectedHost: "extranet.who.int" }, PROD_URL)).toThrow(
            /ambiguous/
        );
        expect(() =>
            resolveOperatorRun({ target: "prod", expectedHost: "https://extranet.who.int/" }, PROD_URL)
        ).toThrow(/ambiguous/);
    });

    it("PREPROD cannot resolve to PROD", () => {
        // the .env points at PROD while the operator asked for PREPROD
        expect(() =>
            resolveOperatorRun({ target: "preprod", expectedHost: PREPROD_HOST, execute: true }, PROD_URL)
        ).toThrow(OperatorGuardError);
        // the operator's expected host is PROD but the target says PREPROD
        expect(() =>
            resolveOperatorRun({ target: "preprod", expectedHost: PROD_HOST, execute: true }, PROD_URL)
        ).toThrow(OperatorGuardError);
    });

    it("PROD cannot resolve to PREPROD", () => {
        expect(() =>
            resolveOperatorRun({ target: "prod", expectedHost: PROD_HOST, execute: true }, PREPROD_URL)
        ).toThrow(OperatorGuardError);
        expect(() =>
            resolveOperatorRun({ target: "prod", expectedHost: PREPROD_HOST, execute: true }, PREPROD_URL)
        ).toThrow(OperatorGuardError);
    });

    it("DEV cannot resolve to PROD on the shared host", () => {
        expect(() => resolveOperatorRun({ target: "dev", expectedHost: DEV_HOST, execute: true }, PROD_URL)).toThrow(
            OperatorGuardError
        );
    });

    it("accepts a matching target, expected host and instance; a URL form of the host is normalised", () => {
        expect(
            resolveOperatorRun({ target: "preprod", expectedHost: `${PREPROD_URL}/`, execute: false }, PREPROD_URL)
        ).toEqual({ target: "preprod", host: PREPROD_HOST, mode: "dry-run" });
        expect(resolveOperatorRun({ target: "prod", expectedHost: PROD_HOST, execute: true }, PROD_URL)).toEqual({
            target: "prod",
            host: PROD_HOST,
            mode: "execute",
        });
        expect(resolveOperatorRun({ target: "dev", expectedHost: DEV_HOST, execute: false }, DEV_URL).host).toBe(
            DEV_HOST
        );
    });

    it("is a dry run unless execute is given", () => {
        expect(resolveOperatorRun({ target: "preprod", expectedHost: PREPROD_HOST }, PREPROD_URL).mode).toBe("dry-run");
    });
});

describe("runGuardedOperation", () => {
    const preprod: OperatorRunRequest = { target: "preprod", expectedHost: PREPROD_HOST };
    const prodExecute: OperatorRunRequest = { target: "prod", expectedHost: PROD_HOST, execute: true };

    it("makes no mutation without execute, and records a dry run", async () => {
        const { result, apply, buildPlan } = await run(preprod, PREPROD_URL);
        expect(buildPlan).toHaveBeenCalledTimes(1);
        expect(apply).not.toHaveBeenCalled();
        expect(result.audit).toMatchObject({
            outcome: "DRY_RUN",
            mode: "dry-run",
            plannedCount: 3,
            attemptedCount: 0,
            succeededCount: 0,
            failedCount: 0,
            skippedCount: 3,
        });
        expect(exitCodeFor(result.audit)).toBe(0);
    });

    it("makes no mutation and asks nothing on PROD without execute", async () => {
        const { result, apply } = await run({ target: "prod", expectedHost: PROD_HOST }, PROD_URL);
        expect(apply).not.toHaveBeenCalled();
        expect(result.audit.outcome).toBe("DRY_RUN");
    });

    it("refuses before planning (no DHIS2 read) when the configuration is unsafe", async () => {
        const buildPlan = vi.fn();
        await expect(
            runGuardedOperation({
                request: { target: "preprod", expectedHost: PREPROD_HOST, execute: true },
                actualUrl: PROD_URL,
                buildPlan,
                policy: policy(),
                apply: vi.fn(async (_item: Item) => undefined),
                confirm: neverAsked,
                secrets: [],
                log: () => undefined,
            })
        ).rejects.toThrow(OperatorGuardError);
        expect(buildPlan).not.toHaveBeenCalled();
    });

    it("executes on PREPROD with execute and no typed confirmation", async () => {
        const { result, apply } = await run({ ...preprod, execute: true }, PREPROD_URL);
        expect(apply).toHaveBeenCalledTimes(3);
        expect(result.audit).toMatchObject({
            outcome: "SUCCEEDED",
            plannedCount: 3,
            attemptedCount: 3,
            succeededCount: 3,
            failedCount: 0,
            skippedCount: 0,
        });
        expect(exitCodeFor(result.audit)).toBe(0);
    });

    it("refuses PROD when no typed confirmation is possible (non-interactive)", async () => {
        const { result, apply } = await run(prodExecute, PROD_URL, { confirm: async () => undefined });
        expect(apply).not.toHaveBeenCalled();
        expect(result.audit.outcome).toBe("REFUSED");
        expect(exitCodeFor(result.audit)).toBe(2);
    });

    it.each([
        "yes",
        "y",
        "prod",
        "PROD",
        "",
        "PROD delete-test-objects 4",
        "PREPROD delete-test-objects 3",
        "prod delete-test-objects 3",
        "PROD DELETE-TEST-OBJECTS 3",
    ])("refuses PROD on the wrong confirmation %j", async answer => {
        const { result, apply } = await run(prodExecute, PROD_URL, { confirm: async () => answer });
        expect(apply).not.toHaveBeenCalled();
        expect(result.audit.outcome).toBe("REFUSED");
    });

    it("passes PROD on the exact phrase, which names the target, operation and count", async () => {
        const prompts: string[] = [];
        const { result, apply } = await run(prodExecute, PROD_URL, {
            confirm: async prompt => {
                prompts.push(prompt);
                return "  PROD delete-test-objects 3 ";
            },
        });
        expect(prompts).toHaveLength(1);
        expect(prompts[0]).toContain("PROD delete-test-objects 3");
        expect(prompts[0]).toContain(PROD_HOST);
        expect(apply).toHaveBeenCalledTimes(3);
        expect(result.audit.outcome).toBe("SUCCEEDED");
    });

    it("blocks every mutation when one object fails the ownership check", async () => {
        const planItems = [...items(2), { id: "foreign", owned: false }];
        const { result, apply } = await run({ ...preprod, execute: true }, PREPROD_URL, { planItems });
        expect(apply).not.toHaveBeenCalled();
        expect(result.audit.outcome).toBe("REFUSED");
        expect(result.audit.reason).toContain("foreign is not a GLASS object");
    });

    it("shows ownership failures in a dry run as well", async () => {
        const { lines } = await run(preprod, PREPROD_URL, { planItems: [{ id: "foreign", owned: false }] });
        expect(lines.join("\n")).toContain("foreign is not a GLASS object");
    });

    it("blocks a plan larger than the caller's limit", async () => {
        const { result, apply } = await run({ ...preprod, execute: true }, PREPROD_URL, {
            planItems: items(11),
            policy: policy({ maxObjects: 10 }),
        });
        expect(apply).not.toHaveBeenCalled();
        expect(result.audit.reason).toMatch(/limit/);
    });

    it.each([Infinity, 0, -1, 2.5, NaN])("refuses an unbounded or invalid object limit %p", async maxObjects => {
        const { result, apply } = await run({ ...preprod, execute: true }, PREPROD_URL, {
            policy: policy({ maxObjects }),
        });
        expect(apply).not.toHaveBeenCalled();
        expect(result.audit.outcome).toBe("REFUSED");
    });

    it("blocks a plan whose count differs from the operator's expected count", async () => {
        const { result, apply } = await run({ ...preprod, execute: true }, PREPROD_URL, {
            policy: policy({ expectedCount: 2 }),
        });
        expect(apply).not.toHaveBeenCalled();
        expect(result.audit.reason).toMatch(/expected 2/);
    });

    it("blocks execution when the caller requires an expected count and none is given", async () => {
        const { result, apply } = await run({ ...preprod, execute: true }, PREPROD_URL, {
            policy: policy({ requireExpectedCount: true }),
        });
        expect(apply).not.toHaveBeenCalled();
        expect(result.audit.reason).toMatch(/expected count/);
    });

    it("blocks a plan missing a required scope field", async () => {
        const { result, apply } = await run({ ...preprod, execute: true }, PREPROD_URL, {
            policy: policy({ requiredScope: ["module", "batch"] }),
        });
        expect(apply).not.toHaveBeenCalled();
        expect(result.audit.reason).toMatch(/batch/);
    });

    it.each(["", "   "])("blocks a plan whose scope field is the empty text %j", async value => {
        const { result, apply } = await run({ ...preprod, execute: true }, PREPROD_URL, {
            policy: policy({ requiredScope: ["module"] }),
            planItems: items(1),
            scopeOverride: { module: value },
        });
        expect(apply).not.toHaveBeenCalled();
        expect(result.audit.reason).toMatch(/does not state its scope: module/);
    });

    it("blocks concurrency above the caller's limit", async () => {
        const buildPlan = async () => plan(items(3), { concurrency: 4 });
        const result = await runGuardedOperation({
            request: { ...preprod, execute: true },
            actualUrl: PREPROD_URL,
            buildPlan,
            policy: policy({ maxConcurrency: 2 }),
            apply: vi.fn(async (_item: Item) => undefined),
            confirm: neverAsked,
            secrets: [],
            log: () => undefined,
        });
        expect(result.audit.outcome).toBe("REFUSED");
        expect(result.audit.reason).toMatch(/concurrency/);
    });

    it("stops at the first failure: the rest are skipped and the run exits non-zero", async () => {
        const { result, apply } = await run({ ...preprod, execute: true }, PREPROD_URL, {
            planItems: items(4),
            apply: async item => {
                if (item.id === "obj2") throw new Error("server said no");
            },
        });
        expect(apply).toHaveBeenCalledTimes(2);
        expect(result.audit).toMatchObject({
            outcome: "FAILED",
            plannedCount: 4,
            attemptedCount: 2,
            succeededCount: 1,
            failedCount: 1,
            skippedCount: 2,
            failures: [{ item: "obj2", error: "server said no" }],
        });
        expect(exitCodeFor(result.audit)).toBe(1);
    });

    it("keeps no supplied secret, URL credential or token in the audit record or its file", async () => {
        const secret = "s3cr3t-token-value";
        const auditDir = fs.mkdtempSync(path.join(os.tmpdir(), "operator-guard-"));
        try {
            const { result } = await run({ ...preprod, execute: true }, PREPROD_URL, {
                secrets: [secret],
                auditDir,
                apply: async () => {
                    throw new Error(
                        `401 at https://admin:pa55word@portal-uat.who.int with ${secret}, ` +
                            `Authorization: ApiToken d2pat_abcDEF123456 and "${secret}"`
                    );
                },
            });
            const written = fs.readFileSync(result.auditPath ?? "", "utf8");
            for (const text of [JSON.stringify(result.audit), written]) {
                expect(text).not.toContain(secret);
                expect(text).not.toContain("pa55word");
                expect(text).not.toContain("d2pat_abcDEF123456");
            }
            expect(JSON.parse(written)).toMatchObject({
                timestamp: "2026-11-19T10:00:00.000Z",
                target: "preprod",
                host: PREPROD_HOST,
                operation: "delete-test-objects",
                plannedCount: 3,
                attemptedCount: 1,
                succeededCount: 0,
                failedCount: 1,
                skippedCount: 2,
            });
        } finally {
            fs.rmSync(auditDir, { recursive: true, force: true });
        }
    });
});

describe("authorizeExecution and executePlan", () => {
    const preprodRun: OperatorRun = { target: "preprod", host: PREPROD_HOST, mode: "execute" };

    it("never gives a dry run a permit", async () => {
        await expect(
            authorizeExecution({ ...preprodRun, mode: "dry-run" }, plan(items(1)), policy(), neverAsked)
        ).rejects.toThrow(OperatorGuardError);
    });

    it("refuses to execute with a forged permit", async () => {
        const apply = vi.fn();
        const forged = { run: preprodRun, plan: plan(items(1)) } as unknown as Parameters<typeof executePlan>[0];
        await expect(executePlan(forged, apply, { secrets: [] })).rejects.toThrow(OperatorGuardError);
        expect(apply).not.toHaveBeenCalled();
    });

    it("never runs more operations at once than the plan's concurrency", async () => {
        const permit = await authorizeExecution(
            preprodRun,
            plan(items(9), { concurrency: 3 }),
            policy({ maxConcurrency: 3 }),
            neverAsked
        );
        let inFlight = 0;
        let peak = 0;
        const audit = await executePlan(
            permit,
            async () => {
                inFlight++;
                peak = Math.max(peak, inFlight);
                await new Promise(resolve => setTimeout(resolve, 5));
                inFlight--;
            },
            { secrets: [] }
        );
        expect(peak).toBe(3);
        expect(audit.succeededCount).toBe(9);
    });
});

describe("ownership cannot be skipped", () => {
    const preprodRun: OperatorRun = { target: "preprod", host: PREPROD_HOST, mode: "execute" };
    const handMade = (): OperatorPlan<Item> => ({
        operation: "delete-test-objects",
        objectType: "test object",
        ownershipBasis: "claimed",
        scope: { module: "AMR", period: "2023", countries: "all" },
        items: [{ item: { id: "x", owned: false }, label: "x", ownership: { owned: true } }],
        concurrency: 1,
    });

    it("refuses a permit for a plan that did not come from buildOperatorPlan", async () => {
        await expect(authorizeExecution(preprodRun, handMade(), policy(), neverAsked)).rejects.toThrow(
            /buildOperatorPlan/
        );
    });

    it("refuses a hand-made plan in runGuardedOperation, dry run or execute, before anything is printed or changed", async () => {
        for (const execute of [false, true]) {
            const apply = vi.fn();
            const log = vi.fn();
            await expect(
                runGuardedOperation({
                    request: { target: "preprod", expectedHost: PREPROD_HOST, execute },
                    actualUrl: PREPROD_URL,
                    buildPlan: async () => handMade(),
                    policy: policy(),
                    apply,
                    confirm: neverAsked,
                    secrets: [],
                    log,
                })
            ).rejects.toThrow(OperatorGuardError);
            expect(apply).not.toHaveBeenCalled();
            expect(log).not.toHaveBeenCalled();
        }
    });

    it("refuses a plan that does not say why its objects are GLASS's", () => {
        expect(() => plan(items(1), { ownershipBasis: "  " })).toThrow(/ownershipBasis/);
    });

    it("refuses an operation name that could escape the audit folder or change the PROD phrase", () => {
        for (const operation of ["../x", "a/b", "Delete", "", "a b"])
            expect(() => plan(items(1), { operation })).toThrow(/Operation name/);
    });

    it("refuses a plan built without an ownership check", () => {
        expect(() => plan(items(1), { checkOwnership: undefined as unknown as OwnershipCheck<Item> })).toThrow(
            /ownership check/
        );
    });

    it("records which objects failed the check in the plan, whatever the item data says", () => {
        const built = plan([
            { id: "a", owned: true },
            { id: "b", owned: false },
        ]);
        expect(built.items.map(planned => planned.ownership.owned)).toEqual([true, false]);
    });
});

describe("order and fail-closed behaviour", () => {
    const preprod: OperatorRunRequest = { target: "preprod", expectedHost: PREPROD_HOST, execute: true };

    it("builds and prints the whole plan before the first change", async () => {
        const order: string[] = [];
        await runGuardedOperation({
            request: preprod,
            actualUrl: PREPROD_URL,
            buildPlan: async () => {
                order.push("plan");
                return plan(items(2));
            },
            policy: policy(),
            apply: async item => {
                order.push(`apply ${item.id}`);
            },
            confirm: neverAsked,
            secrets: [],
            log: line => {
                if (line.startsWith("=== EXECUTE")) order.push("printed");
            },
        });
        expect(order).toEqual(["plan", "printed", "apply obj1", "apply obj2"]);
    });

    it("asks no PROD confirmation, and changes nothing, when the policy already refuses the plan", async () => {
        const { result, apply } = await run({ target: "prod", expectedHost: PROD_HOST, execute: true }, PROD_URL, {
            planItems: items(11),
            policy: policy({ maxObjects: 10 }),
        });
        expect(apply).not.toHaveBeenCalled();
        expect(result.audit.outcome).toBe("REFUSED");
    });

    it("lets an unexpected error from the confirmation reader stop the run instead of becoming a result", async () => {
        const apply = vi.fn();
        await expect(
            run({ target: "prod", expectedHost: PROD_HOST, execute: true }, PROD_URL, {
                apply,
                confirm: async () => {
                    throw new Error("terminal closed");
                },
            })
        ).rejects.toThrow("terminal closed");
        expect(apply).not.toHaveBeenCalled();
    });

    it("reports a dry run that execute would refuse as a non-zero exit, with the reason", async () => {
        const { result, apply } = await run({ target: "preprod", expectedHost: PREPROD_HOST }, PREPROD_URL, {
            planItems: [{ id: "foreign", owned: false }],
        });
        expect(apply).not.toHaveBeenCalled();
        expect(result.audit.outcome).toBe("DRY_RUN");
        expect(result.audit.reason).toMatch(/--execute would be refused.*ownership/);
        expect(exitCodeFor(result.audit)).toBe(2);
    });

    it("exits 2 for a refusal and 1 for a failure", async () => {
        const refused = await run(preprod, PREPROD_URL, { planItems: items(11), policy: policy({ maxObjects: 10 }) });
        expect(exitCodeFor(refused.result.audit)).toBe(2);
        const failed = await run(preprod, PREPROD_URL, {
            apply: async () => {
                throw new Error("boom");
            },
        });
        expect(exitCodeFor(failed.result.audit)).toBe(1);
    });

    it("keeps going after a failure only when the caller asks, and still ends non-zero", async () => {
        const apply = vi.fn(async (item: Item) => {
            if (item.id === "obj1") throw new Error("first failed");
        });
        const permit = await authorizeExecution(
            { target: "preprod", host: PREPROD_HOST, mode: "execute" },
            plan(items(3)),
            policy(),
            neverAsked
        );
        const audit = await executePlan(permit, apply, { secrets: [], stopOnFailure: false });
        expect(apply).toHaveBeenCalledTimes(3);
        expect(audit).toMatchObject({ outcome: "FAILED", succeededCount: 2, failedCount: 1, skippedCount: 0 });
        expect(exitCodeFor(audit)).toBe(1);
    });

    it("lists at most 20 failures in the audit record and cuts long error text", async () => {
        const { result } = await run(preprod, PREPROD_URL, {
            planItems: items(30),
            policy: policy({ maxObjects: 30 }),
            apply: async () => {
                throw new Error("x".repeat(2000));
            },
        });
        // stops at the first failure by default, so use the counts of a keep-going run below
        expect(result.audit.failures[0]?.error.length).toBe(500);
        const permit = await authorizeExecution(
            { target: "preprod", host: PREPROD_HOST, mode: "execute" },
            plan(items(30)),
            policy({ maxObjects: 30 }),
            neverAsked
        );
        const audit = await executePlan(
            permit,
            async () => {
                throw new Error("bad");
            },
            { secrets: [], stopOnFailure: false }
        );
        expect(audit.failedCount).toBe(30);
        expect(audit.failures).toHaveLength(20);
    });

    it("keeps secrets out of everything printed, including the plan lines and the failure lines", async () => {
        const secret = "tok-123-abc";
        const { lines } = await run(preprod, PREPROD_URL, {
            secrets: [secret],
            planItems: [{ id: `id-${secret}`, owned: true }],
            apply: async () => {
                throw new Error(`rejected ${secret}`);
            },
        });
        expect(lines.join("\n")).not.toContain(secret);
        expect(lines.join("\n")).toContain("[redacted]");
    });

    it("never overwrites an earlier audit record", async () => {
        const auditDir = fs.mkdtempSync(path.join(os.tmpdir(), "operator-guard-"));
        try {
            await run({ target: "preprod", expectedHost: PREPROD_HOST }, PREPROD_URL, { auditDir });
            await expect(
                run({ target: "preprod", expectedHost: PREPROD_HOST }, PREPROD_URL, { auditDir })
            ).rejects.toThrow(/EEXIST/);
        } finally {
            fs.rmSync(auditDir, { recursive: true, force: true });
        }
    });
});

describe("redactSecrets: each rule on its own", () => {
    it.each([
        ["a supplied secret", "failed with s3cret!", "s3cret!"],
        ["URL credentials", "GET https://admin:pa55word@portal-uat.who.int/x", "pa55word"],
        ["a personal access token", "token d2pat_AbC123xyz_-9 rejected", "d2pat_AbC123xyz_-9"],
        ["an ApiToken header", "Authorization: ApiToken abc123def", "abc123def"],
        ["a Bearer header", "Authorization: Bearer eyJhbGciOi.payload.sig", "eyJhbGciOi.payload.sig"],
        ["a Basic header", "Authorization: Basic dXNlcjpwYXNz", "dXNlcjpwYXNz"],
    ])("removes %s", (_label, text, secretPart) => {
        const cleaned = redactSecrets(text, ["s3cret!"]);
        expect(cleaned).not.toContain(secretPart);
        expect(cleaned).toContain("[redacted]");
    });

    it("leaves ordinary text and ids alone", () => {
        expect(redactSecrets("upload u1 of KWT for 2023", ["tok"])).toBe("upload u1 of KWT for 2023");
    });
});

describe("terminalConfirmation", () => {
    it("returns nothing, so PROD is refused, when there is no terminal", async () => {
        const original = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
        Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
        try {
            await expect(terminalConfirmation("type: ")).resolves.toBeUndefined();
        } finally {
            if (original) Object.defineProperty(process.stdin, "isTTY", original);
            else delete (process.stdin as { isTTY?: boolean }).isTTY;
        }
    });
});

describe("formatPlan", () => {
    it("is bounded: lists at most maxListed objects and says how many more", () => {
        const run: OperatorRun = { target: "preprod", host: PREPROD_HOST, mode: "dry-run" };
        const lines = formatPlan(run, plan(items(100)) as OperatorPlan<Item>, 5);
        expect(lines.filter(line => line.startsWith("  - obj"))).toHaveLength(5);
        expect(lines.join("\n")).toContain("and 95 more");
        expect(lines.join("\n")).toContain("test object");
        expect(lines.join("\n")).toContain("flag on the test object");
        expect(lines.length).toBeLessThan(25);
    });

    it("names the PROD confirmation phrase", () => {
        const prodRun: OperatorRun = { target: "prod", host: PROD_HOST, mode: "execute" };
        expect(prodConfirmationPhrase(prodRun, plan(items(3)))).toBe("PROD delete-test-objects 3");
    });
});

describe("exitCodeFor", () => {
    it("is non-zero for a guard refusal and for any other error", () => {
        expect(exitCodeFor(new OperatorGuardError("refused"))).toBe(2);
        expect(exitCodeFor(new Error("network"))).toBe(1);
        expect(exitCodeFor("odd")).toBe(1);
    });
});

describe("batched changes", () => {
    const preprodRun: OperatorRun = { target: "preprod", host: PREPROD_HOST, mode: "execute" };
    const permitFor = (count: number, concurrency = 1) =>
        authorizeExecution(
            preprodRun,
            plan(items(count), { concurrency }),
            policy({ maxObjects: 50, maxConcurrency: 3 }),
            neverAsked
        );

    it("hands the objects over in batches of the given size, in plan order, the last one smaller", async () => {
        const batches: string[][] = [];
        const audit = await executePlan(
            await permitFor(7),
            {
                batchSize: 3,
                applyBatch: async group => {
                    batches.push(group.map(item => item.id));
                },
            },
            { secrets: [] }
        );
        expect(batches).toEqual([["obj1", "obj2", "obj3"], ["obj4", "obj5", "obj6"], ["obj7"]]);
        expect(audit).toMatchObject({ outcome: "SUCCEEDED", plannedCount: 7, attemptedCount: 7, succeededCount: 7 });
    });

    it("counts every object of a failed batch as failed, names the batch once, and skips the rest", async () => {
        const audit = await executePlan(
            await permitFor(7),
            {
                batchSize: 3,
                applyBatch: async group => {
                    if (group[0]?.id === "obj4") throw new Error("job rejected");
                },
            },
            { secrets: [] }
        );
        expect(audit).toMatchObject({
            outcome: "FAILED",
            attemptedCount: 6,
            succeededCount: 3,
            failedCount: 3,
            skippedCount: 1,
        });
        expect(audit.failures).toEqual([{ item: "obj4 (+2 more in the batch)", error: "job rejected" }]);
    });

    it("never runs more batches at once than the plan's concurrency", async () => {
        let inFlight = 0;
        let peak = 0;
        await executePlan(
            await permitFor(12, 2),
            {
                batchSize: 2,
                applyBatch: async () => {
                    inFlight++;
                    peak = Math.max(peak, inFlight);
                    await new Promise(resolve => setTimeout(resolve, 5));
                    inFlight--;
                },
            },
            { secrets: [] }
        );
        expect(peak).toBe(2);
    });

    it.each([0, -1, 1.5, Number.NaN])("refuses batch size %s before any change is made", async batchSize => {
        const applyBatch = vi.fn();
        await expect(executePlan(await permitFor(3), { batchSize, applyBatch }, { secrets: [] })).rejects.toThrow(
            OperatorGuardError
        );
        expect(applyBatch).not.toHaveBeenCalled();
    });

    it("keeps the one-by-one form working", async () => {
        const apply = vi.fn(async () => undefined);
        const audit = await executePlan(await permitFor(3), apply, { secrets: [] });
        expect(apply).toHaveBeenCalledTimes(3);
        expect(audit.succeededCount).toBe(3);
    });
});

describe("read-back (verify)", () => {
    const guarded = (
        request: OperatorRunRequest,
        verify: (plan: OperatorPlan<Item>) => Promise<string | undefined>,
        options: { apply?: (item: Item) => Promise<void>; expectedCount?: number } = {}
    ) =>
        runGuardedOperation<Item>({
            request,
            actualUrl: PREPROD_URL,
            buildPlan: async () => plan(items(3)),
            policy: policy({ expectedCount: options.expectedCount ?? 3 }),
            apply: options.apply ?? (async () => undefined),
            verify,
            confirm: neverAsked,
            secrets: ["s3cret"],
            log: () => undefined,
        });
    const execute: OperatorRunRequest = { target: "preprod", expectedHost: PREPROD_HOST, execute: true };

    it("is asked once, with the applied plan, after every change succeeded; no problem keeps SUCCEEDED", async () => {
        const verify = vi.fn(async (_plan: OperatorPlan<Item>) => undefined);
        const { audit } = await guarded(execute, verify);
        expect(verify).toHaveBeenCalledTimes(1);
        expect(verify.mock.calls[0]?.[0].items).toHaveLength(3);
        expect(audit).toMatchObject({ outcome: "SUCCEEDED", succeededCount: 3 });
        expect(audit.reason).toBeUndefined();
    });

    it("turns SUCCEEDED into FAILED with the problem as the reason, keeping the counts", async () => {
        const { audit } = await guarded(execute, async () => "2 objects still there");
        expect(audit).toMatchObject({
            outcome: "FAILED",
            reason: "read-back: 2 objects still there",
            succeededCount: 3,
            failedCount: 0,
        });
        expect(exitCodeFor(audit)).toBe(1);
    });

    it("counts a read-back that throws as FAILED, with secrets removed and the message bounded", async () => {
        const { audit } = await guarded(execute, async () => {
            throw new Error(`token s3cret ${"x".repeat(1000)}`);
        });
        expect(audit.outcome).toBe("FAILED");
        expect(audit.reason).toMatch(/^read-back: could not be done: token \[redacted\] x+/);
        expect((audit.reason as string).length).toBeLessThanOrEqual(500);
    });

    it("is not asked in a dry run, a refused run or a failed run", async () => {
        const verify = vi.fn(async () => "must not be asked");
        const dry = await guarded({ ...execute, execute: false }, verify);
        const refused = await guarded(execute, verify, { expectedCount: 2 });
        const failed = await guarded(execute, verify, {
            apply: async () => {
                throw new Error("write failed");
            },
        });
        expect([dry.audit.outcome, refused.audit.outcome, failed.audit.outcome]).toEqual([
            "DRY_RUN",
            "REFUSED",
            "FAILED",
        ]);
        expect(failed.audit.reason).toBeUndefined();
        expect(verify).not.toHaveBeenCalled();
    });
});

describe("failure messages are cut only after secrets are removed", () => {
    it("removes a secret that straddles the 500-character cut instead of leaving its first characters", async () => {
        const secret = "Pa55wordLongEnough";
        const permit = await authorizeExecution(
            { target: "preprod", host: PREPROD_HOST, mode: "execute" },
            plan(items(1)),
            policy(),
            neverAsked
        );
        const audit = await executePlan(
            permit,
            async () => {
                throw new Error(`${"x".repeat(495)}${secret} tail`);
            },
            { secrets: [secret] }
        );
        const error = audit.failures[0]?.error as string;
        expect(error).not.toContain("Pa55w");
        expect(error).toBe(`${"x".repeat(495)}[reda`);
        expect(error.length).toBe(500);
    });
});
