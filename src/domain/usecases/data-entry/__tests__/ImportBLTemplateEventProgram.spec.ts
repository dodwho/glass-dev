import { DataPackage } from "../../../entities/data-entry/DataPackage";
import { ImportBLTemplateEventProgram } from "../ImportBLTemplateEventProgram";
import { ProgramRuleValidationForBLEventProgram } from "../../program-rules-processing/ProgramRuleValidationForBLEventProgram";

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
