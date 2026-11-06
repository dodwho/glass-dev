import { getPreprodInstance, PREPROD_URL } from "../utils/preprodInstance";

describe("getPreprodInstance", () => {
    it("points at PREPROD whatever URL and PROD token the environment holds", () => {
        const instance = getPreprodInstance({
            REACT_APP_DHIS2_BASE_URL: "https://extranet.who.int/dhis2-indiv/",
            DHIS2_TOKEN_PROD: "prod-token",
            DHIS2_TOKEN_PREPROD: "preprod-token",
        });

        expect(instance.url).toBe(PREPROD_URL);
        expect(new URL(instance.url).host).toBe("portal-uat.who.int");
        expect(instance.token).toBe("preprod-token");
    });

    it("refuses to run with only a PROD token", () => {
        expect(() => getPreprodInstance({ DHIS2_TOKEN_PROD: "prod-token" })).toThrow("DHIS2_TOKEN_PREPROD");
    });
});
