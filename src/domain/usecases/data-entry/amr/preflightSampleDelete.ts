import _ from "lodash";
import { DataValue } from "../../../entities/data-entry/DataValue";
import { ConsistencyError } from "../../../entities/data-entry/ImportSummary";
import { cellKey } from "./excludeValuesOfOtherUploads";

/**
 * The check that runs before a SAMPLE delete sends anything (GLASS-170-SAMPLE-DELETE-PREFLIGHT-GUARD).
 *
 * A cell may be deleted only if DHIS2 still holds the count the evidence expects. Today the evidence is the value
 * the upload's own file maps to. That is an ADDITIONAL SAFETY CONDITION, not proof of ownership: a current value
 * equal to the file's may have been written later by something else. A future record of what an import really wrote
 * can replace or strengthen the evidence through `expectedValueOf`, without touching the delete flow.
 *
 * One cell that cannot be shown safe refuses the whole upload (nothing is deleted), so a delete never leaves part of
 * an upload behind. The check cannot be made conditional in DHIS2: a change between the read and the delete is not
 * seen (the data value API has no "delete only if the value is x").
 */

export const MAX_PROBLEMS_SHOWN = 20;
const MAX_VALUE_SHOWN = 30;

// DHIS2 keeps these counts as whole numbers 0 or higher (INTEGER_ZERO_OR_POSITIVE, see checkWholeNumbers). The
// stored side may come back as "5.0", so a trailing ".0" is the same count; no sign, exponent or thousands groups.
const WHOLE_COUNT = /^(\d+)(\.0+)?$/;

/**
 * The count a value stands for, as its digits without leading zeros ("05" and "5.0" are "5"; strings of digits
 * compare exactly at any size), or undefined if it is not a whole number 0 or higher ("" and "NaN" are not counts).
 */
export function parseWholeCount(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const digits = WHOLE_COUNT.exec(value.trim())?.[1];
    return digits === undefined ? undefined : digits.replace(/^0+(?=\d)/, "");
}

export type PreflightProblem = {
    cell: DataValue;
    reason: "changed" | "stored-not-a-count" | "file-not-a-count" | "stored-twice" | "cell-not-addressable";
    expected: string;
    found: string | undefined;
};

export type PreflightResult =
    | { kind: "safe"; toDelete: DataValue[]; notStored: number }
    | { kind: "refused"; problems: PreflightProblem[] };

/**
 * `candidates` are the cells the delete would remove after the other live uploads' cells were excluded; `stored` is
 * what DHIS2 holds now for the organisation units and periods of the candidates. A candidate is:
 * - dropped (nothing to delete) if DHIS2 holds nothing at its coordinate; a missing value is not a zero;
 * - kept in the delete if DHIS2 holds a count equal to the expected one (0 is a real count);
 * - a problem in every other case, including a value that is not a count on either side.
 * The result never contains a cell that was not a candidate.
 */
export function preflightSampleDelete(
    candidates: DataValue[],
    stored: DataValue[],
    expectedValueOf: (candidate: DataValue) => string = candidate => candidate.value
): PreflightResult {
    const storedByCell = _.groupBy(stored, cellKey);
    const problems: PreflightProblem[] = [];
    const toDelete: DataValue[] = [];
    let notStored = 0;

    candidates.forEach(candidate => {
        const expected = expectedValueOf(candidate);
        const problem = (reason: PreflightProblem["reason"], found?: string): PreflightProblem => ({
            cell: candidate,
            reason,
            expected,
            found,
        });

        if (!isAddressable(candidate)) {
            problems.push(problem("cell-not-addressable"));
            return;
        }

        const held = storedByCell[cellKey(candidate)] ?? [];
        if (held.length === 0) {
            notStored += 1;
            return;
        }
        const found = held[0]?.value;
        if (held.length > 1) {
            problems.push(problem("stored-twice", found));
            return;
        }

        const storedCount = parseWholeCount(found);
        const expectedCount = parseWholeCount(expected);
        if (storedCount === undefined) problems.push(problem("stored-not-a-count", found));
        else if (expectedCount === undefined) problems.push(problem("file-not-a-count", found));
        else if (storedCount !== expectedCount) problems.push(problem("changed", found));
        else toDelete.push(candidate);
    });

    return problems.length > 0 ? { kind: "refused", problems } : { kind: "safe", toDelete, notStored };
}

/** The organisation units and periods to read, one pair once. Candidates with no org unit or period have none. */
export function orgUnitPeriodPairs(candidates: DataValue[]): Array<{ orgUnit: string; period: string }> {
    return _(candidates)
        .filter(candidate => !!candidate.orgUnit && !!candidate.period)
        .map(candidate => ({ orgUnit: candidate.orgUnit, period: candidate.period }))
        .uniqBy(pair => `${pair.orgUnit}|${pair.period}`)
        .value();
}

