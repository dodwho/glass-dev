import { Future } from "../../../../entities/Future";
import { Country } from "../../../../entities/Country";
import { GlassAtcVersionData } from "../../../../entities/GlassAtcVersionData";
import { TrackerTrackedEntity } from "../../../../entities/TrackedEntityInstance";
import {
    AMR_GLASS_AMC_TEA_ATC,
    AMR_GLASS_AMC_TEA_COMBINATION,
    AMR_GLASS_AMC_TEA_PRODUCT_ID,
    AMR_GLASS_AMC_TEA_ROUTE_ADMIN,
} from "../../../../entities/data-entry/amc/amcProgramIds";
import { AMCProductDataRepository } from "../../../../repositories/data-entry/AMCProductDataRepository";
import { GlassATCRepository } from "../../../../repositories/GlassATCRepository";
import { CustomValidationsAMCProductData } from "../CustomValidationsAMCProductData";

const country = { id: "MLT", name: "Malta" };

const atcVersion = {
    atcs: [
        { CODE: "J01CA04", NAME: "amoxicillin", LEVEL: 5, PATH: "" },
        { CODE: "J01CA", NAME: "Penicillins with extended spectrum", LEVEL: 4, PATH: "" },
        { CODE: "J01XX08", NAME: "linezolid", LEVEL: 5, PATH: "" },
    ],
    changes: [
        {
            CATEGORY: "ATC",
            CHANGE: "SUPERSEDED",
            PREVIOUS_ATC: "J01AA99",
            NEW_ATC: "J01XX08",
            INFO: null,
            NEW_NAME: null,
            SUBSTANCE_NAME: null,
            YEAR: 2023,
        },
        {
            CATEGORY: "ATC",
            CHANGE: "DELETED",
            PREVIOUS_ATC: "J01ZZ01",
            NEW_ATC: "",
            INFO: null,
            NEW_NAME: null,
            SUBSTANCE_NAME: null,
            YEAR: 2023,
        },
    ],
    combinations: [{ COMB_CODE: "COMB_1", ATC5: "J01CA04", ROA: "O" }],
} as unknown as GlassAtcVersionData;

/** A product row from a product-level file. Its trackedEntity is its line in the file, as validateTEIsAndEvents sets it. */
function product(
    line: number,
    attributes: Record<string, string> = {},
    overrides: Partial<TrackerTrackedEntity> = {},
    enrolledAt = "2024-01-01T00:00"
): TrackerTrackedEntity {
    return {
        trackedEntity: String(line),
        trackedEntityType: "tet",
        orgUnit: country.id,
        attributes: Object.entries({ [AMR_GLASS_AMC_TEA_PRODUCT_ID]: `P${line}`, ...attributes }).map(
            ([attribute, value]) => ({
                attribute,
                value,
            })
        ),
        enrollments: [{ enrolledAt }],
        ...overrides,
    } as unknown as TrackerTrackedEntity;
}

function validate(teis: TrackerTrackedEntity[], existingProductIds: string[] = [], period = "2024") {
    const validator = new CustomValidationsAMCProductData(
        { getCurrentAtcVersion: () => Future.success(atcVersion) } as unknown as GlassATCRepository,
        {
            getTrackedEntityProductIdsByOUAndPeriod: () => Future.success(existingProductIds),
        } as unknown as AMCProductDataRepository
    );
    return validator.getValidatedEvents(teis, country.id, country.name, period, [] as Country[]).toPromise();
}

