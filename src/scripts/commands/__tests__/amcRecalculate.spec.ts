import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { vi } from "vitest";
import { Future } from "../../../domain/entities/Future";
import { GlassATCRecalculateDataInfo } from "../../../domain/entities/GlassAtcVersionData";
import { DataStoreClient } from "../../../data/data-store/DataStoreClient";
import { DataStoreKeys } from "../../../data/data-store/DataStoreKeys";
import { GlassATCDefaultRepository } from "../../../data/repositories/GlassATCDefaultRepository";
import { setupLoggerForTesting } from "../../../utils/logger";
import { AmcRecalculateOptions, AmcRecalculateRepositories, runAmcRecalculation } from "../amcRecalculate";

/*
 * The scheduled run works on the request stored in the DataStore key glass/amc-recalculation and clears its flag
 * when it finishes. It must not clear it after a failure (the countries would keep their old AMC figures and
 * nothing would retry), and it must not close a request it did not run: the admin page can cancel the request or
 * save a new one at any moment of a run that takes hours.
 *
 * These tests run the real repository over an in-memory key and change the key at exact points of the run. They
 * prove the run's decisions, not atomicity: the DataStore has no compare-and-set (see the repository spec for the
 * window that remains).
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

const requestA: GlassATCRecalculateDataInfo = {
    date: "2026-11-23T09:00:00.000Z",
    recalculate: true,
    orgUnitsIds: ["MLT", "FRA"],
    periods: ["2024"],
};
const requestB: GlassATCRecalculateDataInfo = {
    date: "2026-11-23T10:00:00.000Z",
    recalculate: true,
    orgUnitsIds: ["MLT", "FRA", "DEU"],
    periods: ["2024", "2025"],
};

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));

/** The request key as the server sees it, with reads and writes counted. Values are copied as over HTTP. */
function requestStore(initial: GlassATCRecalculateDataInfo | undefined) {
    let stored = clone(initial);
    let failNextRead = false;
    const writes: GlassATCRecalculateDataInfo[] = [];

    const client = {
        getObject: (key: string) => {
            expect(key).toBe(DataStoreKeys.AMC_RECALCULATION);
            if (failNextRead) {
                failNextRead = false;
                return Future.error("socket hang up");
            }
            return Future.success(clone(stored));
        },
        saveObject: (key: string, value: GlassATCRecalculateDataInfo) => {
            expect(key).toBe(DataStoreKeys.AMC_RECALCULATION);
            writes.push(clone(value));
            stored = clone(value);
            return Future.success(undefined);
        },
    } as unknown as DataStoreClient;

    return {
        client,
        stored: () => stored,
        writes,
        /** What the admin page does: replace the whole key. */
        adminSaves: (request: GlassATCRecalculateDataInfo | undefined) => (stored = clone(request)),
        failNextRead: () => (failNextRead = true),
    };
}

// The run wraps the AMC repositories in recorders that bind every method, so each name must exist.
const repositoryWith = (methods: Record<string, unknown>) =>
    new Proxy(methods, { get: (target, name: string) => target[name] ?? vi.fn() });

function setup(store: ReturnType<typeof requestStore>) {
    const requestRepository = new GlassATCDefaultRepository(store.client);
    const repositories = {
        amcProductDataRepository: repositoryWith({ getProductRegisterProgramMetadata: () => Future.success({}) }),
        amcSubstanceDataRepository: repositoryWith({}),
        atcRepository: {
            getRecalculateDataInfo: () => requestRepository.getRecalculateDataInfo(),
            closeRecalculationRequest: (startedFrom: GlassATCRecalculateDataInfo) =>
                requestRepository.closeRecalculationRequest(startedFrom),
            getAtcHistory: () => Future.success([{ year: 2025, version: 1, currentVersion: true }]),
            getAtcVersion: () => Future.success({ changes: [], atcs: [] }),
        },
        glassModuleRepository: { getById: () => Future.success({ chunkSizes: { importCalculations: 500 } }) },
    } as unknown as AmcRecalculateRepositories;

    return (options: Partial<AmcRecalculateOptions> = {}) =>
        runAmcRecalculation(repositories, {
            allowCreationIfNotExist: false,
            force: false,
            delayMs: 0,
            dryRun: false,
            retryAttempts: 1,
            auditPath: path.join(os.tmpdir(), `amc-recalculate-spec-${Date.now()}-${Math.random()}.csv`),
            ...options,
        });
}

