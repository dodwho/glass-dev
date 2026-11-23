import { vi } from "vitest";
import { D2Api } from "@eyeseetea/d2-api/2.41";
import { EventVisualizationAnalyticsDefaultRepository } from "../EventVisualizationAnalyticsDefaultRepository";

/*
 * "Download all" (B-25): one file holds one country. Before, the query asked analytics for USER_ORGUNIT, so a WHO or
 * multi-country user got every country they can read in a file the app labelled with nothing.
 */

const countryA = "AaaaaaaaaaA";
const countryB = "BbbbbbbbbbB";

type LineListMetadata = {
    outputType: string;
    columnDimensions: string[];
    dataElementDimensions: { programStage: { id: string }; dataElement: { id: string } }[];
    simpleDimensions: { parent: string; dimension: string; values: string[] }[];
};

const withOrgUnitColumn: LineListMetadata = {
    outputType: "EVENT",
    columnDimensions: ["ou", "deWard"],
    dataElementDimensions: [{ programStage: { id: "stage1" }, dataElement: { id: "deWard" } }],
    simpleDimensions: [],
};

/** Analytics answers only the rows of the org units named in the query, like the server does. */
function fakeApi(
    options: {
        metadata?: LineListMetadata;
        csv?: (url: string) => Promise<unknown>;
        names?: () => Promise<unknown>;
    } = {}
) {
    const urls: string[] = [];
    const rowsByCountry: Record<string, string> = { [countryA]: "Country A,W1\n", [countryB]: "Country B,W2\n" };
    const defaultCsv = async (url: string) =>
        new Blob([
            "ou,stage1.deWard\n" +
                Object.entries(rowsByCountry)
                    .filter(([id]) => url.includes(`ou:${id}`) || url.includes("ou:USER_ORGUNIT"))
                    .map(([, rows]) => rows)
                    .join(""),
        ]);
    const request = vi.fn(({ url }: { url: string }) => {
        urls.push(url);
        if (url.startsWith("eventVisualizations/"))
            return { getData: async () => options.metadata ?? withOrgUnitColumn, cancel: () => {} };
        return { getData: () => (options.csv ?? defaultCsv)(url), cancel: () => {} };
    });
    const get = vi.fn(() => ({
        getData: options.names ?? (async () => ({ objects: [{ id: "deWard", name: "Ward" }] })),
        cancel: () => {},
    }));
    const api = { request, models: { dataElements: { get } } } as unknown as D2Api;
    const analyticsUrls = () => urls.filter(url => url.startsWith("analytics/"));
    return { api, analyticsUrls };
}

const amrLineList = { id: "llAmr", name: "AMR line list", programId: "progAmr", programStageId: "stage1" };

async function download(api: D2Api, orgUnitId: string, lineList = amrLineList) {
    return new EventVisualizationAnalyticsDefaultRepository(api).downloadAllData(lineList, orgUnitId).toPromise();
}

describe("Download all: country scope", () => {
    it.each([
        [countryA, countryB],
        [countryB, countryA],
    ])("asks analytics for the selected country %s only, never another or USER_ORGUNIT", async (selected, other) => {
        const { api, analyticsUrls } = fakeApi();

        await download(api, selected);

        expect(analyticsUrls()).toHaveLength(1);
        expect(analyticsUrls()[0]).toContain(`dimension=ou:${selected}`);
        expect(analyticsUrls()[0]).not.toContain(other);
        expect(analyticsUrls()[0]).not.toContain("USER_ORGUNIT");
    });

    it("leaves the other country's rows out of the file", async () => {
        const { api } = fakeApi();

        const text = await (await download(api, countryA)).text();

        expect(text).toContain("Country A");
        expect(text).not.toContain("Country B");
    });

    it("limits a line list without an org unit column to the selected country by a filter", async () => {
        const { api, analyticsUrls } = fakeApi({
            metadata: { ...withOrgUnitColumn, columnDimensions: ["deWard"] },
        });

        await download(api, countryA);

        expect(analyticsUrls()[0]).toContain(`filter=ou:${countryA}`);
        expect(analyticsUrls()[0]).not.toContain("dimension=ou:");
    });

    it.each(["", "USER_ORGUNIT", `${countryA}&ou=${countryB}`, "1aaaaaaaaaa", "short"])(
        "refuses org unit id %j without asking analytics",
        async orgUnitId => {
            const { api, analyticsUrls } = fakeApi();

            await expect(download(api, orgUnitId)).rejects.toMatch(/No valid country/);
            expect(analyticsUrls()).toHaveLength(0);
        }
    );

    it("keeps each line list's own program, stage, columns and period dimension (two modules)", async () => {
        const { api, analyticsUrls } = fakeApi({
            metadata: {
                ...withOrgUnitColumn,
                columnDimensions: ["ou", "deWard", "eventDate"],
                simpleDimensions: [{ parent: "COLUMN", dimension: "eventDate", values: ["2023", "2024"] }],
            },
        });
        const fungalLineList = {
            id: "llFun",
            name: "Fungal line list",
            programId: "progFun",
            programStageId: "stageF",
        };

        await download(api, countryA);
        await download(api, countryA, fungalLineList);

        const [amr, fungal] = analyticsUrls();
        expect(amr).toMatch(/^analytics\/events\/query\/progAmr\.csv\?/);
        expect(amr).toContain("dimension=stage1.deWard");
        expect(amr).toContain("eventDate=2023,2024");
        expect(amr).toContain("stage=stage1");
        expect(fungal).toMatch(/^analytics\/events\/query\/progFun\.csv\?/);
        expect(fungal).toContain("stage=stageF");
        for (const url of [amr, fungal]) expect(url).toContain(`dimension=ou:${countryA}`);
    });
});

describe("Download all: failures are errors, never a partial file", () => {
    it("fails when the data request fails (complete failure)", async () => {
        const { api } = fakeApi({ csv: async () => Promise.reject(new Error("504 Gateway Timeout")) });

        await expect(download(api, countryA)).rejects.toBeTruthy();
    });

    it("fails when only the column-name request fails (partial network failure)", async () => {
        const { api } = fakeApi({ names: async () => Promise.reject(new Error("500")) });

        await expect(download(api, countryA)).rejects.toBeTruthy();
    });

    it("returns a header-only file when the country has no records", async () => {
        const { api } = fakeApi({ csv: async () => new Blob(["ou,stage1.deWard\n"]) });

        expect(await (await download(api, countryA)).text()).toBe("ou,Ward\n");
    });
});