describe("CustomValidationsAMCProductData", () => {
    it("accepts a clean file", async () => {
        const result = await validate([
            product(6, {
                [AMR_GLASS_AMC_TEA_ATC]: "J01CA04",
                [AMR_GLASS_AMC_TEA_COMBINATION]: "COMB_1",
                [AMR_GLASS_AMC_TEA_ROUTE_ADMIN]: "O",
            }),
            product(7, { [AMR_GLASS_AMC_TEA_ATC]: "J01XX08" }),
        ]);

        expect(result.blockingErrors).toEqual([]);
        expect(result.nonBlockingErrors).toEqual([]);
    });

    describe("product ids", () => {
        // Both file lines: these used to be row positions counted from 0, with position 0 dropped from the list.
        it("blocks the same product id twice in the file", async () => {
            const result = await validate([
                product(6, { [AMR_GLASS_AMC_TEA_PRODUCT_ID]: "P-A" }),
                product(7, { [AMR_GLASS_AMC_TEA_PRODUCT_ID]: "P-A" }),
            ]);

            expect(result.blockingErrors).toEqual([
                { error: 'Product ID "P-A" appears more than once in the file', lines: [6, 7], count: 2 },
            ]);
        });

        it("lists every line of an id repeated three times", async () => {
            const same = { [AMR_GLASS_AMC_TEA_PRODUCT_ID]: "P-A" };

            const result = await validate([product(6, same), product(8, same), product(9, same)]);

            expect(result.blockingErrors).toEqual([
                { error: 'Product ID "P-A" appears more than once in the file', lines: [6, 8, 9], count: 3 },
            ]);
        });

        it("blocks a product id already registered for the country and period, saying so", async () => {
            const result = await validate([product(9, { [AMR_GLASS_AMC_TEA_PRODUCT_ID]: "P-OLD" })], ["P-OLD"]);

            expect(result.blockingErrors).toEqual([
                {
                    error: 'Product ID "P-OLD" is already stored for this country and year. Delete the earlier upload first, or remove these rows from the file',
                    lines: [9],
                    count: 1,
                },
            ]);
        });

        it("reports an id that is both repeated in the file and already stored under both causes", async () => {
            const same = { [AMR_GLASS_AMC_TEA_PRODUCT_ID]: "P-A" };

            const result = await validate([product(6, same), product(7, same)], ["P-A"]);

            expect(result.blockingErrors.map(({ error, lines }) => [error, lines])).toEqual([
                ['Product ID "P-A" appears more than once in the file', [6, 7]],
                [
                    'Product ID "P-A" is already stored for this country and year. Delete the earlier upload first, or remove these rows from the file',
                    [6, 7],
                ],
            ]);
        });

        it("does not block duplicates that exist only in DHIS2", async () => {
            const result = await validate([product(6)], ["P-X", "P-X"]);

            expect(result.blockingErrors).toEqual([]);
        });

        it("keeps distinct products: other ids, ids that differ in case or by a prefix, and stored ids not in the file", async () => {
            const result = await validate(
                [
                    product(6, { [AMR_GLASS_AMC_TEA_PRODUCT_ID]: "P-A" }),
                    product(7, { [AMR_GLASS_AMC_TEA_PRODUCT_ID]: "p-a" }),
                    product(8, { [AMR_GLASS_AMC_TEA_PRODUCT_ID]: "P-A1" }),
                    product(9, { [AMR_GLASS_AMC_TEA_PRODUCT_ID]: "0P-A" }),
                ],
                ["P-B", "p-A"]
            );

            expect(result.blockingErrors).toEqual([]);
        });

        it("ignores spaces around an id when comparing, in the file and against stored ids", async () => {
            const inFile = await validate([
                product(6, { [AMR_GLASS_AMC_TEA_PRODUCT_ID]: "P-A" }),
                product(7, { [AMR_GLASS_AMC_TEA_PRODUCT_ID]: " P-A " }),
            ]);
            const stored = await validate([product(6, { [AMR_GLASS_AMC_TEA_PRODUCT_ID]: "P-A " })], [" P-A"]);

            expect(inFile.blockingErrors.map(error => error.lines)).toEqual([[6, 7]]);
            expect(stored.blockingErrors.map(error => error.lines)).toEqual([[6]]);
        });

        it("orders the errors by the first line of each id, whatever the order of the rows", async () => {
            const a = { [AMR_GLASS_AMC_TEA_PRODUCT_ID]: "P-A" };
            const b = { [AMR_GLASS_AMC_TEA_PRODUCT_ID]: "P-B" };
            const rows = [product(9, a), product(6, b), product(12, b), product(7, a)];

            const forward = await validate(rows);
            const reversed = await validate([...rows].reverse());

            expect(forward.blockingErrors.map(error => error.lines)).toEqual([
                [6, 12],
                [7, 9],
            ]);
            expect(reversed.blockingErrors).toEqual(forward.blockingErrors);
        });
    });

    describe("country and year", () => {
        it("blocks rows of another country, reporting their file lines", async () => {
            const result = await validate([product(6), product(8, {}, { orgUnit: "ITA" })]);

            expect(result.blockingErrors).toEqual([
                {
                    error: "Selected Country is incorrect: Selected country : Malta, country in file: ITA",
                    count: 1,
                    lines: [8],
                },
            ]);
        });

        it("blocks an enrolment date in another year", async () => {
            const teis = [product(6, {}, {}, "2023-12-31T00:00"), product(7, {}, {}, "2023-12-31T00:00")];

            const errors = (await validate(teis)).blockingErrors;

            expect(errors).toEqual([
                {
                    error: "Event date is incorrect: Selected period : 2024, date in file: 2023-12-31",
                    count: 2,
                    lines: [6, 7],
                },
            ]);
        });

        it("blocks a blank enrolment date, also when the period is the current year", async () => {
            const thisYear = new Date().getFullYear().toString();
            const teis = [product(6, {}, {}, ""), product(7, {}, {}, "")];

            const errors = (await validate(teis, [], thisYear)).blockingErrors;

            expect(errors).toEqual([
                {
                    error: `Event date is incorrect: Selected period : ${thisYear}, date in file: `,
                    count: 2,
                    lines: [6, 7],
                },
            ]);
        });

        it("blocks a file whose rows have different enrolment dates", async () => {
            const teis = [product(6, {}, {}, "2024-01-01T00:00"), product(7, {}, {}, "2024-06-01T00:00")];

            const errors = (await validate(teis)).blockingErrors;

            expect(errors).toEqual([
                { error: "All TEI instances in the file should have the same enrollment date ", count: 2 },
            ]);
        });
    });

    describe("ATC code", () => {
        it("accepts a level 5 code and the code for products without an ATC", async () => {
            const result = await validate([
                product(6, { [AMR_GLASS_AMC_TEA_ATC]: "J01CA04" }),
                product(7, { [AMR_GLASS_AMC_TEA_ATC]: "Z99ZZ99" }),
            ]);

            expect(result.blockingErrors).toEqual([]);
        });

        it("accepts an old code that was superseded by a current one", async () => {
            const result = await validate([product(6, { [AMR_GLASS_AMC_TEA_ATC]: "J01AA99" })]);

            expect(result.blockingErrors).toEqual([]);
        });

        it("blocks a level 4 code, a deleted code and an unknown code", async () => {
            const result = await validate([
                product(6, { [AMR_GLASS_AMC_TEA_ATC]: "J01CA" }),
                product(7, { [AMR_GLASS_AMC_TEA_ATC]: "J01ZZ01" }),
                product(8, { [AMR_GLASS_AMC_TEA_ATC]: "NOPE" }),
            ]);

            const message = (code: string) =>
                `ATC code specified in the file is not a valid level 5 ATC code : ${code}`;
            expect(result.blockingErrors).toEqual([
                { error: message("J01CA"), count: 1, lines: [6] },
                { error: message("J01ZZ01"), count: 1, lines: [7] },
                { error: message("NOPE"), count: 1, lines: [8] },
            ]);
        });
    });

    describe("combination code and route of administration", () => {
        it("blocks an unknown combination code but accepts the one for products without an ATC", async () => {
            const result = await validate([
                product(6, { [AMR_GLASS_AMC_TEA_COMBINATION]: "COMB_X" }),
                product(7, { [AMR_GLASS_AMC_TEA_COMBINATION]: "Z99ZZ99_99" }),
            ]);

            expect(result.blockingErrors).toEqual([
                {
                    error: "Combination code specified in the file is not a valid combination code : COMB_X",
                    count: 1,
                    lines: [6],
                },
            ]);
        });

        it("blocks a route of administration that does not match the combination's route", async () => {
            const result = await validate([
                product(6, { [AMR_GLASS_AMC_TEA_COMBINATION]: "COMB_1", [AMR_GLASS_AMC_TEA_ROUTE_ADMIN]: "P" }),
            ]);

            expect(result.blockingErrors).toHaveLength(1);
            expect(result.blockingErrors[0]?.error).toContain(
                "Route of Administration specified in the file : P is not valid for given combination code : COMB_1"
            );
            expect(result.blockingErrors[0]?.error).toContain("It should be O");
        });

        it("does not check the route when there is no combination code", async () => {
            const result = await validate([product(6, { [AMR_GLASS_AMC_TEA_ROUTE_ADMIN]: "P" })]);

            expect(result.blockingErrors).toEqual([]);
        });
    });
});