const processedPairs = () => mocks.productCalculate.mock.calls.map(([, orgUnitId, period]) => `${orgUnitId}:${period}`);

describe("runAmcRecalculation: the recalculation request", () => {
    beforeAll(async () => await setupLoggerForTesting());
    beforeEach(() => {
        mocks.productCalculate.mockReset();
        mocks.substanceCalculate.mockReset();
        mocks.productCalculate.mockReturnValue(Future.success({ hadSourceData: true }));
        mocks.substanceCalculate.mockReturnValue(Future.success({ hadSourceData: false }));
    });

    it("closes the request when every pair succeeded", async () => {
        const store = requestStore(requestA);

        const summary = await setup(store)();

        expect(summary.failures).toEqual([]);
        expect(summary.request).toBe("unchanged");
        expect(store.stored()).toMatchObject({ recalculate: false, orgUnitsIds: requestA.orgUnitsIds });
    });

    it("keeps the request open when one pair failed, and reports that pair", async () => {
        mocks.productCalculate
            .mockReturnValueOnce(Future.success({ hadSourceData: true }))
            .mockReturnValueOnce(Future.error("DHIS2 rejected the recalculated events"));
        const store = requestStore(requestA);

        const summary = await setup(store)();

        expect(summary.processed).toBe(1);
        expect(summary.failures).toEqual([
            { orgUnitId: "FRA", period: "2024", error: "DHIS2 rejected the recalculated events" },
        ]);
        expect(summary.request).toBeUndefined();
        expect(store.writes).toEqual([]);
    });

    // 1.7.0 inclusion gate: before this change the end of run A wrote {...B, recalculate:false}, and B was never run.
    it("keeps a request saved during the run, stops working on the old one, and runs the new one next time", async () => {
        const store = requestStore(requestA);
        mocks.productCalculate.mockImplementationOnce(() => {
            store.adminSaves(requestB);
            return Future.success({ hadSourceData: true });
        });
        const run = setup(store);

        const first = await run();

        expect(processedPairs()).toEqual(["MLT:2024"]);
        expect(first.request).toBe("replaced");
        expect(store.writes).toEqual([]);
        expect(store.stored()).toEqual(requestB);

        mocks.productCalculate.mockClear();
        const second = await run();

        expect(processedPairs()).toEqual(["MLT:2024", "MLT:2025", "FRA:2024", "FRA:2025", "DEU:2024", "DEU:2025"]);
        expect(second.request).toBe("unchanged");
        expect(store.stored()).toMatchObject({ recalculate: false, orgUnitsIds: requestB.orgUnitsIds });
    });

    it("keeps a request saved after the last pair, before the run closes its own", async () => {
        const store = requestStore(requestA);
        mocks.substanceCalculate
            .mockReturnValueOnce(Future.success({ hadSourceData: false }))
            .mockImplementationOnce(() => {
                store.adminSaves(requestB);
                return Future.success({ hadSourceData: false });
            });

        const summary = await setup(store)();

        expect(summary.processed).toBe(2);
        expect(summary.request).toBe("replaced");
        expect(store.writes).toEqual([]);
        expect(store.stored()).toEqual(requestB);
    });

    it("stops at the next pair when the request is cancelled, and writes nothing", async () => {
        const store = requestStore(requestA);
        mocks.productCalculate.mockImplementationOnce(() => {
            store.adminSaves({ ...requestA, recalculate: false });
            return Future.success({ hadSourceData: true });
        });

        const summary = await setup(store)();

        expect(processedPairs()).toEqual(["MLT:2024"]);
        expect(summary.request).toBe("cancelled");
        expect(store.writes).toEqual([]);
        expect(store.stored()).toEqual({ ...requestA, recalculate: false });
    });

    it("carries on when the request cannot be re-read between pairs", async () => {
        const store = requestStore(requestA);
        mocks.productCalculate.mockImplementationOnce(() => {
            store.failNextRead();
            return Future.success({ hadSourceData: true });
        });

        const summary = await setup(store)();

        expect(processedPairs()).toEqual(["MLT:2024", "FRA:2024"]);
        expect(summary.request).toBe("unchanged");
        expect(store.stored()?.recalculate).toBe(false);
    });

    it("leaves the request alone when the run has its own scope", async () => {
        const store = requestStore(requestA);

        const summary = await setup(store)({ orgUnitsIds: ["MLT"], periods: ["2023"] });

        expect(processedPairs()).toEqual(["MLT:2023"]);
        expect(summary.request).toBeUndefined();
        expect(store.writes).toEqual([]);
        expect(store.stored()).toEqual(requestA);
    });

    it("leaves the request alone in a rehearsal (plan)", async () => {
        const store = requestStore(requestA);

        const summary = await setup(store)({ plan: true });

        expect(summary.request).toBeUndefined();
        expect(store.writes).toEqual([]);
    });
});

