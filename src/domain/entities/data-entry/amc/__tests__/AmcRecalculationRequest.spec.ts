import { compareAmcRecalculationRequest, getAmcRecalculationRequestId } from "../AmcRecalculationRequest";

const requestA = {
    date: "2026-11-23T09:00:00.000Z",
    recalculate: true,
    orgUnitsIds: ["MLT", "FRA"],
    periods: ["2024", "2023"],
};

describe("AMC recalculation request identity", () => {
    it("ignores order and repeats in the scope", () => {
        const reordered = { ...requestA, orgUnitsIds: ["FRA", "MLT", "FRA"], periods: ["2023", "2024"] };

        expect(getAmcRecalculationRequestId(reordered)).toBe(getAmcRecalculationRequestId(requestA));
    });

    it("tells the same request still asking from a cancelled one", () => {
        expect(compareAmcRecalculationRequest(requestA, { ...requestA })).toBe("unchanged");
        expect(compareAmcRecalculationRequest(requestA, { ...requestA, recalculate: false })).toBe("cancelled");
    });

    it("treats a new date, a changed scope or a deleted key as another request", () => {
        expect(compareAmcRecalculationRequest(requestA, { ...requestA, date: "2026-11-23T10:00:00.000Z" })).toBe(
            "replaced"
        );
        expect(compareAmcRecalculationRequest(requestA, { ...requestA, orgUnitsIds: ["MLT"] })).toBe("replaced");
        expect(compareAmcRecalculationRequest(requestA, { ...requestA, periods: ["2024"] })).toBe("replaced");
        expect(compareAmcRecalculationRequest(requestA, undefined)).toBe("replaced");
    });

    it("treats a new request that was then cancelled as another request, not as a cancel of this one", () => {
        const newerCancelled = { ...requestA, date: "2026-11-23T10:00:00.000Z", recalculate: false };

        expect(compareAmcRecalculationRequest(requestA, newerCancelled)).toBe("replaced");
    });
});
