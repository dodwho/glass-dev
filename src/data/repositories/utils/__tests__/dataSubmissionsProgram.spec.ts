import _ from "lodash";
import {
    dataSubmissionKey,
    dataSubmissionsProgramIds as ids,
    findDataSubmissionProblems,
    findHistoryDifference,
    findWrongStageDecisions,
    historyFromEvents,
    isWhoStage,
    RESERVED_EAR_WHO_STAGE,
    nextChangedAt,
    problemInEvents,
    problemInKey,
    problemInStatusChain,
    StoredStageEvent,
    stageOfStatusChange,
    toStageEvent,
    toTrackedEntity,
    whoStageByModule,
    whoStageOfModule,
} from "../dataSubmissionsProgram";
import { GlassDataSubmission, StatusHistoryType } from "../../../../domain/entities/GlassDataSubmission";

const AMR = "AVnpk4xiXGG";
const modules = new Set([AMR]);

function submission(overrides: Partial<GlassDataSubmission> = {}): GlassDataSubmission {
    return {
        id: "qEWaF2max48",
        module: AMR,
        orgUnit: "VPesUmegQpP",
        period: "2022",
        status: "PENDING_APPROVAL",
        statusHistory: [
            { to: "NOT_COMPLETED", changedAt: "2023-06-21T10:17:00.350Z" },
            { from: "NOT_COMPLETED", to: "COMPLETE", changedAt: "2023-10-18T10:17:11.272Z" },
            { from: "COMPLETE", to: "PENDING_APPROVAL", changedAt: "2023-10-25T13:00:16.522Z" },
            { from: "PENDING_APPROVAL", to: "APPROVED", changedAt: "2023-11-01T08:00:00.000Z" },
            {
                from: "APPROVED",
                to: "PENDING_UPDATE_APPROVAL",
                changedAt: "2025-03-03T09:33:09.946Z",
                changedBy: { id: "DFIVmLf8vNg", username: "burundi2" },
            },
            { from: "PENDING_UPDATE_APPROVAL", to: "UPDATE_REQUEST_ACCEPTED", changedAt: "2025-03-03T09:33:29.181Z" },
            { from: "UPDATE_REQUEST_ACCEPTED", to: "PENDING_APPROVAL", changedAt: "2025-03-05T10:20:36.106Z" },
        ],
        ...overrides,
    };
}

describe("stageOfStatusChange", () => {
    it("puts WHO decisions and Reopen on the WHO stage, everything else on the country stage", () => {
        expect(stageOfStatusChange({ from: "PENDING_APPROVAL", to: "APPROVED" })).toBe("WHO");
        expect(stageOfStatusChange({ from: "PENDING_APPROVAL", to: "REJECTED" })).toBe("WHO");
        expect(stageOfStatusChange({ from: "PENDING_UPDATE_APPROVAL", to: "UPDATE_REQUEST_ACCEPTED" })).toBe("WHO");
        expect(stageOfStatusChange({ from: "PENDING_APPROVAL", to: "NOT_COMPLETED" })).toBe("WHO");
        // Operator resets of a locked submission act for WHO (no country path makes them).
        expect(stageOfStatusChange({ from: "APPROVED", to: "NOT_COMPLETED" })).toBe("WHO");
        expect(stageOfStatusChange({ from: "PENDING_UPDATE_APPROVAL", to: "NOT_COMPLETED" })).toBe("WHO");

        expect(stageOfStatusChange({ to: "NOT_COMPLETED" })).toBe("COUNTRY");
        expect(stageOfStatusChange({ from: "COMPLETE", to: "NOT_COMPLETED" })).toBe("COUNTRY");
        expect(stageOfStatusChange({ from: "REJECTED", to: "NOT_COMPLETED" })).toBe("COUNTRY");
        // No WHO code for COMPLETE: stays a country change, which the read then blocks (rule 6).
        expect(stageOfStatusChange({ from: "APPROVED", to: "COMPLETE" })).toBe("COUNTRY");
        expect(stageOfStatusChange({ from: "COMPLETE", to: "PENDING_APPROVAL" })).toBe("COUNTRY");
        expect(stageOfStatusChange({ from: "APPROVED", to: "PENDING_UPDATE_APPROVAL" })).toBe("COUNTRY");
    });
});

describe("toTrackedEntity", () => {
    const entity = toTrackedEntity(submission());
    const enrollment = entity.enrollments[0];
    const events = enrollment?.events ?? [];

    it("keeps the submission's id as the tracked entity id and gives the enrolment and events new ids", () => {
        expect(entity.trackedEntity).toBe("qEWaF2max48");
        expect(enrollment?.trackedEntity).toBe("qEWaF2max48");
        expect(enrollment?.enrollment).not.toBe("qEWaF2max48");
        expect(new Set(events.map(event => event.event)).size).toBe(events.length);
    });

    it("keys the tracked entity by module|orgUnit|period and enrols it once, from the first change", () => {
        expect(entity.attributes).toEqual([{ attribute: ids.keyAttribute, value: `${AMR}|VPesUmegQpP|2022` }]);
        expect(entity.enrollments).toHaveLength(1);
        expect(enrollment?.program).toBe(ids.program);
        expect(enrollment?.enrolledAt).toBe("2023-06-21T10:17:00.350");
    });

    it("writes one closed event per change, at the change time without the zone", () => {
        expect(events).toHaveLength(7);
        expect(events.map(event => event.occurredAt)[1]).toBe("2023-10-18T10:17:11.272");
        expect(events.every(event => event.status === "COMPLETED")).toBe(true);
        expect(new Set(events.map(event => event.event)).size).toBe(7);
    });

    it("puts a decision on the WHO stage with the decided key and the previous status", () => {
        const approval = events[3];
        expect(approval?.programStage).toBe(whoStageByModule.get(AMR));
        expect(approval?.dataValues).toEqual([
            { dataElement: ids.whoDecision, value: "APPROVED" },
            { dataElement: ids.decidedKey, value: `${AMR}|VPesUmegQpP|2022` },
            { dataElement: ids.previousStatus, value: "PENDING_APPROVAL" },
        ]);
    });

    it("keeps the first change without a previous status and records who made a change when the source says", () => {
        expect(events[0]?.programStage).toBe(ids.countryStage);
        expect(events[0]?.dataValues).toEqual([{ dataElement: ids.countryStatus, value: "NOT_COMPLETED" }]);
        expect(events[4]?.dataValues).toContainEqual({
            dataElement: ids.originalChangedBy,
            value: "burundi2 (DFIVmLf8vNg)",
        });
    });

    it("reads back as the same history (the check the migration runs on every submission)", () => {
        const stored = historyFromEvents(events, AMR);
        expect(findHistoryDifference(submission().statusHistory, stored)).toBeUndefined();
        expect(stored[4]?.changedBy).toEqual({ id: "DFIVmLf8vNg", username: "burundi2" });
    });
});

