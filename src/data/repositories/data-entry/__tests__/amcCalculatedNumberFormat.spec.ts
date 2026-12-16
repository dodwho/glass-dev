import { describe, expect, it } from "vitest";
import { D2Api } from "@eyeseetea/d2-api/2.41";
import { AMCProductDataDefaultRepository } from "../AMCProductDataDefaultRepository";
import { AMCSubstanceDataDefaultRepository } from "../AMCSubstanceDataDefaultRepository";

// GBR 2020 and GBR 2021 failed the same way: a computed value below 1e-6 was sent as "4.0000000000000003e-7" and DHIS2
// refused the whole import chunk (E1302). Both years go through these two mapping functions.
const DHIS2_NUMBER = /^-?\d+(\.\d+)?$/;
const VALUES = [4.0000000000000003e-7, 0.0000004, 0.0000000001, -0.0000004, 0, 0.123456789, 123456789.5, 1e21];
const DATA_ELEMENT = {
    id: "DE_KG",
    code: "kilograms_autocalculated",
    valueType: "NUMBER",
    optionSetValue: false,
    optionSet: undefined,
};

describe.each(["2020", "2021"])("calculated NUMBER values, period %s", period => {
    it("product-level calculation stage (inside the product register)", () => {
        const repo = new AMCProductDataDefaultRepository({} as D2Api);
        const tracked = [
            {
                trackedEntityId: "TEI1",
                enrollmentId: "ENR1",
                enrollmentStatus: "ACTIVE",
                enrolledAt: `${period}-01-01T00:00:00.000`,
                attributes: [{ id: "A", valueType: "TEXT", value: "P1" }],
                events: [],
            },
        ];
        const data = VALUES.map(kg => ({ AMR_GLASS_AMC_TEA_PRODUCT_ID: "P1", kilograms_autocalculated: kg }));
        const events = (repo as any).mapRawSubstanceConsumptionCalculatedToD2TrackerEvent(
            tracked,
            { dataElements: [DATA_ELEMENT] },
            data,
            "OU",
            period
        );
        expect(events).toHaveLength(VALUES.length);
        events.forEach((event: any, i: number) => {
            const value = event.dataValues[0].value;
            expect(value).toMatch(DHIS2_NUMBER);
            expect(Number(value)).toBe(VALUES[i] === 0 ? 0 : VALUES[i]);
        });
    });

    it("substance-level calculated consumption program", () => {
        const repo = new AMCSubstanceDataDefaultRepository({} as D2Api);
        const program = {
            programStages: [{ id: "ekEXxadjL0e", programStageDataElements: [{ dataElement: DATA_ELEMENT }] }],
        };
        const data = VALUES.map(kg => ({ kilograms_autocalculated: kg, report_date: `${period}-01-01` }));
        const events = (repo as any).mapSubstanceConsumptionCalculatedToD2TrackerEvent(data, program, "OU");
        expect(events).toHaveLength(VALUES.length);
        events.forEach((event: any, i: number) => {
            const value = event.dataValues[0].value;
            expect(value).toMatch(DHIS2_NUMBER);
            expect(Number(value)).toBe(VALUES[i] === 0 ? 0 : VALUES[i]);
        });
    });
});