describe("runAmcRecalculation: checkpoint per request (--state-dir)", () => {
    let stateDir: string;
    const checkpointFiles = () => fs.readdirSync(stateDir);

    beforeAll(async () => await setupLoggerForTesting());
    beforeEach(() => {
        stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "amc-state-"));
        mocks.productCalculate.mockReset();
        mocks.substanceCalculate.mockReset();
        mocks.productCalculate.mockReturnValue(Future.success({ hadSourceData: true }));
        mocks.substanceCalculate.mockReturnValue(Future.success({ hadSourceData: false }));
    });
    afterEach(() => fs.rmSync(stateDir, { recursive: true, force: true }));

    it("resumes the same request after a failed pair, then removes its checkpoint once closed", async () => {
        const store = requestStore(requestA);
        const run = setup(store);
        mocks.productCalculate
            .mockReturnValueOnce(Future.success({ hadSourceData: true }))
            .mockReturnValueOnce(Future.error("504 Gateway Time-out"));

        const first = await run({ checkpointDir: stateDir });

        expect(first.failures).toHaveLength(1);
        expect(checkpointFiles()).toHaveLength(1);
        expect(fs.readFileSync(path.join(stateDir, checkpointFiles()[0] ?? ""), "utf8")).toBe("MLT:2024\n");

        mocks.productCalculate.mockClear();
        const second = await run({ checkpointDir: stateDir });

        expect(processedPairs()).toEqual(["FRA:2024"]);
        expect(second.request).toBe("unchanged");
        expect(checkpointFiles()).toEqual([]);
    });

    it("starts a new request from scratch, without the pairs done for the request it replaced", async () => {
        const store = requestStore(requestA);
        const run = setup(store);
        mocks.productCalculate.mockReturnValueOnce(Future.error("504 Gateway Time-out"));
        await run({ checkpointDir: stateDir });
        const checkpointOfA = checkpointFiles();
        expect(checkpointOfA).toHaveLength(1);

        store.adminSaves(requestB);
        mocks.productCalculate.mockClear();
        await run({ checkpointDir: stateDir });

        expect(processedPairs()).toHaveLength(6);
        // A's checkpoint is left: it is only removed by a run of A. B's own was removed when B closed.
        expect(checkpointFiles()).toEqual(checkpointOfA);
    });

    it("refuses to start when the checkpoint folder cannot be written, before any data is touched", async () => {
        const store = requestStore(requestA);
        const notAFolder = path.join(stateDir, "file");
        fs.writeFileSync(notAFolder, "");

        await expect(setup(store)({ checkpointDir: notAFolder })).rejects.toThrow();

        expect(mocks.productCalculate).not.toHaveBeenCalled();
        expect(store.writes).toEqual([]);
    });
});
