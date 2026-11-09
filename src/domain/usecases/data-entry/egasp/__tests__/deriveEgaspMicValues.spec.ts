import { describe, expect, it } from "vitest";
import { EGASP_MIC_DATAELEMENTS, EGASP_PROGRAM_ID } from "../../../../entities/GlassMetadataReferences";
import { TrackerEvent, TrackerEventDataValue } from "../../../../entities/TrackedEntityInstance";
import { EGASP_MIC_ALERT_BANDS, deriveEgaspMicValues, getFinalMic, getMicAlert } from "../deriveEgaspMicValues";

const { AZM, CFM, CRO, GEN } = EGASP_MIC_DATAELEMENTS;
const OTHER_DATAELEMENT = "otherDE0001";

function event(dataValues: TrackerEventDataValue[]): TrackerEvent {
    return {
        event: "6",
        program: EGASP_PROGRAM_ID,
        programStage: "",
        orgUnit: "clinic-kla",
        occurredAt: "2025-03-14",
        status: "COMPLETED",
        dataValues,
    };
}

function valuesOf(e: TrackerEvent): Record<string, string> {
    return Object.fromEntries(e.dataValues.map(dv => [dv.dataElement, dv.value]));
}

describe("getMicAlert: every band edge, with the option codes either side of each threshold", () => {
    it.each([
        ["AZM", "1", "N"],
        ["AZM", "2", "A"],
        ["AZM", "128", "A"],
        ["AZM", "256", "HA"],
        ["CFM", "0.125", "N"],
        ["CFM", "0.25", "A"],
        ["CFM", "0.5", "HA"],
        ["CFM", "256", "HA"],
        ["CRO", "0.064", "N"],
        ["CRO", "0.125", "A"],
        ["CRO", "0.25", "A"],
        ["CRO", "0.5", "HA"],
        ["GEN", "16", "N"],
        ["GEN", "32", "A"],
        ["GEN", "128", "A"],
        ["GEN", "256", "HA"],
    ] as const)("%s MIC %s is %s", (antibiotic, mic, expected) => {
        expect(getMicAlert(mic, EGASP_MIC_ALERT_BANDS[antibiotic])).toBe(expected);
    });

    it("gives no alert for no MIC, the no-result code 9999 or a value that is not a number", () => {
        const band = EGASP_MIC_ALERT_BANDS.AZM;
        expect(getMicAlert(undefined, band)).toBeUndefined();
        expect(getMicAlert("", band)).toBeUndefined();
        expect(getMicAlert("9999", band)).toBeUndefined();
        expect(getMicAlert(">256", band)).toBeUndefined();
    });
});

describe("getFinalMic", () => {
    it("takes the confirmation MIC when it has a result", () => {
        expect(getFinalMic("4", "8")).toBe("8");
    });

    it("takes the first MIC when there is no confirmation MIC", () => {
        expect(getFinalMic("4", undefined)).toBe("4");
        expect(getFinalMic("4", "")).toBe("4");
    });

    it("takes the first MIC when the confirmation MIC is the no-result code", () => {
        expect(getFinalMic("4", "9999")).toBe("4");
    });

    it("keeps the no-result code only when neither MIC has a result", () => {
        expect(getFinalMic("9999", undefined)).toBe("9999");
        expect(getFinalMic(undefined, "9999")).toBe("9999");
        expect(getFinalMic(undefined, undefined)).toBeUndefined();
    });
});

describe("deriveEgaspMicValues", () => {
    it("sets the final MIC and the three alerts of each antibiotic", () => {
        const result = valuesOf(
            deriveEgaspMicValues(
                event([
                    { dataElement: AZM.first, value: "4" },
                    { dataElement: AZM.confirmation, value: "512" },
                    { dataElement: CFM.first, value: "0.125" },
                    { dataElement: CRO.first, value: "0.25" },
                    { dataElement: GEN.first, value: "16" },
                    { dataElement: GEN.confirmation, value: "32" },
                ])
            )
        );

        expect(result).toMatchObject({
            [AZM.final]: "512",
            [AZM.firstAlert]: "A",
            [AZM.confirmationAlert]: "HA",
            [AZM.finalAlert]: "HA",
            [CFM.final]: "0.125",
            [CFM.firstAlert]: "N",
            [CFM.finalAlert]: "N",
            [CRO.final]: "0.25",
            [CRO.firstAlert]: "A",
            [CRO.finalAlert]: "A",
            [GEN.final]: "32",
            [GEN.firstAlert]: "N",
            [GEN.confirmationAlert]: "A",
            [GEN.finalAlert]: "A",
        });
        expect(result[CFM.confirmationAlert]).toBeUndefined();
        expect(result[CRO.confirmationAlert]).toBeUndefined();
    });

    it("replaces final MICs and alerts typed in the file, and removes them when nothing can be derived", () => {
        const result = valuesOf(
            deriveEgaspMicValues(
                event([
                    { dataElement: AZM.first, value: "1" },
                    { dataElement: AZM.final, value: "64" },
                    { dataElement: AZM.firstAlert, value: "HA" },
                    { dataElement: CFM.finalAlert, value: "A" },
                    { dataElement: CFM.final, value: "1" },
                ])
            )
        );

        expect(result[AZM.final]).toBe("1");
        expect(result[AZM.firstAlert]).toBe("N");
        expect(result[CFM.final]).toBeUndefined();
        expect(result[CFM.finalAlert]).toBeUndefined();
    });

    it("gives the no-result code no alert and keeps it as the final MIC when it is the only MIC", () => {
        const result = valuesOf(deriveEgaspMicValues(event([{ dataElement: CRO.first, value: "9999" }])));

        expect(result[CRO.final]).toBe("9999");
        expect(result[CRO.firstAlert]).toBeUndefined();
        expect(result[CRO.finalAlert]).toBeUndefined();
    });

    it("keeps every other value and leaves the input event unchanged", () => {
        const input = event([
            { dataElement: OTHER_DATAELEMENT, value: "kept" },
            { dataElement: AZM.first, value: "2" },
        ]);
        const before = structuredClone(input);

        const result = deriveEgaspMicValues(input);

        expect(valuesOf(result)[OTHER_DATAELEMENT]).toBe("kept");
        expect(result.event).toBe("6");
        expect(input).toEqual(before);
    });

    it("adds nothing to a row without any MIC", () => {
        const input = event([{ dataElement: OTHER_DATAELEMENT, value: "kept" }]);

        expect(deriveEgaspMicValues(input).dataValues).toEqual(input.dataValues);
    });
});