/** The stored values if the response is a list of values with every part of the coordinate and a text value; else undefined. */
export function validStoredValues(response: unknown): DataValue[] | undefined {
    if (!Array.isArray(response)) return undefined;
    const isValid = (item: unknown): item is DataValue => {
        if (typeof item !== "object" || item === null) return false;
        const value = item as Record<string, unknown>;
        return (
            typeof value.value === "string" &&
            ["orgUnit", "period", "dataElement", "categoryOptionCombo", "attributeOptionCombo"].every(
                key => typeof value[key] === "string"
            )
        );
    };
    return response.every(isValid) ? (response as DataValue[]) : undefined;
}

function isAddressable(value: DataValue): boolean {
    return [
        value.orgUnit,
        value.period,
        value.dataElement,
        value.categoryOptionCombo,
        value.attributeOptionCombo,
    ].every(part => !!part);
}

const REASON_TEXT: Record<PreflightProblem["reason"], string> = {
    changed: "DHIS2 holds another count than the file",
    "stored-not-a-count": "DHIS2 holds a value that is not a whole number count",
    "file-not-a-count": "the file value is not a whole number count, but DHIS2 holds a value",
    "stored-twice": "DHIS2 returned the same cell more than once",
    "cell-not-addressable": "the file row cannot be tied to one DHIS2 cell",
};

// The first line of a refusal summary tells which kind it is; sampleDeleteRefusalKind reads it back from these.
const CHANGED_LEAD = (changed: number, total: number) =>
    `Nothing was deleted: ${changed} of the ${total} values of this SAMPLE file could not be shown to still hold what the file says`;
const CHANGED_LEAD_PATTERN = /^Nothing was deleted: \d+ of the \d+ values of this SAMPLE file could not be shown /;
const UNREADABLE_LEAD = "Nothing was deleted: the values DHIS2 holds now could not be read";

export type SampleDeleteRefusalKind = "changed-values" | "unreadable";

/**
 * Which kind of refusal of preflightSampleDelete a delete result is, or undefined if it is not one (a success, or
 * an ERROR from anywhere else). The kind is read from the lead line that refusalErrors and unreadableErrors write, so
 * screens can show a fixed message for it instead of the details, which are for the logs only.
 */
export function sampleDeleteRefusalKind(
    summary: { status: string; blockingErrors: ConsistencyError[] } | undefined
): SampleDeleteRefusalKind | undefined {
    if (summary?.status !== "ERROR") return undefined;
    const lead = summary.blockingErrors[0]?.error ?? "";
    if (lead.startsWith(UNREADABLE_LEAD)) return "unreadable";
    return CHANGED_LEAD_PATTERN.test(lead) ? "changed-values" : undefined;
}

const show = (text: string | undefined) =>
    text === undefined ? "nothing" : text.length > MAX_VALUE_SHOWN ? `${text.slice(0, MAX_VALUE_SHOWN)}...` : text;

/** The ERROR a refused delete returns: a lead message with the count, then one entry per reason with the first cells. */
export function refusalErrors(problems: PreflightProblem[], total: number): ConsistencyError[] {
    const lead: ConsistencyError = {
        error:
            `${CHANGED_LEAD(problems.length, total)}, so the upload and all its values were kept. Check these values ` +
            `in DHIS2, correct or remove them, then delete again.`,
        count: problems.length,
    };
    const byReason = Object.entries(_.groupBy(problems, problem => problem.reason)).map(([reason, items]) => ({
        error:
            `${REASON_TEXT[reason as PreflightProblem["reason"]]} (first ${Math.min(
                items.length,
                MAX_PROBLEMS_SHOWN
            )}): ` +
            items
                .slice(0, MAX_PROBLEMS_SHOWN)
                .map(
                    ({ cell, expected, found }) =>
                        `org unit ${cell.orgUnit || "?"}, period ${cell.period || "?"}, data element ` +
                        `${cell.dataElement || "?"}, category option combo ${cell.categoryOptionCombo || "?"}, ` +
                        `batch ${cell.attributeOptionCombo || "?"}: file ${show(expected)}, DHIS2 ${show(found)}`
                )
                .join("; "),
        count: items.length,
    }));
    return [lead, ...byReason];
}

/** The ERROR a refused delete returns when the stored values could not be read or make no sense. */
export function unreadableErrors(reason: string): ConsistencyError[] {
    return [
        {
            error:
                `${UNREADABLE_LEAD} (${reason}), so it cannot be checked that they still match the file. ` +
                `The upload was kept; try again later.`,
            count: 1,
        },
    ];
}
