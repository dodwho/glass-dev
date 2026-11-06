import { EGASP_MIC_DATAELEMENTS } from "../../domain/entities/GlassMetadataReferences";
import { planEgaspAlertBackfill } from "../utils/egaspAlertBackfillPlan";

const { AZM, CFM } = EGASP_MIC_DATAELEMENTS;

const event = (id: string, values: Record<string, string>) => ({
    event: id,
    orgUnit: "clinic",
    dataValues: Object.entries(values).map(([dataElement, value]) => ({ dataElement, value })),
});

describe("planEgaspAlertBackfill", () => {
    it("lists the final MIC and the alerts a stored event lacks, and leaves the MIC values alone", () => {
        const changes = planEgaspAlertBackfill([event("e1", { [AZM.first]: "512", [AZM.confirmation]: "1" })]);

        expect(changes.map(({ field, from, to }) => [field, from, to])).toEqual([
            ["AZM final", "", "1"],
            ["AZM firstAlert", "", "HA"],
            ["AZM confirmationAlert", "", "N"],
            ["AZM finalAlert", "", "N"],
        ]);
        expect(changes.every(change => change.event === "e1" && change.orgUnit === "clinic")).toBe(true);
    });

    it("lists nothing for an event that already holds the values the upload would store", () => {
        const stored = event("e2", {
            [CFM.first]: "0.5",
            [CFM.final]: "0.5",
            [CFM.firstAlert]: "HA",
            [CFM.finalAlert]: "HA",
        });

        expect(planEgaspAlertBackfill([stored])).toEqual([]);
    });

    it("replaces a wrong stored alert and removes one that has no MIC behind it", () => {
        const stored = event("e3", {
            [AZM.first]: "1",
            [AZM.firstAlert]: "HA",
            [AZM.final]: "1",
            [AZM.finalAlert]: "N",
            [CFM.firstAlert]: "A",
        });

        const changes = planEgaspAlertBackfill([stored]);

        expect(changes.map(({ field, from, to }) => [field, from, to])).toEqual([
            ["AZM firstAlert", "HA", "N"],
            ["CFM firstAlert", "A", ""],
        ]);
    });

    it("gives 9999 (no result) no alert", () => {
        const changes = planEgaspAlertBackfill([event("e4", { [CFM.first]: "9999", [CFM.final]: "9999" })]);

        expect(changes).toEqual([]);
    });
});
