import { dataSubmissionsProgramIds as ids, StoredStageEvent } from "../dataSubmissionsProgram";
import { classifyPostFailure, verifyStoredEntity, verifyStoredStatusEvent } from "../submissionReconciliation";

const expected = { id: "Uabcdefghij", orgUnit: "ou1", key: "AMC|ou1|2024" };

const countryEvent = {
    programStage: ids.countryStage,
    occurredAt: "2024-01-01T00:00:00.000",
    status: "COMPLETED",
    dataValues: [{ dataElement: ids.countryStatus, value: "NOT_COMPLETED" }],
};

const goodEntity = () => ({
    trackedEntity: expected.id,
    trackedEntityType: ids.trackedEntityType,
    orgUnit: "ou1",
    attributes: [{ attribute: ids.keyAttribute, value: expected.key }],
    enrollments: [{ enrollment: "enr1", program: ids.program, orgUnit: "ou1", events: [countryEvent] }],
});

describe("verifyStoredEntity", () => {
    it("is SAVED when id, type, org unit, key, one enrolment and a first country event all match", () => {
        expect(verifyStoredEntity(goodEntity(), expected)).toEqual({ result: "SAVED" });
    });

    it("is NOT_SAVED when the re-read found nothing", () => {
        expect(verifyStoredEntity(undefined, expected)).toEqual({ result: "NOT_SAVED", reason: expect.any(String) });
    });

    it.each([
        ["another tracked entity id", (e: any) => (e.trackedEntity = "other")],
        ["another tracked entity type", (e: any) => (e.trackedEntityType = "otherType")],
        ["another org unit", (e: any) => (e.orgUnit = "ou2")],
        ["another key", (e: any) => (e.attributes[0].value = "AMC|ou1|1999")],
        ["no key", (e: any) => (e.attributes = [])],
        ["no enrolment in the program", (e: any) => (e.enrollments[0].program = "otherProgram")],
        ["two enrolments in the program", (e: any) => e.enrollments.push({ ...e.enrollments[0], enrollment: "enr2" })],
        ["an enrolment in another org unit", (e: any) => (e.enrollments[0].orgUnit = "ou2")],
        ["no event", (e: any) => (e.enrollments[0].events = [])],
        [
            "a first event that is not a country-stage event",
            (e: any) => (e.enrollments[0].events[0].programStage = "x"),
        ],
    ])("is COULD_NOT_VERIFY for %s", (_name, change) => {
        const entity = goodEntity();
        change(entity);

        expect(verifyStoredEntity(entity, expected)).toEqual({
            result: "COULD_NOT_VERIFY",
            reason: expect.any(String),
        });
    });
});

describe("classifyPostFailure", () => {
    const http = (status: number | undefined, codes: string[] = []) => ({
        message: "x",
        ...(status
            ? {
                  response: {
                      status,
                      data: { validationReport: { errorReports: codes.map(errorCode => ({ errorCode })) } },
                  },
              }
            : {}),
    });

    it("treats a 409 with an import report as a definite refusal and keeps the codes in order", () => {
        expect(classifyPostFailure(http(409, ["E1002", "E1064"]))).toEqual({
            kind: "refused",
            codes: ["E1002", "E1064"],
            message: "x",
        });
    });

    it.each([[500], [502], [503], [504], [408]])("treats HTTP %s as ambiguous, never as success", status => {
        expect(classifyPostFailure(http(status)).kind).toBe("ambiguous");
    });

    it("treats a lost response or timeout (no HTTP response) as ambiguous", () => {
        expect(classifyPostFailure(http(undefined)).kind).toBe("ambiguous");
        expect(classifyPostFailure({ code: "ECONNABORTED", message: "timeout of 5000ms exceeded" }).kind).toBe(
            "ambiguous"
        );
    });

    it("treats other 4xx as definite refusals", () => {
        expect(classifyPostFailure(http(403)).kind).toBe("refused");
        expect(classifyPostFailure(http(400)).kind).toBe("refused");
    });
});

