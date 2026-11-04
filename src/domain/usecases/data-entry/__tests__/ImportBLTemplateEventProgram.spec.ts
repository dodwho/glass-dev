import { DataPackage } from "../../../entities/data-entry/DataPackage";
import { ImportBLTemplateEventProgram } from "../ImportBLTemplateEventProgram";
import { ProgramRuleValidationForBLEventProgram } from "../../program-rules-processing/ProgramRuleValidationForBLEventProgram";
import { afterEach, beforeEach, vi } from "vitest";
import { Future } from "../../../entities/Future";
import { EGASP_MIC_DATAELEMENTS, EGASP_PROGRAM_ID } from "../../../entities/GlassMetadataReferences";
import { TrackerEvent } from "../../../entities/TrackedEntityInstance";
import { CustomValidationForEventProgram } from "../egasp/CustomValidationForEventProgram";

/** Stands for a repository the mapping must not use. */
const unused = <T>(): T => ({} as T);

describe("ImportBLTemplateEventProgram.mapDataPackageToD2TrackerEvents", () => {
    const useCase = new ImportBLTemplateEventProgram(
        unused(),
        unused(),
        unused(),
        unused(),
        unused(),
        unused(),
        unused(),
        unused()
    );
    const entry = (group: string, value: string) => ({
        group,
        id: "UGA",
        dataForm: "program",
        orgUnit: "clinic",
        period: "2023-03-01",
        dataValues: [{ dataElement: "dataElementA", value }],
    });
    // Rows 7 and 8 of the sheet are empty, so the reader skipped them.
    const dataPackage: DataPackage = { type: "programs", dataEntries: [entry("6", "12"), entry("9", "34")] };

    it("keys each event by its row, not by column A, so rows sharing a value there stay separate events", () => {
        const events = useCase.mapDataPackageToD2TrackerEvents(dataPackage);

        expect(events.map(event => event.event)).toEqual(["6", "9"]);
    });

    it("reports a program-rule error on the event's own row (EGASP, AMC substance)", () => {
        const effect = { type: "SHOWERROR", message: "Not allowed", error: { message: "Not allowed", id: "e1" } };
        const eventEffects = useCase.mapDataPackageToD2TrackerEvents(dataPackage).map(event => ({
            program: { id: "program", programStages: [], programTrackedEntityAttributes: [] },
            event,
            events: [],
            orgUnit: {},
            effects: [effect],
        }));
        const validation = new ProgramRuleValidationForBLEventProgram(unused());

        const result = (validation as any).getActions(eventEffects, { dataElements: [] });

        expect(result.blockingErrors).toEqual([{ error: "Not allowed", count: 2, lines: [6, 9] }]);
    });
});

describe("ImportBLTemplateEventProgram.validateEvents: EGASP final MIC and alerts", () => {
    const { AZM } = EGASP_MIC_DATAELEMENTS;
    const useCase = new ImportBLTemplateEventProgram(
        unused(),
        unused(),
        unused(),
        unused(),
        unused(),
        unused(),
        unused(),
        unused()
    );
    // What the rule copy returns: on PROD its reset rule can leave the alert empty next to a MIC of 512.
    const ruleCopyEvent = (program: string): TrackerEvent => ({
        event: "6",
        program,
        programStage: "",
        orgUnit: "clinic",
        occurredAt: "2024-03-01",
        status: "COMPLETED",
        dataValues: [
            { dataElement: AZM.first, value: "512" },
            { dataElement: AZM.firstAlert, value: "" },
        ],
    });

    beforeEach(() => {
        vi.spyOn(CustomValidationForEventProgram.prototype, "getValidatedEvents").mockReturnValue(
            Future.success({ blockingErrors: [], nonBlockingErrors: [] })
        );
    });
    afterEach(() => vi.restoreAllMocks());

    const validate = (program: string) => {
        vi.spyOn(ProgramRuleValidationForBLEventProgram.prototype, "getValidatedTeisAndEvents").mockReturnValue(
            Future.success({ events: [ruleCopyEvent(program)], blockingErrors: [], nonBlockingErrors: [] })
        );
        return (useCase as any).validateEvents([], "clinic", "Clinic", "2024", program, []).toPromise();
    };

    it("replaces the rule copy's final MIC and alerts for EGASP", async () => {
        const result = await validate(EGASP_PROGRAM_ID);
        const values = Object.fromEntries(
            result.events.flatMap((e: TrackerEvent) => e.dataValues.map(dv => [dv.dataElement, dv.value]))
        );

        expect(values).toMatchObject({ [AZM.final]: "512", [AZM.firstAlert]: "HA", [AZM.finalAlert]: "HA" });
        expect(result.events[0].event).toBe("6");
    });

    it("leaves other programs' events as the rule copy returned them (AMC substance)", async () => {
        const result = await validate("q8aSKr17J5S");

        expect(result.events).toEqual([ruleCopyEvent("q8aSKr17J5S")]);
        expect(result.blockingErrors).toEqual([]);
    });

    it("blocks an EGASP upload with a required-if gap, naming the file line", async () => {
        const result = await validate(EGASP_PROGRAM_ID);

        expect(result.blockingErrors).toEqual([
            { error: "retest is required because an MIC is at or above its alert level", count: 1, lines: [6] },
        ]);
        expect(result.nonBlockingErrors).toEqual([]);
    });
});
