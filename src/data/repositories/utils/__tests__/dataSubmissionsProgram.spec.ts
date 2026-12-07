import _ from "lodash";
import {
    dataSubmissionKey,
    dataSubmissionsProgramIds as ids,
    findDataSubmissionProblems,
    findHistoryDifference,
    historyFromEvents,
    nextChangedAt,
    problemInEvents,
    problemInKey,
    problemInStatusChain,
    StoredStageEvent,
    stageOfStatusChange,
    toStageEvent,
    toTrackedEntity,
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

        expect(stageOfStatusChange({ to: "NOT_COMPLETED" })).toBe("COUNTRY");
        expect(stageOfStatusChange({ from: "COMPLETE", to: "NOT_COMPLETED" })).toBe("COUNTRY");
        expect(stageOfStatusChange({ from: "APPROVED", to: "NOT_COMPLETED" })).toBe("COUNTRY");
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
        expect(approval?.programStage).toBe(ids.whoStage);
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
        const stored = historyFromEvents(events);
        expect(findHistoryDifference(submission().statusHistory, stored)).toBeUndefined();
        expect(stored[4]?.changedBy).toEqual({ id: "DFIVmLf8vNg", username: "burundi2" });
    });
});

describe("findHistoryDifference", () => {
    const source = submission().statusHistory;
    const stored = historyFromEvents(toTrackedEntity(submission()).enrollments[0]?.events ?? []);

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
        expect(historyFromEvents([...written, scheduled])).toEqual(historyFromEvents(written));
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
        expect(historyFromEvents([...events, futureEvent])).toEqual(historyFromEvents(events));
    });

    it("D-g1b: is ignored even with no readable date, or as the earliest or the only event", () => {
        const noDate = { ...futureEvent, occurredAt: "" };
        const earliest = { ...futureEvent, occurredAt: "1990-01-01T00:00:00.000" };
        expect(problemInEvents([...events, noDate])).toBeUndefined();
        expect(historyFromEvents([...events, noDate])).toEqual(historyFromEvents(events));
        expect(historyFromEvents([earliest, ...events])).toEqual(historyFromEvents(events));
        expect(problemInEvents([futureEvent])).toBeUndefined();
        expect(historyFromEvents([futureEvent])).toEqual([]);
    });

    it("D-g2: an event with no stage is still a problem, beside an unknown-stage event", () => {
        const noStage = { ...countryEvent, programStage: undefined };
        expect(problemInEvents([...events, futureEvent, noStage])).toContain("(none)");
    });

    it("D-g4: the known events decide the same status and history, in any order", () => {
        const expected = historyFromEvents(events);
        expect(historyFromEvents([futureEvent, ...events])).toEqual(expected);
        expect(historyFromEvents([...events.slice(0, 1), futureEvent, ...events.slice(1)])).toEqual(expected);
        expect(_.last(historyFromEvents([...events, futureEvent]))?.to).not.toBe("REJECTED");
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
    const whoEvent = events.find(event => event.programStage === ids.whoStage);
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
        expect(problemInStatusChain(OU, events)).toBeUndefined();
        expect(problemInStatusChain(OU, [e1, e2, e3, e4])).toBeUndefined();
        expect(_.last(historyFromEvents([e1, e2, e3, e4]))?.to).toBe("APPROVED");
        expect(problemInStatusChain(OU, [])).toBeUndefined();
    });

    it("blocks when the latest status was deleted, and names it by what DHIS2 recorded", () => {
        const events = [e1, e2, deleted(e3, 5, "country_b")];
        const problem = problemInStatusChain(OU, events);
        expect(problem).toContain("PENDING_APPROVAL");
        expect(problem).toContain(server(3));
        expect(problem).toContain(server(5));
        expect(problem).toContain("country_b");
        expect(problem).not.toMatch(/deletedAt|deleted at|deletion time/i);
        expect(historyFromEvents(events).map(item => item.to)).toEqual(["NOT_COMPLETED", "COMPLETE"]);
    });

    it("blocks when the only status was deleted: no live status is left", () => {
        const events = [deleted(e1, 5)];
        expect(problemInStatusChain(OU, events)).toMatch(/no status change is left/);
        expect(historyFromEvents(events)).toEqual([]);
    });

    it("blocks when the first of several statuses was deleted, or an older one", () => {
        expect(problemInStatusChain(OU, [deleted(e1, 5), e2, e3])).toMatch(/deleted/);
        expect(problemInStatusChain(OU, [e1, deleted(e2, 5), e3])).toMatch(/deleted/);
    });

    it("blocks a rolled-back APPROVED: a later country change that was deleted", () => {
        const reopened = stored(change("NOT_COMPLETED", 40, "APPROVED"), 5);
        expect(problemInStatusChain(OU, [e1, e2, e3, e4, deleted(reopened, 6)])).toMatch(/deleted/);
    });

    it("trusts the history again once a status change was added after the deletion", () => {
        const repair = stored(change("COMPLETE", 50, "COMPLETE"), 7);
        expect(problemInStatusChain(OU, [e1, e2, deleted(e3, 6), repair])).toBeUndefined();
        const w1 = stored(change("COMPLETE", 50, "APPROVED"), 8);
        expect(
            problemInStatusChain(OU, [
                e1,
                e2,
                e3,
                e4,
                deleted(stored(change("NOT_COMPLETED", 40, "APPROVED"), 5), 6),
                w1,
            ])
        ).toBeUndefined();
    });

    it("counts a deleted event that was no longer COMPLETED as a deletion too", () => {
        expect(problemInStatusChain(OU, [e1, e2, deleted({ ...e3, status: "ACTIVE" }, 5)])).toMatch(/deleted/);
    });

    it("blocks a relevant event that is not COMPLETED", () => {
        const problem = problemInStatusChain(OU, [e1, e2, { ...e3, status: "ACTIVE" }]);
        expect(problem).toMatch(/ACTIVE/);
        expect(problem).toMatch(/not COMPLETED/);
    });

    it("blocks a latest change that does not follow on from the one before it", () => {
        const skipped = stored(change("PENDING_APPROVAL", 20, "NOT_COMPLETED"), 3);
        expect(problemInStatusChain(OU, [e1, e2, skipped])).toMatch(/follows NOT_COMPLETED.*COMPLETE/);
        const noPrevious = stored(change("PENDING_APPROVAL", 20), 3);
        expect(problemInStatusChain(OU, [e1, e2, noPrevious])).toMatch(/follows nothing.*COMPLETE/);
        const rollback = stored(change("NOT_COMPLETED", 40, "PENDING_APPROVAL"), 5);
        expect(problemInStatusChain(OU, [e1, e2, e3, e4, rollback])).toMatch(/follows PENDING_APPROVAL.*APPROVED/);
    });

    it("leaves the first change free of a previous status, and a country change after APPROVED accepted (W1)", () => {
        expect(problemInStatusChain(OU, [e1])).toBeUndefined();
        const w1 = stored(change("COMPLETE", 40, "APPROVED"), 5);
        expect(problemInStatusChain(OU, [e1, e2, e3, e4, w1])).toBeUndefined();
    });

    it("blocks two newest changes with the same time, whatever the order they come in", () => {
        const tie = stored({ ...change("COMPLETE", 10, "COMPLETE"), changedAt: e2.occurredAt + "Z" }, 3);
        expect(problemInStatusChain(OU, [e1, e2, tie])).toMatch(/same time/);
        expect(problemInStatusChain(OU, [tie, e2, e1])).toMatch(/same time/);
    });

    it("blocks an event that belongs to another org unit, live or deleted", () => {
        const foreign = { ...e3, orgUnit: "OtherOrgUnit" };
        expect(problemInStatusChain(OU, [e1, e2, foreign])).toMatch(/OtherOrgUnit/);
        expect(problemInStatusChain(OU, [e1, e2, e3, deleted({ ...e4, orgUnit: "OtherOrgUnit" }, 5)])).toMatch(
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
            expect(problemInStatusChain(OU, [e1, e2, future()])).toBeUndefined();
            expect(historyFromEvents([e1, e2, future()]).map(item => item.to)).toEqual(["NOT_COMPLETED", "COMPLETE"]);
        });

        it("does not quarantine when it was deleted after the latest status", () => {
            expect(problemInStatusChain(OU, [e1, e2, deleted(future(), 9)])).toBeUndefined();
            expect(problemInStatusChain(OU, [deleted(future(), 9)])).toBeUndefined();
        });

        it("still lets a deleted known-stage event block beside it", () => {
            expect(problemInStatusChain(OU, [e1, e2, deleted(e3, 6), future()])).toMatch(/deleted/);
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
