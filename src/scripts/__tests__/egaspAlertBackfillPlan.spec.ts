import { EGASP_MIC_DATAELEMENTS } from "../../domain/entities/GlassMetadataReferences";
import { TrackerEvent } from "../../domain/entities/TrackedEntityInstance";
import { EGASP_FIELDS } from "../../domain/usecases/data-entry/egasp/egaspChecks";
import { planEgaspBackfill } from "../utils/egaspAlertBackfillPlan";

const { AZM, CFM } = EGASP_MIC_DATAELEMENTS;
const TODAY = "2026-11-06";

const event = (id: string, values: Record<string, string>): TrackerEvent => ({
    event: id,
    program: "program",
    programStage: "stage",
    orgUnit: "clinic",
    occurredAt: "2024-03-01",
    status: "COMPLETED",
    dataValues: Object.entries(values).map(([dataElement, value]) => ({ dataElement, value })),
});

const plan = (...events: TrackerEvent[]) => planEgaspBackfill(events, TODAY);
const changesOf = (...events: TrackerEvent[]) =>
    plan(...events).changes.map(({ kind, field, from, to }) => [kind, field, from, to]);

describe("planEgaspBackfill", () => {
    it("lists the final MIC and the alerts a stored event lacks, and leaves the MIC values alone", () => {
        const { changes } = plan(event("e1", { [AZM.first]: "512", [AZM.confirmation]: "1" }));

        expect(changes.map(({ kind, field, from, to }) => [kind, field, from, to])).toEqual([
            ["derived", "AZM final", "", "1"],
            ["derived", "AZM firstAlert", "", "HA"],
            ["derived", "AZM confirmationAlert", "", "N"],
            ["derived", "AZM finalAlert", "", "N"],
        ]);
        expect(changes.every(change => change.event === "e1" && change.orgUnit === "clinic")).toBe(true);
    });

    it("lists nothing for an event that already holds what the upload would store", () => {
        const stored = event("e2", {
            [EGASP_FIELDS.retest]: "2",
            [CFM.first]: "0.5",
            [CFM.final]: "0.5",
            [CFM.firstAlert]: "HA",
            [CFM.finalAlert]: "HA",
        });

        expect(plan(stored)).toEqual({ changes: [], blocking: [] });
    });

    it("replaces a wrong stored alert and removes one that has no MIC behind it", () => {
        const stored = event("e3", {
            [AZM.first]: "1",
            [AZM.firstAlert]: "HA",
            [AZM.final]: "1",
            [AZM.finalAlert]: "N",
            [CFM.firstAlert]: "A",
        });

        expect(changesOf(stored)).toEqual([
            ["derived", "AZM firstAlert", "HA", "N"],
            ["derived", "CFM firstAlert", "A", ""],
        ]);
    });

    it("gives 9999 (no result) no alert", () => {
        expect(plan(event("e4", { [CFM.first]: "9999", [CFM.final]: "9999" })).changes).toEqual([]);
    });

    it("empties the STI fields when sti is 0, as an upload today does", () => {
        const stored = event("e5", { [EGASP_FIELDS.sti]: "0", [EGASP_FIELDS.chla]: "1", [EGASP_FIELDS.hiv]: "0" });

        expect(changesOf(stored)).toEqual([
            ["clear", "chla", "1", ""],
            ["clear", "hiv", "0", ""],
        ]);
    });

    it("clears before deriving: a MIC that does not apply loses its final MIC and alerts too", () => {
        const stored = event("e6", {
            [EGASP_FIELDS.specqual2]: "2",
            [AZM.first]: "512",
            [AZM.final]: "512",
            [AZM.firstAlert]: "HA",
            [AZM.finalAlert]: "HA",
        });

        expect(changesOf(stored)).toEqual([
            ["clear", "azm", "512", ""],
            ["derived", "AZM final", "512", ""],
            ["derived", "AZM firstAlert", "HA", ""],
            ["derived", "AZM finalAlert", "HA", ""],
        ]);
    });

    it("ties each blocking message to its own event, although stored events have no file line", () => {
        const { blocking } = plan(
            event("ok", { [EGASP_FIELDS.trmt1]: "8", [EGASP_FIELDS.trmt1_oth]: "spectinomycin" }),
            event("bad", { [EGASP_FIELDS.trmt1]: "8" })
        );

        expect(blocking).toEqual([
            {
                event: "bad",
                orgUnit: "clinic",
                message: "trmt1_oth is required because trmt1 (first antibiotic) is 8 (other)",
            },
        ]);
    });
});
