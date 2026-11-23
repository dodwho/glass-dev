import { Future } from "../../../domain/entities/Future";
import { GlassATCRecalculateDataInfo } from "../../../domain/entities/GlassAtcVersionData";
import { DataStoreClient } from "../../data-store/DataStoreClient";
import { GlassATCDefaultRepository } from "../GlassATCDefaultRepository";

const requestA: GlassATCRecalculateDataInfo = {
    date: "2026-11-23T09:00:00.000Z",
    recalculate: true,
    orgUnitsIds: ["MLT"],
    periods: ["2024"],
};
const requestB: GlassATCRecalculateDataInfo = { ...requestA, date: "2026-11-23T10:00:00.000Z" };

/** The request key; `betweenReadAndWrite` runs after the repository's read has been answered. */
function requestStore(initial: GlassATCRecalculateDataInfo | undefined, betweenReadAndWrite?: () => void) {
    let stored = initial;
    const writes: GlassATCRecalculateDataInfo[] = [];
    const client = {
        getObject: () => {
            const answer = Future.success(stored && { ...stored });
            betweenReadAndWrite?.();
            return answer;
        },
        saveObject: (_key: string, value: GlassATCRecalculateDataInfo) => {
            writes.push(value);
            stored = value;
            return Future.success(undefined);
        },
    } as unknown as DataStoreClient;
    return {
        repository: new GlassATCDefaultRepository(client),
        stored: () => stored,
        writes,
        set: (value: GlassATCRecalculateDataInfo) => (stored = value),
    };
}

describe("GlassATCDefaultRepository.closeRecalculationRequest", () => {
    it("closes the request the run started from", async () => {
        const store = requestStore(requestA);

        const state = await store.repository.closeRecalculationRequest(requestA).toPromise();

        expect(state).toBe("unchanged");
        expect(store.stored()).toMatchObject({ recalculate: false, orgUnitsIds: ["MLT"], periods: ["2024"] });
    });

    it("leaves another request, a cancelled one and a deleted key alone", async () => {
        for (const [stored, expected] of [
            [requestB, "replaced"],
            [{ ...requestA, recalculate: false }, "cancelled"],
            [undefined, "replaced"],
        ] as const) {
            const store = requestStore(stored);

            const state = await store.repository.closeRecalculationRequest(requestA).toPromise();

            expect(state).toBe(expected);
            expect(store.writes).toEqual([]);
        }
    });

    // Known limit, kept as a test so that nobody mistakes the guard for a lock. The DataStore has no
    // compare-and-set: a request saved after the guard's read and before its write is overwritten.
    // The window is one round trip at the end of a run; closing it needs immutable request keys or a
    // store with a conditional write.
    it("KNOWN LIMIT: overwrites a request saved between its read and its write", async () => {
        const store = requestStore(requestA, () => store.set(requestB));

        await store.repository.closeRecalculationRequest(requestA).toPromise();

        // Request B is gone: the key now holds request A, closed.
        expect(store.stored()?.date).not.toBe(requestB.date);
        expect(store.stored()?.recalculate).toBe(false);
    });
});
