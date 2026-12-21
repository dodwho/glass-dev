import { D2Api } from "../../../types/d2-api";
import { AMC_MODULE_ID, AMR_INDIVIDUAL_MODULE_ID } from "../../../domain/entities/GlassMetadataReferences";
import {
    dataSubmissionsProgramIds as ids,
    RESERVED_EAR_WHO_STAGE,
    whoStageOfModule,
} from "../../../data/repositories/utils/dataSubmissionsProgram";
import { readProgram } from "../readSubmissionsProgram";

/** What the migration reads back before and after a write: every submission, and every decision in a stage that is not its module's. */
const event = (programStage: string, uid: string, value: string, key: string) => ({
    event: uid,
    programStage,
    occurredAt: "2026-03-01T10:00:00.000",
    status: "COMPLETED",
    dataValues:
        programStage === ids.countryStage
            ? [{ dataElement: ids.countryStatus, value }]
            : [
                  { dataElement: ids.whoDecision, value },
                  { dataElement: ids.decidedKey, value: key },
              ],
});

const entityOf = (id: string, key: string, events: ReturnType<typeof event>[]) => ({
    trackedEntity: id,
    attributes: [{ attribute: ids.keyAttribute, value: key }],
    enrollments: [{ program: ids.program, events }],
});

const apiReturning = (instances: unknown[]) =>
    ({
        tracker: { trackedEntities: { get: () => ({ getData: async () => ({ instances }), cancel: () => {} }) } },
    } as unknown as D2Api);

describe("readProgram: wrong-stage decisions are collected whole, never thrown on one at a time", () => {
    const amcKey = `${AMC_MODULE_ID}|ou1|2024`;
    const individualKey = `${AMR_INDIVIDUAL_MODULE_ID}|ou1|2024`;

    it("lists every stray decision of every submission with its event, stage and key, and still returns the submissions", async () => {
        const api = apiReturning([
            entityOf("te1", amcKey, [
                event(ids.countryStage, "e1", "PENDING_APPROVAL", amcKey),
                event(ids.legacyWhoStage, "e2", "APPROVED", amcKey),
            ]),
            entityOf("te2", individualKey, [
                event(ids.countryStage, "e3", "PENDING_APPROVAL", individualKey),
                event(whoStageOfModule(AMC_MODULE_ID) as string, "e4", "APPROVED", individualKey),
                event(RESERVED_EAR_WHO_STAGE, "e5", "REJECTED", individualKey),
            ]),
        ]);

        const { stored, strays } = await readProgram(api);

        expect(strays).toEqual([
            { trackedEntity: "te1", key: amcKey, event: "e2", stage: ids.legacyWhoStage },
            { trackedEntity: "te2", key: individualKey, event: "e4", stage: whoStageOfModule(AMC_MODULE_ID) },
            { trackedEntity: "te2", key: individualKey, event: "e5", stage: RESERVED_EAR_WHO_STAGE },
        ]);
        // The history is what counts: the stray decisions are not in it.
        expect(stored.get(amcKey)?.history.map(item => item.to)).toEqual(["PENDING_APPROVAL"]);
        expect(stored.get(individualKey)?.history.map(item => item.to)).toEqual(["PENDING_APPROVAL"]);
    });

    it("lists nothing when every decision is in its own module's stage", async () => {
        const api = apiReturning([
            entityOf("te1", amcKey, [
                event(ids.countryStage, "e1", "PENDING_APPROVAL", amcKey),
                event(whoStageOfModule(AMC_MODULE_ID) as string, "e2", "APPROVED", amcKey),
            ]),
        ]);

        const { stored, strays } = await readProgram(api);

        expect(strays).toEqual([]);
        expect(stored.get(amcKey)?.history.map(item => item.to)).toEqual(["PENDING_APPROVAL", "APPROVED"]);
    });

    it("an event with no stage still stops the read, as before", async () => {
        const broken = entityOf("te1", amcKey, [event(ids.countryStage, "e1", "COMPLETE", amcKey)]);
        (broken.enrollments[0]?.events[0] as { programStage?: string }).programStage = undefined;

        await expect(readProgram(apiReturning([broken]))).rejects.toThrow(/cannot be read/);
    });

    it("on DHIS2's attribute-rule 409 for ouMode=ALL, reads the descendants of the root org units and returns the same submissions", async () => {
        const calls: unknown[] = [];
        const refusal = Object.assign(new Error("x"), {
            response: { data: { message: "At least 1 attributes should be mentioned in the search criteria." } },
        });
        const api = {
            organisationUnits: undefined,
            models: {
                organisationUnits: {
                    get: () => ({ getData: async () => ({ objects: [{ id: "root1" }] }), cancel: () => {} }),
                },
            },
            tracker: {
                trackedEntities: {
                    get: (params: { ouMode: string }) => {
                        calls.push(params);
                        return {
                            getData: async () => {
                                if (params.ouMode === "ALL") throw refusal;
                                return { instances: [entityOf("te1", amcKey, [])] };
                            },
                            cancel: () => {},
                        };
                    },
                },
            },
        } as unknown as D2Api;
        const notes: string[] = [];

        const { stored } = await readProgram(api, line => notes.push(line));

        expect([...stored.keys()]).toEqual([amcKey]);
        expect(calls.map(call => (call as { ouMode: string }).ouMode)).toEqual(["ALL", "DESCENDANTS"]);
        expect(notes).toHaveLength(1);
    });
});
