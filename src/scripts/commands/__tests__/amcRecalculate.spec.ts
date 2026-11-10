import { vi } from "vitest";
import { Future } from "../../../domain/entities/Future";
import { setupLoggerForTesting } from "../../../utils/logger";
import { AmcRecalculateRepositories, runAmcRecalculation } from "../amcRecalculate";

/*
 * The scheduled run clears the DataStore flag "please recalculate" when it finishes. If it does that after a
 * failure, the countries keep their old AMC figures and nothing ever retries.
 */

const mocks = vi.hoisted(() => ({
    productCalculate: vi.fn(),
    substanceCalculate: vi.fn(),
}));

vi.mock("../../../domain/usecases/data-entry/amc/RecalculateConsumptionDataProductLevelForAllUseCase", () => ({
    RecalculateConsumptionDataProductLevelForAllUseCase: class {
        calculateByOrgUnitAndPeriod = mocks.productCalculate;
    },
}));
vi.mock("../../../domain/usecases/data-entry/amc/RecalculateConsumptionDataSubstanceLevelForAllUseCase", () => ({
    RecalculateConsumptionDataSubstanceLevelForAllUseCase: class {
        calculateByOrgUnitAndPeriod = mocks.substanceCalculate;
    },
}));

// The run wraps the AMC repositories in recorders that bind every method, so each name must exist.
const repositoryWith = (methods: Record<string, unknown>) =>
    new Proxy(methods, { get: (target, name: string) => target[name] ?? vi.fn() });

function setup() {
    const disableRecalculations = vi.fn(() => Future.success<void, string>(undefined));
    const repositories = {
        amcProductDataRepository: repositoryWith({ getProductRegisterProgramMetadata: () => Future.success({}) }),
        amcSubstanceDataRepository: repositoryWith({}),
        atcRepository: {
            getRecalculateDataInfo: () =>
                Future.success({ recalculate: true, orgUnitsIds: ["MLT", "FRA"], periods: ["2024"] }),
            getAtcHistory: () => Future.success([{ year: 2025, version: 1, currentVersion: true }]),
            getAtcVersion: () => Future.success({ changes: [], atcs: [] }),
            disableRecalculations,
        },
        glassModuleRepository: { getById: () => Future.success({ chunkSizes: { importCalculations: 500 } }) },
    } as unknown as AmcRecalculateRepositories;

    const run = () =>
        runAmcRecalculation(repositories, {
            allowCreationIfNotExist: false,
            force: false,
            delayMs: 0,
            dryRun: false,
            retryAttempts: 1,
            auditPath: `${process.env.TEMP ?? "."}/amc-recalculate-spec-${Date.now()}.csv`,
        });

    return { run, disableRecalculations };
}

describe("runAmcRecalculation: the recalculation flag", () => {
    beforeAll(async () => await setupLoggerForTesting());
    beforeEach(() => {
        mocks.productCalculate.mockReset();
        mocks.substanceCalculate.mockReset();
        mocks.productCalculate.mockReturnValue(Future.success({ hadSourceData: true }));
        mocks.substanceCalculate.mockReturnValue(Future.success({ hadSourceData: false }));
    });

    it("clears the flag when every pair succeeded", async () => {
        const { run, disableRecalculations } = setup();

        const summary = await run();

        expect(summary.failures).toEqual([]);
        expect(disableRecalculations).toHaveBeenCalledTimes(1);
    });

    it("keeps the flag on when one pair failed, and reports that pair", async () => {
        mocks.productCalculate
            .mockReturnValueOnce(Future.success({ hadSourceData: true }))
            .mockReturnValueOnce(Future.error("DHIS2 rejected the recalculated events"));
        const { run, disableRecalculations } = setup();

        const summary = await run();

        expect(summary.processed).toBe(1);
        expect(summary.failures).toEqual([
            { orgUnitId: "FRA", period: "2024", error: "DHIS2 rejected the recalculated events" },
        ]);
        expect(disableRecalculations).not.toHaveBeenCalled();
    });
});