describe("findHistoryDifference", () => {
    const source = submission().statusHistory;
    const stored = historyFromEvents(toTrackedEntity(submission()).enrollments[0]?.events ?? [], AMR);

    it("reports a missing change, a changed status and a lost changed-by", () => {
        expect(findHistoryDifference(source, stored.slice(1))).toBe("7 changes expected, 6 stored");
        const changed = stored.map((item, i) => (i === 3 ? { ...item, to: "REJECTED" as const } : item));
        expect(findHistoryDifference(source, changed)).toMatch(/^change #3/);
        const lost = stored.map(({ changedBy: _changedBy, ...item }) => item);
        expect(findHistoryDifference(source, lost)).toMatch(/^change #4/);
    });

    it("compares a source that is not in time order by time, as the program holds it", () => {
        const [first, second, ...rest] = source;
        if (!first || !second) throw new Error("fixture");
        expect(findHistoryDifference([second, first, ...rest], stored)).toBeUndefined();
    });
});

describe("findDataSubmissionProblems", () => {
    it("names a stored history that the program read would block: a country step back to edit mode after a lock", () => {
        const history = submission().statusHistory.slice(0, 4);
        const unlocked = submission({
            status: "COMPLETE",
            statusHistory: [...history, { from: "APPROVED", to: "COMPLETE", changedAt: "2024-01-01T00:00:00.000Z" }],
        });
        expect(findDataSubmissionProblems([unlocked], modules)).toEqual([
            expect.stringMatching(/from APPROVED back to COMPLETE.*blocked once moved/),
        ]);
        const reset = submission({
            status: "NOT_COMPLETED",
            statusHistory: [
                ...history,
                { from: "APPROVED", to: "NOT_COMPLETED", changedAt: "2024-01-01T00:00:00.000Z" },
            ],
        });
        expect(findDataSubmissionProblems([reset], modules)).toEqual([]);
        expect(findDataSubmissionProblems([submission()], modules)).toEqual([]);
    });

    it("finds nothing in a clean list", () => {
        expect(findDataSubmissionProblems([submission()], modules)).toEqual([]);
    });

    it("stops on two entries for one key", () => {
        const problems = findDataSubmissionProblems([submission(), submission({ id: "voq5kRfySUQ" })], modules);
        expect(problems).toEqual([`${dataSubmissionKey(submission())}: 2 entries (qEWaF2max48, voq5kRfySUQ)`]);
    });

    it("stops on an id that is not a DHIS2 uid, and on one id used by two entries", () => {
        const other = submission({ id: "voq5kRfySUQ", period: "2023" });
        expect(findDataSubmissionProblems([submission({ id: "1abc" })], modules)).toEqual([
            `1abc ${AMR}|VPesUmegQpP|2022: id is not a valid DHIS2 uid`,
        ]);
        expect(findDataSubmissionProblems([other, { ...other, period: "2024" }], modules)).toEqual([
            `voq5kRfySUQ: used by 2 entries (${AMR}|VPesUmegQpP|2023, ${AMR}|VPesUmegQpP|2024)`,
        ]);
    });

    it("stops on an empty history, an unknown module or status, and a last change that is not the status", () => {
        const problems = findDataSubmissionProblems(
            [
                submission({ id: "Aa000000001", period: "2020", statusHistory: [] }),
                submission({ id: "Aa000000002", period: "2021", module: "unknownMod1" }),
                submission({ id: "Aa000000003", period: "2023", status: "APPROVED" }),
                submission({
                    id: "Aa000000004",
                    period: "2024",
                    status: "NOT_COMPLETED",
                    statusHistory: [{ to: "DONE" as never, changedAt: "yesterday" }],
                }),
            ],
            modules
        );
        expect(problems).toEqual([
            `Aa000000001 ${AMR}|VPesUmegQpP|2020: empty status history`,
            "Aa000000002 unknownMod1|VPesUmegQpP|2021: unknown module",
            `Aa000000003 ${AMR}|VPesUmegQpP|2023: last change is PENDING_APPROVAL, stored status is APPROVED`,
            `Aa000000004 ${AMR}|VPesUmegQpP|2024: last change is DONE, stored status is NOT_COMPLETED`,
            `Aa000000004 ${AMR}|VPesUmegQpP|2024 #0: unknown status DONE`,
            `Aa000000004 ${AMR}|VPesUmegQpP|2024 #0: invalid changedAt yesterday`,
        ]);
    });

    it("stops on two changes at the same time, which the program could not keep in order", () => {
        const [first] = submission().statusHistory;
        if (!first) throw new Error("fixture");
        const twice = submission({
            status: "NOT_COMPLETED",
            statusHistory: [first, { ...first, from: "NOT_COMPLETED" }],
        });
        expect(findDataSubmissionProblems([twice], modules)).toEqual([
            `qEWaF2max48 ${AMR}|VPesUmegQpP|2022: two changes at the same time`,
        ]);
    });
});

describe("problemInEvents and historyFromEvents on events not written by the app", () => {
    const written = toTrackedEntity(submission()).enrollments[0]?.events ?? [];

    it("names an event without a valid date or without a stage instead of throwing", () => {
        expect(problemInEvents(written)).toBeUndefined();
        expect(problemInEvents([...written, { ...written[0], occurredAt: "" }])).toContain("cannot be read");
        expect(problemInEvents([...written, { ...written[0], programStage: undefined }])).toContain("(none)");
    });

    it("does not count a scheduled event as a status change", () => {
        const scheduled = { ...written[0], status: "SCHEDULE" };
        expect(historyFromEvents([...written, scheduled], AMR)).toEqual(historyFromEvents(written, AMR));
    });
});

/** D-g: a stage the app does not know (a later program version) is ignored, never read as a country or WHO change. */
describe("events of a stage the app does not know", () => {
    const FUTURE_STAGE = "FutureStg01"; // the same synthetic id as the d2-reports test
    const written = toTrackedEntity(submission());
    const key = dataSubmissionKey(submission());
    const events = written.enrollments?.[0]?.events ?? [];
    const countryEvent = events.find(event => event.programStage === ids.countryStage);
    // Later than every known event, and carrying a country status: read as a country change it would become the status.
    const futureEvent = {
        ...countryEvent,
        programStage: FUTURE_STAGE,
        occurredAt: "2030-01-01T00:00:00.000",
        dataValues: [{ dataElement: ids.countryStatus, value: "REJECTED" }],
    };

    it("D-g1: changes neither the problem, the status nor the history", () => {
        expect(problemInEvents([...events, futureEvent])).toBeUndefined();
        expect(problemInKey(key, written.orgUnit, [...events, futureEvent])).toBeUndefined();
        expect(historyFromEvents([...events, futureEvent], AMR)).toEqual(historyFromEvents(events, AMR));
    });

    it("D-g1b: is ignored even with no readable date, or as the earliest or the only event", () => {
        const noDate = { ...futureEvent, occurredAt: "" };
        const earliest = { ...futureEvent, occurredAt: "1990-01-01T00:00:00.000" };
        expect(problemInEvents([...events, noDate])).toBeUndefined();
        expect(historyFromEvents([...events, noDate], AMR)).toEqual(historyFromEvents(events, AMR));
        expect(historyFromEvents([earliest, ...events], AMR)).toEqual(historyFromEvents(events, AMR));
        expect(problemInEvents([futureEvent])).toBeUndefined();
        expect(historyFromEvents([futureEvent], AMR)).toEqual([]);
    });

    it("D-g2: an event with no stage is still a problem, beside an unknown-stage event", () => {
        const noStage = { ...countryEvent, programStage: undefined };
        expect(problemInEvents([...events, futureEvent, noStage])).toContain("(none)");
    });

    it("D-g4: the known events decide the same status and history, in any order", () => {
        const expected = historyFromEvents(events, AMR);
        expect(historyFromEvents([futureEvent, ...events], AMR)).toEqual(expected);
        expect(historyFromEvents([...events.slice(0, 1), futureEvent, ...events.slice(1)], AMR)).toEqual(expected);
        expect(_.last(historyFromEvents([...events, futureEvent], AMR))?.to).not.toBe("REJECTED");
    });

    it("D-g5: a known-stage key problem is still named beside an unknown-stage event", () => {
        const edited = `${AMR}|VPesUmegQpP|2023`;
        expect(problemInKey(edited, written.orgUnit, [...events, futureEvent])).toContain("WHO decision");
    });
});

describe("nextChangedAt", () => {
    const now = new Date("2026-11-12T10:00:00.000Z");

    it("uses the current time when it is after the latest change", () => {
        expect(nextChangedAt([{ changedAt: "2026-11-12T09:00:00.000Z" }], now)).toBe(now.toISOString());
    });

    it("stays after the latest change when the clock is behind it", () => {
        expect(nextChangedAt([{ changedAt: "2026-11-12T10:05:00.000Z" }], now)).toBe("2026-11-12T10:05:00.001Z");
    });
});

describe("problemInKey: a key a country can edit is checked against what it cannot", () => {
    const written = toTrackedEntity(submission());
    const key = dataSubmissionKey(submission());
    const events = written.enrollments?.[0]?.events ?? [];
    const whoEvent = events.find(event => event.programStage === whoStageByModule.get(AMR));
    const countryEvent = events.find(event => event.programStage === ids.countryStage);
    const withValue = (event: typeof countryEvent, dataElement: string, value?: string) => ({
        ...event,
        dataValues: (event?.dataValues ?? [])
            .filter(dataValue => dataValue.dataElement !== dataElement)
            .concat(value === undefined ? [] : [{ dataElement, value }]),
    });

    it("finds nothing in a submission as the app and the migration write it", () => {
        expect(problemInKey(key, written.orgUnit, events)).toBeUndefined();
    });

    it("names a key that points at another org unit than the one the entity is registered in", () => {
        expect(problemInKey(key, "otherOrgUnit", events)).toMatch(
            /names org unit VPesUmegQpP.*registered in otherOrgUnit/
        );
        expect(problemInKey(key, undefined, events)).toMatch(/registered in \(none\)/);
    });

    it("names a WHO decision made on another key, or on none", () => {
        const edited = `${AMR}|VPesUmegQpP|2023`;
        expect(problemInKey(edited, written.orgUnit, events)).toContain(
            `WHO decision of 2023-11-01T08:00:00.000 was made on ${AMR}|VPesUmegQpP|2022, not on its key ${edited}`
        );
        const withoutKey = events.map(event => (event === whoEvent ? withValue(event, ids.decidedKey) : event));
        expect(problemInKey(key, written.orgUnit, withoutKey)).toMatch(/was made on no key/);
    });

    it("names a country-stage change to a status only WHO can set", () => {
        const approvedByCountry = {
            ...withValue(countryEvent, ids.countryStatus, "APPROVED"),
            occurredAt: "2026-01-01T00:00:00.000",
        };
        expect(problemInKey(key, written.orgUnit, [...events, approvedByCountry])).toMatch(
            /country-stage change of 2026-01-01T00:00:00.000 sets APPROVED/
        );
    });

    it("leaves out events that are not status changes (not COMPLETED)", () => {
        const scheduled = { ...withValue(whoEvent, ids.decidedKey, "another|key|2000"), status: "SCHEDULE" };
        expect(problemInKey(key, written.orgUnit, [...events, scheduled])).toBeUndefined();
    });
});

describe("problemInStatusChain: deleted and conflicting status changes (MF-10)", () => {
    const OU = "VPesUmegQpP";
    const FUTURE_STAGE = "FutureStg01";
    /** DHIS2's own clock (createdAt, updatedAt), as the tracker API returns it: no zone. Never compared with occurredAt. */
    const server = (second: number) => `2026-12-01T10:00:${String(second).padStart(2, "0")}.000`;
    const change = (
        to: StatusHistoryType["to"],
        minute: number,
        from?: StatusHistoryType["from"]
    ): StatusHistoryType => ({
        to,
        ...(from ? { from } : {}),
        changedAt: `2026-12-01T09:${String(minute).padStart(2, "0")}:00.000Z`,
    });
    /** One stored event: the app's own event for the change, plus what DHIS2 adds. */
    const stored = (item: StatusHistoryType, created: number, extra: Partial<StoredStageEvent> = {}) =>
        ({
            ...toStageEvent(submission(), item),
            createdAt: server(created),
            updatedAt: server(created),
            updatedBy: { username: "country_a" },
            deleted: false,
            ...extra,
        } as StoredStageEvent);
    const deleted = (event: StoredStageEvent, at: number, by = "country_a"): StoredStageEvent => ({
        ...event,
        deleted: true,
        updatedAt: server(at),
        updatedBy: { username: by },
    });

    const e1 = stored(change("NOT_COMPLETED", 0), 1);
    const e2 = stored(change("COMPLETE", 10, "NOT_COMPLETED"), 2);
    const e3 = stored(change("PENDING_APPROVAL", 20, "COMPLETE"), 3);
    const e4 = stored(change("APPROVED", 30, "PENDING_APPROVAL"), 4);

    it("finds nothing in a normal chain, with or without the times DHIS2 adds", () => {
        const events = toTrackedEntity(submission()).enrollments?.[0]?.events ?? [];
        expect(problemInStatusChain(AMR, OU, events)).toBeUndefined();
        expect(problemInStatusChain(AMR, OU, [e1, e2, e3, e4])).toBeUndefined();
        expect(_.last(historyFromEvents([e1, e2, e3, e4], AMR))?.to).toBe("APPROVED");
        expect(problemInStatusChain(AMR, OU, [])).toBeUndefined();
    });

    it("blocks when the latest status was deleted, and names it by what DHIS2 recorded", () => {
        const events = [e1, e2, deleted(e3, 5, "country_b")];
        const problem = problemInStatusChain(AMR, OU, events);
        expect(problem).toContain("PENDING_APPROVAL");
        expect(problem).toContain(server(3));
        expect(problem).toContain(server(5));
        expect(problem).toContain("country_b");
        expect(problem).not.toMatch(/deletedAt|deleted at|deletion time/i);
        expect(historyFromEvents(events, AMR).map(item => item.to)).toEqual(["NOT_COMPLETED", "COMPLETE"]);
    });

    it("blocks when the only status was deleted: no live status is left", () => {
        const events = [deleted(e1, 5)];
        expect(problemInStatusChain(AMR, OU, events)).toMatch(/no status change is left/);
        expect(historyFromEvents(events, AMR)).toEqual([]);
    });

    it("blocks when the first of several statuses was deleted, or an older one", () => {
        expect(problemInStatusChain(AMR, OU, [deleted(e1, 5), e2, e3])).toMatch(/deleted/);
        expect(problemInStatusChain(AMR, OU, [e1, deleted(e2, 5), e3])).toMatch(/deleted/);
    });

    it("blocks a rolled-back APPROVED: a later country change that was deleted", () => {
        const reopened = stored(change("NOT_COMPLETED", 40, "APPROVED"), 5);
        expect(problemInStatusChain(AMR, OU, [e1, e2, e3, e4, deleted(reopened, 6)])).toMatch(/deleted/);
    });

    it("trusts the history again once a status change was added after the deletion", () => {
        const repair = stored(change("COMPLETE", 50, "COMPLETE"), 7);
        expect(problemInStatusChain(AMR, OU, [e1, e2, deleted(e3, 6), repair])).toBeUndefined();
        const updateRequest = stored(change("PENDING_UPDATE_APPROVAL", 50, "APPROVED"), 8);
        expect(
            problemInStatusChain(AMR, OU, [
                e1,
                e2,
                e3,
                e4,
                deleted(stored(change("NOT_COMPLETED", 40, "APPROVED"), 5), 6),
                updateRequest,
            ])
        ).toBeUndefined();
    });

    it("counts a deleted event that was no longer COMPLETED as a deletion too", () => {
        expect(problemInStatusChain(AMR, OU, [e1, e2, deleted({ ...e3, status: "ACTIVE" }, 5)])).toMatch(/deleted/);
    });

    it("blocks a relevant event that is not COMPLETED", () => {
        const problem = problemInStatusChain(AMR, OU, [e1, e2, { ...e3, status: "ACTIVE" }]);
        expect(problem).toMatch(/ACTIVE/);
        expect(problem).toMatch(/not COMPLETED/);
    });

    it("blocks a latest change that does not follow on from the one before it", () => {
        const skipped = stored(change("PENDING_APPROVAL", 20, "NOT_COMPLETED"), 3);
        expect(problemInStatusChain(AMR, OU, [e1, e2, skipped])).toMatch(/follows NOT_COMPLETED.*COMPLETE/);
        const noPrevious = stored(change("PENDING_APPROVAL", 20), 3);
        expect(problemInStatusChain(AMR, OU, [e1, e2, noPrevious])).toMatch(/follows nothing.*COMPLETE/);
        const rollback = stored(change("NOT_COMPLETED", 40, "PENDING_APPROVAL"), 5);
        expect(problemInStatusChain(AMR, OU, [e1, e2, e3, e4, rollback])).toMatch(/follows PENDING_APPROVAL.*APPROVED/);
    });

    it("leaves the first change free of a previous status, and an update request after APPROVED accepted", () => {
        expect(problemInStatusChain(AMR, OU, [e1])).toBeUndefined();
        const updateRequest = stored(change("PENDING_UPDATE_APPROVAL", 40, "APPROVED"), 5);
        expect(problemInStatusChain(AMR, OU, [e1, e2, e3, e4, updateRequest])).toBeUndefined();
    });

    /**
     * Rule 6 (a country change back to edit mode after the submission was sent to WHO), on the six-stage base: "a WHO
     * decision" is a decision in the submission's own module stage. THE CASE TABLE BELOW IS THE SAME TEXT AS IN d2-reports
     * (`submissionsProgram.spec.ts`, "rule 6"): change both together. A step is [who wrote it, status, status before it];
     * WHO_OTHER is a decision in another module's stage, WHO_OLD one in the closed first stage.
     */
    describe("rule 6: a country change back to edit mode after a lock", () => {
        type Who = "COUNTRY" | "WHO" | "WHO_OTHER" | "WHO_OLD";
        type Step = [Who, StatusHistoryType["to"], StatusHistoryType["from"]];
        const sent: Step[] = [
            ["COUNTRY", "NOT_COMPLETED", undefined],
            ["COUNTRY", "COMPLETE", "NOT_COMPLETED"],
            ["COUNTRY", "PENDING_APPROVAL", "COMPLETE"],
        ];
        const approved: Step = ["WHO", "APPROVED", "PENDING_APPROVAL"];
        const allowed: [string, Step[]][] = [
            ["WHO approves", [...sent, approved]],
            [
                "WHO rejects, the country resubmits",
                [
                    ...sent,
                    ["WHO", "REJECTED", "PENDING_APPROVAL"],
                    ["COUNTRY", "COMPLETE", "REJECTED"],
                    ["COUNTRY", "PENDING_APPROVAL", "COMPLETE"],
                ],
            ],
            [
                "WHO reopens (PENDING_APPROVAL to NOT_COMPLETED), the country edits and resubmits",
                [
                    ...sent,
                    ["WHO", "NOT_COMPLETED", "PENDING_APPROVAL"],
                    ["COUNTRY", "COMPLETE", "NOT_COMPLETED"],
                    ["COUNTRY", "PENDING_APPROVAL", "COMPLETE"],
                ],
            ],
            [
                "WHO reopens an APPROVED submission (operator reset), the country edits",
                [...sent, approved, ["WHO", "NOT_COMPLETED", "APPROVED"], ["COUNTRY", "COMPLETE", "NOT_COMPLETED"]],
            ],
            [
                "update request after APPROVED (locked to locked), accepted, edited, resubmitted, approved again",
                [
                    ...sent,
                    approved,
                    ["COUNTRY", "PENDING_UPDATE_APPROVAL", "APPROVED"],
                    ["WHO", "UPDATE_REQUEST_ACCEPTED", "PENDING_UPDATE_APPROVAL"],
                    ["COUNTRY", "COMPLETE", "UPDATE_REQUEST_ACCEPTED"],
                    ["COUNTRY", "PENDING_APPROVAL", "COMPLETE"],
                    ["WHO", "APPROVED", "PENDING_APPROVAL"],
                ],
            ],
            [
                "a WHO decision in the module's own stage after a country return clears it (the repair)",
                [...sent, approved, ["COUNTRY", "COMPLETE", "APPROVED"], ["WHO", "APPROVED", "COMPLETE"]],
            ],
            [
                "update request still pending after APPROVED",
                [...sent, approved, ["COUNTRY", "PENDING_UPDATE_APPROVAL", "APPROVED"]],
            ],
        ];
        const blocked: [string, Step[], RegExp][] = [
            [
                "country COMPLETE after APPROVED",
                [...sent, approved, ["COUNTRY", "COMPLETE", "APPROVED"]],
                /from APPROVED back to COMPLETE: only a WHO decision re-opens/,
            ],
            [
                "country NOT_COMPLETED after APPROVED (forced onto the country stage)",
                [...sent, approved, ["COUNTRY", "NOT_COMPLETED", "APPROVED"]],
                /from APPROVED back to NOT_COMPLETED/,
            ],
            [
                "country COMPLETE after PENDING_APPROVAL, with no WHO decision at all",
                [...sent, ["COUNTRY", "COMPLETE", "PENDING_APPROVAL"]],
                /from PENDING_APPROVAL back to COMPLETE/,
            ],
            [
                "hidden under a later edit-mode change that follows on",
                [...sent, approved, ["COUNTRY", "COMPLETE", "APPROVED"], ["COUNTRY", "NOT_COMPLETED", "COMPLETE"]],
                /from APPROVED back to COMPLETE/,
            ],
            [
                "a decision in ANOTHER module's stage does not clear it",
                [...sent, approved, ["COUNTRY", "COMPLETE", "APPROVED"], ["WHO_OTHER", "APPROVED", "COMPLETE"]],
                /from APPROVED back to COMPLETE/,
            ],
            [
                "a decision in the closed FIRST stage does not clear it",
                [...sent, approved, ["COUNTRY", "COMPLETE", "APPROVED"], ["WHO_OLD", "APPROVED", "COMPLETE"]],
                /from APPROVED back to COMPLETE/,
            ],
            [
                "decisions only in other stages: the submission was never decided by its own module's WHO",
                [...sent, ["WHO_OTHER", "APPROVED", "PENDING_APPROVAL"], ["COUNTRY", "COMPLETE", "PENDING_APPROVAL"]],
                /from PENDING_APPROVAL back to COMPLETE/,
            ],
        ];

        /** Events as the program holds them. A decision in another stage is created FIRST, so only rule 6 can block it. */
        const AMC_STAGE = whoStageOfModule("BVnik5xiXGJ") as string;
        const build = (steps: Step[]): StoredStageEvent[] =>
            steps.map(([who, to, from], index) => {
                const item = change(to, 10 + index, from);
                if (who === "WHO") return stored(item, 1 + index);
                if (who === "COUNTRY")
                    return stored(item, 1 + index, {
                        programStage: ids.countryStage,
                        dataValues: [
                            { dataElement: ids.countryStatus, value: to },
                            ...(from ? [{ dataElement: ids.previousStatus, value: from }] : []),
                        ],
                    });
                return stored(item, 1, { programStage: who === "WHO_OLD" ? ids.legacyWhoStage : AMC_STAGE });
            });

        it.each(allowed)("keeps open: %s", (_name, steps) => {
            expect(problemInStatusChain(AMR, OU, build(steps))).toBeUndefined();
        });

        it.each(blocked)("blocks: %s", (_name, steps, message) => {
            expect(problemInStatusChain(AMR, OU, build(steps))).toMatch(message);
        });

        it("fails closed for a module with no WHO stage: no decision is its own, so any return from a lock blocks", () => {
            const return_ = build([...sent, ["COUNTRY", "COMPLETE", "PENDING_APPROVAL"]]);
            expect(problemInStatusChain("ModuleNoStage", OU, return_)).toMatch(
                /from PENDING_APPROVAL back to COMPLETE/
            );
            // A decision in a real module's stage is not a decision of this one either: still blocked, never cleared.
            const decided = build([...sent, approved, ["COUNTRY", "COMPLETE", "APPROVED"]]);
            expect(problemInStatusChain("ModuleNoStage", OU, decided)).toBeDefined();
            expect(problemInStatusChain(AMR, OU, decided)).toMatch(/from APPROVED back to COMPLETE/);
        });
    });

    it("blocks two newest changes with the same time, whatever the order they come in", () => {
        const tie = stored({ ...change("COMPLETE", 10, "COMPLETE"), changedAt: e2.occurredAt + "Z" }, 3);
        expect(problemInStatusChain(AMR, OU, [e1, e2, tie])).toMatch(/same time/);
        expect(problemInStatusChain(AMR, OU, [tie, e2, e1])).toMatch(/same time/);
    });

    it("blocks an event that belongs to another org unit, live or deleted", () => {
        const foreign = { ...e3, orgUnit: "OtherOrgUnit" };
        expect(problemInStatusChain(AMR, OU, [e1, e2, foreign])).toMatch(/OtherOrgUnit/);
        expect(problemInStatusChain(AMR, OU, [e1, e2, e3, deleted({ ...e4, orgUnit: "OtherOrgUnit" }, 5)])).toMatch(
            /OtherOrgUnit/
        );
    });

    describe("an event of a stage the app does not know", () => {
        const future = (extra: Partial<StoredStageEvent> = {}): StoredStageEvent => ({
            ...e3,
            event: "futureEvt01",
            programStage: FUTURE_STAGE,
            status: "ACTIVE",
            orgUnit: "OtherOrgUnit",
            occurredAt: "2026-12-01T09:59:00.000",
            ...extra,
        });

        it("is ignored, even with another org unit, not COMPLETED and a later time", () => {
            expect(problemInStatusChain(AMR, OU, [e1, e2, future()])).toBeUndefined();
            expect(historyFromEvents([e1, e2, future()], AMR).map(item => item.to)).toEqual([
                "NOT_COMPLETED",
                "COMPLETE",
            ]);
        });

        it("does not quarantine when it was deleted after the latest status", () => {
            expect(problemInStatusChain(AMR, OU, [e1, e2, deleted(future(), 9)])).toBeUndefined();
            expect(problemInStatusChain(AMR, OU, [deleted(future(), 9)])).toBeUndefined();
        });

        it("still lets a deleted known-stage event block beside it", () => {
            expect(problemInStatusChain(AMR, OU, [e1, e2, deleted(e3, 6), future()])).toMatch(/deleted/);
        });
    });

    it("keeps problemInEvents and problemInKey on live events only: a deleted event is not a status", () => {
        const badDate = deleted({ ...e3, occurredAt: "not a date" }, 6);
        expect(problemInEvents([e1, e2, badDate])).toBeUndefined();
        const otherKey = deleted(
            {
                ...e4,
                dataValues: [
                    { dataElement: ids.whoDecision, value: "APPROVED" },
                    { dataElement: ids.decidedKey, value: "x|y|z" },
                ],
            },
            6
        );
        expect(problemInKey(dataSubmissionKey(submission()), OU, [e1, e2, e3, otherKey])).toBeUndefined();
        expect(problemInEvents([e1, { ...e3, occurredAt: "not a date" }])).toMatch(/cannot be read/);
    });
});

describe("one WHO decision stage per module", () => {
    const AMC = "BVnik5xiXGJ";
    const INDIVIDUAL = "IVnpk5xiXGG";
    const FUNGAL = "FVnpk6xiXGG";
    const decision = { from: "PENDING_APPROVAL", to: "APPROVED", changedAt: "2026-12-01T09:00:00.000Z" } as const;
    const pending = (module: string): GlassDataSubmission =>
        submission({
            module,
            status: "PENDING_APPROVAL",
            statusHistory: [{ to: "PENDING_APPROVAL", changedAt: "2026-11-01T09:00:00.000Z" }],
        });

    it("pins the stage of each module: five modules, five different stages, none the closed first stage", () => {
        expect([...whoStageByModule.entries()]).toEqual([
            [AMC, "OHpvQmaluW3"],
            [INDIVIDUAL, "eI4Y89NtWt0"],
            [AMR, "lrkLriJmIow"],
            [FUNGAL, "A00E708ppHQ"],
            ["CVVp44xiXGJ", "GAXFLwDlJCc"],
        ]);
        const stages = [...whoStageByModule.values()];
        expect(new Set(stages).size).toBe(stages.length);
        expect(stages).not.toContain(ids.legacyWhoStage);
    });

    it("knows the stage reserved for EAR as a WHO stage though no module maps to it: a decision there is wrong-stage, not unknown", () => {
        expect(isWhoStage(RESERVED_EAR_WHO_STAGE)).toBe(true);
        expect([...whoStageByModule.values()]).not.toContain(RESERVED_EAR_WHO_STAGE);
        const inEarStage = { event: "e1", programStage: RESERVED_EAR_WHO_STAGE };
        expect(findWrongStageDecisions([inEarStage], AMC)).toEqual([inEarStage]);
    });

    it("lists the live decisions of a stage that is not the module's: the closed stage, another module's, never its own or a deleted one", () => {
        const own = { event: "own", programStage: whoStageOfModule(AMC) };
        const other = { event: "other", programStage: whoStageOfModule(INDIVIDUAL) };
        const legacy = { event: "legacy", programStage: ids.legacyWhoStage };
        const deleted = { event: "gone", programStage: ids.legacyWhoStage, deleted: true };
        const country = { event: "country", programStage: ids.countryStage };

        expect(findWrongStageDecisions([own, other, legacy, deleted, country], AMC).map(item => item.event)).toEqual([
            "other",
            "legacy",
        ]);
        // A module with no stage has none of its own: every WHO-stage decision is wrong for it.
        expect(findWrongStageDecisions([own, legacy], "moduleWithoutStage").map(item => item.event)).toEqual([
            "own",
            "legacy",
        ]);
    });

    it("has no stage for an unknown module, no module, or a name that is an object property", () => {
        expect(whoStageOfModule("unknownModule")).toBeUndefined();
        expect(whoStageOfModule(undefined)).toBeUndefined();
        expect(whoStageOfModule("__proto__")).toBeUndefined();
        expect(whoStageOfModule("constructor")).toBeUndefined();
    });

    it("writes a decision to the stage of the submission's module, by module and not by code path", () => {
        expect(toStageEvent(pending(AMC), decision).programStage).toBe(whoStageOfModule(AMC));
        expect(toStageEvent(pending(INDIVIDUAL), decision).programStage).toBe(whoStageOfModule(INDIVIDUAL));
        expect(toStageEvent(pending(FUNGAL), decision).programStage).toBe(whoStageOfModule(FUNGAL));
        expect(whoStageOfModule(INDIVIDUAL)).not.toBe(whoStageOfModule(FUNGAL));
    });

    it("keeps a country change on the country stage for every module, even one with no WHO stage", () => {
        const country = { from: "COMPLETE", to: "PENDING_APPROVAL", changedAt: "2026-12-01T09:00:00.000Z" } as const;
        for (const module of [AMC, INDIVIDUAL, "moduleWithoutStage"])
            expect(toStageEvent(pending(module), country).programStage).toBe(ids.countryStage);
    });

    it("refuses to write a decision for a module with no stage, rather than choosing another module's", () => {
        expect(() => toStageEvent(pending("moduleWithoutStage"), decision)).toThrow(/has no WHO decision stage/);
    });

    it("stops the migration on a stored decision for a module with no stage, and on nothing else", () => {
        const decided = submission({ module: "moduleWithoutStage", status: "APPROVED" });
        const problems = findDataSubmissionProblems([decided], new Set(["moduleWithoutStage"]));
        expect(problems.some(problem => /WHO decision but its module has no WHO decision stage/.test(problem))).toBe(
            true
        );

        const countryOnly = submission({
            module: "moduleWithoutStage",
            status: "PENDING_APPROVAL",
            statusHistory: [
                { to: "NOT_COMPLETED", changedAt: "2023-06-21T10:17:00.350Z" },
                { from: "NOT_COMPLETED", to: "PENDING_APPROVAL", changedAt: "2023-10-25T13:00:16.522Z" },
            ],
        });
        expect(findDataSubmissionProblems([countryOnly], new Set(["moduleWithoutStage"]))).toEqual([]);
    });

    it("maps each module's stored history to its own stage and reads it back the same (the migration check)", () => {
        for (const module of [AMC, INDIVIDUAL, FUNGAL, AMR]) {
            const source = submission({ module });
            const events = toTrackedEntity(source).enrollments[0]?.events ?? [];
            const whoEvents = events.filter(event => event.programStage !== ids.countryStage);
            expect(whoEvents.length).toBeGreaterThan(0);
            expect(whoEvents.every(event => event.programStage === whoStageOfModule(module))).toBe(true);
            expect(findHistoryDifference(source.statusHistory, historyFromEvents(events, module))).toBeUndefined();
        }
    });

    describe("a decision in a stage that is not the module's", () => {
        const OU = "VPesUmegQpP";
        const key = (module: string) => `${module}|${OU}|2022`;
        const server = (minute: number) => `2026-12-01T10:${String(minute).padStart(2, "0")}:00.000`;
        const stored = (module: string, to: StatusHistoryType["to"], from: StatusHistoryType["from"], minute: number) =>
            ({
                ...toStageEvent(submission({ module }), {
                    from,
                    to,
                    changedAt: `2026-12-01T09:${String(minute).padStart(2, "0")}:00.000Z`,
                }),
                orgUnit: OU,
                createdAt: server(minute),
                updatedAt: server(minute),
                deleted: false,
            } as StoredStageEvent);
        const submitted = (module: string) => stored(module, "PENDING_APPROVAL", "COMPLETE", 1);
        const inStage = (event: StoredStageEvent, programStage: string): StoredStageEvent => ({
            ...event,
            programStage,
        });

        it("is not a status change: the history ignores it", () => {
            const approved = stored(AMC, "APPROVED", "PENDING_APPROVAL", 2);
            const events = [submitted(AMC), approved];
            expect(historyFromEvents(events, AMC).map(item => item.to)).toEqual(["PENDING_APPROVAL", "APPROVED"]);

            for (const wrong of [whoStageOfModule(INDIVIDUAL), ids.legacyWhoStage] as string[])
                expect(historyFromEvents([submitted(AMC), inStage(approved, wrong)], AMC).map(item => item.to)).toEqual(
                    ["PENDING_APPROVAL"]
                );
            // A module with no stage counts no decision at all, even in a real module's stage.
            const noStage = [submitted("moduleWithoutStage"), inStage(approved, whoStageOfModule(AMC) as string)];
            expect(historyFromEvents(noStage, "moduleWithoutStage").map(item => item.to)).toEqual(["PENDING_APPROVAL"]);
        });

        it("blocks the submission while it is the latest word, naming the stage", () => {
            const approved = inStage(
                stored(AMC, "APPROVED", "PENDING_APPROVAL", 2),
                whoStageOfModule(INDIVIDUAL) as string
            );
            const problem = problemInStatusChain(AMC, OU, [submitted(AMC), approved]);
            expect(problem).toMatch(/does not count/);
            expect(problem).toContain(whoStageOfModule(INDIVIDUAL));
            expect(problem).toMatch(/appended after it in the right stage/);
        });

        it("is blocked for the closed first stage, and when it is the only event", () => {
            const approved = stored(AMC, "APPROVED", "PENDING_APPROVAL", 2);
            expect(problemInStatusChain(AMC, OU, [submitted(AMC), inStage(approved, ids.legacyWhoStage)])).toMatch(
                /does not count/
            );
            expect(problemInStatusChain(AMC, OU, [inStage(approved, ids.legacyWhoStage)])).toMatch(
                /no status change is left.*does not count/
            );
        });

        it("is cleared only by a change added after it on the server clock, and never counts", () => {
            const wrong = inStage(stored(AMC, "APPROVED", "PENDING_APPROVAL", 2), ids.legacyWhoStage);
            const later = stored(AMC, "REJECTED", "PENDING_APPROVAL", 3);
            expect(problemInStatusChain(AMC, OU, [submitted(AMC), wrong, later])).toBeUndefined();
            expect(historyFromEvents([submitted(AMC), wrong, later], AMC).map(item => item.to)).toEqual([
                "PENDING_APPROVAL",
                "REJECTED",
            ]);
            // Older on the server clock than the change that counts: nothing to clear.
            const older = { ...wrong, createdAt: server(0), updatedAt: server(0) };
            expect(problemInStatusChain(AMC, OU, [submitted(AMC), older])).toBeUndefined();
            // A server time that is missing cannot be placed: blocked.
            const unplaced = { ...wrong, createdAt: undefined };
            expect(problemInStatusChain(AMC, OU, [submitted(AMC), unplaced])).toMatch(/does not count/);
        });

        it("is not a deleted change: deleting a wrong-stage decision changes nothing", () => {
            const wrong = {
                ...inStage(stored(AMC, "APPROVED", "PENDING_APPROVAL", 2), ids.legacyWhoStage),
                deleted: true,
            };
            expect(problemInStatusChain(AMC, OU, [submitted(AMC), wrong])).toBeUndefined();
        });

        it("does not make the key suspect: only the decisions of the module's own stage are held to the key", () => {
            const approved = stored(AMC, "APPROVED", "PENDING_APPROVAL", 2);
            const elsewhere = {
                ...inStage(approved, whoStageOfModule(INDIVIDUAL) as string),
                dataValues: approved.dataValues?.map(value =>
                    value.dataElement === ids.decidedKey ? { ...value, value: key(INDIVIDUAL) } : value
                ),
            };
            expect(problemInKey(key(AMC), OU, [submitted(AMC), elsewhere])).toBeUndefined();
            // The same mismatch in the module's own stage still makes the key suspect.
            const own = { ...approved, dataValues: elsewhere.dataValues };
            expect(problemInKey(key(AMC), OU, [submitted(AMC), own])).toMatch(/was made on/);
        });
    });
});
