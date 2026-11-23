import {
    dataSubmissionKey,
    dataSubmissionsProgramIds as ids,
    findDataSubmissionProblems,
    findHistoryDifference,
    historyFromEvents,
    nextChangedAt,
    problemInEvents,
    problemInKey,
    stageOfStatusChange,
    toTrackedEntity,
} from "../dataSubmissionsProgram";
import { GlassDataSubmission } from "../../../../domain/entities/GlassDataSubmission";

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

    it("names an event without a valid date or of another stage instead of throwing", () => {
        expect(problemInEvents(written)).toBeUndefined();
        expect(problemInEvents([...written, { ...written[0], occurredAt: "" }])).toContain("cannot be read");
        expect(problemInEvents([...written, { ...written[0], programStage: "otherStage1" }])).toContain("otherStage1");
    });

    it("does not count a scheduled event as a status change", () => {
        const scheduled = { ...written[0], status: "SCHEDULE" };
        expect(historyFromEvents([...written, scheduled])).toEqual(historyFromEvents(written));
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
