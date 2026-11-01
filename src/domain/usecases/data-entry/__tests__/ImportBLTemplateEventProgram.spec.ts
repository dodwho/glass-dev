import { DataPackage } from "../../../entities/data-entry/DataPackage";
import { ImportBLTemplateEventProgram } from "../ImportBLTemplateEventProgram";

/** Stands for a repository the mapping must not use. */
const unused = <T>(): T => ({} as T);

describe("ImportBLTemplateEventProgram.mapDataPackageToD2TrackerEvents", () => {
    it("keys each event by its row, not by column A, so rows sharing a value there stay separate events", () => {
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
        const dataPackage: DataPackage = { type: "programs", dataEntries: [entry("6", "12"), entry("9", "34")] };

        const events = useCase.mapDataPackageToD2TrackerEvents(dataPackage);

        expect(events.map(event => event.event)).toEqual(["6", "9"]);
    });
});
