import { describe, expect, it, vi } from "vitest";
import { D2Api } from "@eyeseetea/d2-api/2.41";
import { CountryDefaultRepository } from "../CountryDefaultRepository";

const response = <Data>(data: Data) => ({ getData: () => Promise.resolve(data), cancel: () => {} });

function setup() {
    const get = vi.fn((_params: { fields: Record<string, unknown>; paging: boolean; level: number }) =>
        response({
            objects: [{ id: "ou1", name: "Kenya", shortName: "Kenya", code: "KEN" }],
        })
    );
    const api = { models: { organisationUnits: { get } } } as unknown as D2Api;
    return { get, repository: new CountryDefaultRepository(api) };
}

// The country list is read at every start-up and by the upload servers: the `Country` type has four fields,
// so the request must not carry the boundary polygons (2.6 MB instead of 22 KB on PROD, 265 countries).
describe("CountryDefaultRepository getAll", () => {
    it("asks for exactly the four fields of Country, for every country (level 3, no paging)", async () => {
        const { get, repository } = setup();

        await repository.getAll().toPromise();

        const params = get.mock.calls[0]?.[0];
        expect(params?.fields).toEqual({ id: true, name: true, shortName: true, code: true });
        expect(params?.level).toBe(3);
        expect(params?.paging).toBe(false);
    });

    it("never requests geometry, which is only used by the d2-reports map", async () => {
        const { get, repository } = setup();

        await repository.getAll().toPromise();

        expect(Object.keys(get.mock.calls[0]?.[0].fields ?? {})).not.toContain("geometry");
    });

    it("returns id, name, shortName and code of each country", async () => {
        const { repository } = setup();

        const countries = await repository.getAll().toPromise();

        expect(countries).toEqual([{ id: "ou1", name: "Kenya", shortName: "Kenya", code: "KEN" }]);
    });
});
