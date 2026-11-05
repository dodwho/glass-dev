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

describe("ImportBLTemplateEventProgram.validateEvents", () => {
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
    // A row of the file, with an alert typed in that GLASS must replace.
    const fileEvent = (program: string): TrackerEvent => ({
        event: "6",
        program,
        programStage: "",
        orgUnit: "clinic",
        occurredAt: "2024-03-01",
        status: "COMPLETED",
        dataValues: [
            { dataElement: AZM.first, value: "512" },
            { dataElement: AZM.firstAlert, value: "N" },
        ],
    });
    const ruleCopyError = { error: "Rule copy error", count: 1, lines: [6] };
    let ruleCopy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        vi.spyOn(CustomValidationForEventProgram.prototype, "getValidatedEvents").mockReturnValue(
            Future.success({ blockingErrors: [], nonBlockingErrors: [] })
        );
        ruleCopy = vi
            .spyOn(ProgramRuleValidationForBLEventProgram.prototype, "getValidatedTeisAndEvents")
            .mockReturnValue(Future.success({ events: [], blockingErrors: [ruleCopyError], nonBlockingErrors: [] }));
    });
    afterEach(() => vi.restoreAllMocks());

    const validate = (program: string) =>
        (useCase as any).validateEvents([fileEvent(program)], "clinic", "Clinic", "2024", program, []).toPromise();

    it("runs the EGASP check list, not the browser copy of the DHIS2 rules", async () => {
        const result = await validate(EGASP_PROGRAM_ID);
        const values = Object.fromEntries(
            result.events.flatMap((e: TrackerEvent) => e.dataValues.map(dv => [dv.dataElement, dv.value]))
        );

        expect(ruleCopy).not.toHaveBeenCalled();
        expect(values).toMatchObject({ [AZM.final]: "512", [AZM.firstAlert]: "HA", [AZM.finalAlert]: "HA" });
        expect(result.events[0].event).toBe("6");
        expect(result.blockingErrors).toEqual([
            { error: "retest is required because an MIC is at or above its alert level", count: 1, lines: [6] },
        ]);
    });

    it("keeps the browser copy of the DHIS2 rules for AMC substance", async () => {
        const result = await validate("q8aSKr17J5S");

        expect(ruleCopy).toHaveBeenCalledOnce();
        expect(result.blockingErrors).toEqual([ruleCopyError]);
    });
});