describe("verifyStoredStatusEvent", () => {
    const sent = {
        programStage: ids.countryStage,
        orgUnit: "ou1",
        occurredAt: "2024-02-01T10:00:00.000",
        dataValues: [
            { dataElement: ids.countryStatus, value: "PENDING_APPROVAL" },
            { dataElement: ids.previousStatus, value: "COMPLETE" },
        ],
    };
    const wanted = { id: expected.id, enrollment: "enr1", event: sent, eventsBefore: new Set(["ev0"]) };
    const stored = { ...sent, event: "ev1", status: "COMPLETED" };
    const entityWith = (events: object[], enrollment = "enr1") => ({
        trackedEntity: expected.id,
        enrollments: [{ enrollment, program: ids.program, orgUnit: "ou1", events: [{ event: "ev0" }, ...events] }],
    });

    it("is SAVED when a new event holds everything that was sent, whatever its time zone suffix", () => {
        expect(verifyStoredStatusEvent(entityWith([stored]), wanted).result).toBe("SAVED");
        expect(
            verifyStoredStatusEvent(entityWith([{ ...stored, occurredAt: "2024-02-01T10:00:00.000Z" }]), wanted)
        ).toEqual({ result: "SAVED" });
    });

    it("matches by content, so a new event the server returned without an id still counts", () => {
        expect(verifyStoredStatusEvent(entityWith([{ ...stored, event: undefined }]), wanted).result).toBe("SAVED");
    });

    it("is NOT_SAVED when no event besides the earlier ones exists", () => {
        expect(verifyStoredStatusEvent(entityWith([]), wanted).result).toBe("NOT_SAVED");
    });

    it.each([
        ["another status", { dataValues: [{ dataElement: ids.countryStatus, value: "APPROVED" }] }],
        ["another stage", { programStage: ids.legacyWhoStage }],
        ["another org unit", { orgUnit: "ou2" }],
        ["another date", { occurredAt: "2024-02-02T10:00:00.000" }],
        ["not completed", { status: "ACTIVE" }],
    ])("is COULD_NOT_VERIFY for a new event with %s", (_name, change) => {
        expect(verifyStoredStatusEvent(entityWith([{ ...stored, ...change }]), wanted).result).toBe("COULD_NOT_VERIFY");
    });

    it("is COULD_NOT_VERIFY when the entity is gone, is another one, or the enrolment changed", () => {
        expect(verifyStoredStatusEvent(undefined, wanted).result).toBe("COULD_NOT_VERIFY");
        expect(verifyStoredStatusEvent({ ...entityWith([stored]), trackedEntity: "other" }, wanted).result).toBe(
            "COULD_NOT_VERIFY"
        );
        expect(verifyStoredStatusEvent(entityWith([stored], "enr2"), wanted).result).toBe("COULD_NOT_VERIFY");
    });
});

describe("deleted events are not stored events (MF-10: the reads now return them, flagged deleted)", () => {
    it("verifyStoredEntity looks for the first country event among the live ones only", () => {
        // own copy: an earlier case in this file edits the shared countryEvent in place
        const live: StoredStageEvent = { ...countryEvent, programStage: ids.countryStage };
        const earlierWhoEvent = { ...live, programStage: ids.legacyWhoStage, occurredAt: "2023-01-01T00:00:00.000" };
        const withEvents = (events: StoredStageEvent[]) => {
            const entity = goodEntity();
            return { ...entity, enrollments: entity.enrollments.map(enrollment => ({ ...enrollment, events })) };
        };
        expect(verifyStoredEntity(withEvents([{ ...earlierWhoEvent, deleted: true }, live]), expected)).toEqual({
            result: "SAVED",
        });
        const entity = withEvents([{ ...live, deleted: true }]);
        expect(verifyStoredEntity(entity, expected).result).toBe("COULD_NOT_VERIFY");
    });

    it("verifyStoredStatusEvent does not take a deleted new event for the saved one", () => {
        const sent = {
            programStage: ids.countryStage,
            orgUnit: "ou1",
            occurredAt: "2024-02-01T10:00:00.000",
            dataValues: [{ dataElement: ids.countryStatus, value: "COMPLETE" }],
        };
        const entity = {
            trackedEntity: expected.id,
            enrollments: [
                {
                    enrollment: "enr1",
                    program: ids.program,
                    orgUnit: "ou1",
                    events: [{ event: "ev0" }, { ...sent, event: "ev1", status: "COMPLETED", deleted: true }],
                },
            ],
        };
        const wanted = { id: expected.id, enrollment: "enr1", event: sent, eventsBefore: new Set(["ev0"]) };
        expect(verifyStoredStatusEvent(entity, wanted).result).toBe("NOT_SAVED");
    });
});
