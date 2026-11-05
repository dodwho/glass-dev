import { ConsistencyError } from "../data-entry/ImportSummary";

/**
 * What an entry does to a row:
 * - derived: computes field values, reports nothing;
 * - clear: empties fields that do not apply and warns;
 * - required, error: block the upload;
 * - warning: reported, does not block.
 */
export type CheckKind = "derived" | "clear" | "required" | "error" | "warning";

type CheckInfo = {
    /** The DHIS2 program rules this entry stands for, by name. */
    rules: string[];
    kind: CheckKind;
    /** Field codes the entry reads or changes. */
    fields: string[];
    /** What the entry does, in plain words. */
    description: string;
    /** Why it is in GLASS this way (a decision, a fixed rule slip, a switched-off rule). */
    reason: string;
};

/**
 * One entry of a module's check list. A switched-off entry has no `run`: it is listed so the list accounts for every
 * DHIS2 rule, and can never run. `run` returns the messages for one row; a derived or clear entry may change the row.
 */
export type Check<Row> = CheckInfo & ({ enabled: true; run: (row: Row) => string[] } | { enabled: false });

export type CheckResults = { blockingErrors: ConsistencyError[]; nonBlockingErrors: ConsistencyError[] };

const BLOCKING_KINDS: CheckKind[] = ["required", "error"];

/** Runs the enabled entries on every row, in list order, and groups each message with the file lines it occurs on. */
export function runChecks<Row>(rows: Row[], checks: Check<Row>[], lineOf: (row: Row) => number): CheckResults {
    const blocking = new Map<string, number[]>();
    const nonBlocking = new Map<string, number[]>();

    rows.forEach(row => {
        checks.forEach(check => {
            if (!check.enabled) return;
            const target = BLOCKING_KINDS.includes(check.kind) ? blocking : nonBlocking;
            check.run(row).forEach(message => target.set(message, [...(target.get(message) ?? []), lineOf(row)]));
        });
    });

    const toErrors = (byMessage: Map<string, number[]>): ConsistencyError[] =>
        [...byMessage.entries()].map(([error, lines]) => ({ error, count: lines.length, lines }));
    return { blockingErrors: toErrors(blocking), nonBlockingErrors: toErrors(nonBlocking) };
}

/** The readable list of a module's checks, as a markdown table; printed by `yarn checks-list`. */
export function checksToMarkdown<Row>(title: string, checks: Check<Row>[]): string {
    const cell = (text: string) => text.replace(/\|/g, "\\|");
    const rows = checks.map(
        (check, index) =>
            `| ${index + 1} | ${check.kind} | ${check.enabled ? "yes" : "**no**"} | ${cell(check.description)} | ` +
            `${check.fields.join(", ")} | ${cell(check.reason)} | ${check.rules.length} | ${check.rules.join(", ")} |`
    );
    const ruleCount = new Set(checks.flatMap(check => check.rules)).size;
    return [
        `## ${title}`,
        "",
        `${checks.length} entries standing for ${ruleCount} DHIS2 rules, in the order they run.`,
        "",
        "| # | Kind | Runs | What it does | Fields | Why | Rules | DHIS2 rule names |",
        "|---|---|---|---|---|---|---|---|",
        ...rows,
        "",
    ].join("\n");
}
