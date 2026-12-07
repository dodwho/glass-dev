import { Future, FutureData } from "../../../domain/entities/Future";
import { GlassAsyncUpload } from "../../../domain/entities/GlassAsyncUploads";
import { DataStoreClient } from "../../data-store/DataStoreClient";
import { GlassAsyncUploadsDefaultRepository } from "../GlassAsyncUploadsDefaultRepository";

/**
 * DataStore fake whose every operation waits until the test releases it, so the test, not the clock, decides the
 * interleaving. A read takes its value when it is released, a write lands when it is released. No timers.
 */
class GatedDataStoreClient {
    values = new Map<string, unknown>();
    private waiting: Array<{ kind: "read" | "write"; run: () => void }> = [];

    listCollection<T>(key: string): FutureData<T[]> {
        return this.gate("read", () => structuredClone((this.values.get(key) as T[] | undefined) ?? []));
    }

    saveObject<T extends object>(key: string, value: T): FutureData<void> {
        return this.gate("write", () => {
            this.values.set(key, structuredClone(value));
        });
    }

    count(kind: "read" | "write"): number {
        return this.waiting.filter(op => op.kind === kind).length;
    }

    /** Releases the waiting operation of this kind that arrived `nth` (0 = oldest). */
    release(kind: "read" | "write", nth = 0): void {
        const matching = this.waiting.filter(op => op.kind === kind);
        const op = matching[nth];
        if (!op) throw new Error(`No ${kind} number ${nth} is waiting`);
        this.waiting.splice(this.waiting.indexOf(op), 1);
        op.run();
    }

    private gate<T>(kind: "read" | "write", work: () => T): FutureData<T> {
        return Future.fromComputation<string, T>(resolve => {
            this.waiting.push({ kind, run: () => resolve(work()) });
            return () => {};
        });
    }
}

/** Lets already-resolved promises and their continuations run. No timer. */
async function flush(): Promise<void> {
    for (let i = 0; i < 20; i++) await Promise.resolve();
}

type Settled = { ok: true } | { ok: false; error: unknown };

function start(future: FutureData<void>): { result: () => Settled | undefined } {
    let settled: Settled | undefined;
    future.toPromise().then(
        () => (settled = { ok: true }),
        error => (settled = { ok: false, error })
    );
    return { result: () => settled };
}

const primary = (uploadId: string): GlassAsyncUpload => ({ uploadId, type: "primary", attempts: 0, status: "PENDING" });

function setUp(initial: GlassAsyncUpload[]) {
    const store = new GatedDataStoreClient();
    store.values.set("async-uploads", initial);
    // Two repositories on one store = two browsers (or a browser and the upload server).
    const first = new GlassAsyncUploadsDefaultRepository(store as unknown as DataStoreClient);
    const second = new GlassAsyncUploadsDefaultRepository(store as unknown as DataStoreClient);
    const ids = () => (store.values.get("async-uploads") as GlassAsyncUpload[]).map(entry => entry.uploadId);
    return { store, first, second, ids };
}

describe("async-uploads queue: gated interleavings of the repository (no timers)", () => {
    it("a single enqueue is added after the unrelated entries, which stay as they were", async () => {
        const { store, first, ids } = setUp([primary("A")]);

        const call = start(first.setAsyncUploadById("B", undefined));
        await flush();
        store.release("read");
        await flush();
        store.release("write");
        await flush();

        expect(call.result()).toEqual({ ok: true });
        expect(ids()).toEqual(["A", "B"]);
    });

    it("enqueuing an id that is already queued adds no second entry and writes nothing", async () => {
        const { store, first, ids } = setUp([primary("A"), primary("B")]);

        const call = start(first.setAsyncUploadById("B", undefined));
        await flush();
        store.release("read");
        await flush();

        expect(store.count("write")).toBe(0);
        expect(call.result()).toEqual({ ok: true });
        expect(ids()).toEqual(["A", "B"]);
    });

    it("leaves a queued entry as it is, even when the server already changed its status", async () => {
        const running: GlassAsyncUpload = {
            uploadId: "B",
            type: "primary",
            attempts: 1,
            status: "UPLOADING",
            uploadingStartedAt: "2026-12-05T08:00:00.000Z",
        };
        const { store, first } = setUp([running]);

        const call = start(first.setAsyncUploadById("B", undefined));
        await flush();
        store.release("read");
        await flush();

        expect(call.result()).toEqual({ ok: true });
        expect(store.values.get("async-uploads")).toEqual([running]);
    });

    /**
     * RESIDUAL LIMIT, pinned on purpose (not a goal). The queue is one stored value and the store has no
     * "write only if unchanged", so two enqueues that read the same list lose one of them, and both callers
     * are told they succeeded. The enqueue guard (read-back and retry in SetAsyncUploadsUseCase) narrows this;
     * it does not remove it. If this test starts failing, the queue became safe: re-read the design note first.
     */
    it("two enqueues that read the same list: the later write silently erases the earlier one", async () => {
        const { store, first, second, ids } = setUp([primary("A")]);

        const b = start(first.setAsyncUploadById("B", undefined));
        const c = start(second.setAsyncUploadById("C", undefined));
        await flush();
        expect(store.count("read")).toBe(2);

        store.release("read"); // B reads [A]
        store.release("read"); // C reads [A]
        await flush();
        expect(store.count("write")).toBe(2);

        store.release("write"); // B writes [A,B]
        await flush();
        expect(ids()).toEqual(["A", "B"]);
        store.release("write"); // C writes [A,C]
        await flush();

        expect(b.result()).toEqual({ ok: true });
        expect(c.result()).toEqual({ ok: true });
        expect(ids()).toEqual(["A", "C"]); // B is gone
    });

    /** RESIDUAL LIMIT: the upload server's own writes are not covered by the enqueue guard. */
    it("an enqueue that overlaps a server removal of another upload is erased (browser GET, server GET, browser PUT, server PUT)", async () => {
        const { store, first, second, ids } = setUp([primary("A")]);

        const enqueue = start(first.setAsyncUploadById("B", undefined));
        const removal = start(second.removeAsyncUploadById("A"));
        await flush();
        store.release("read");
        store.release("read");
        await flush();
        store.release("write"); // browser writes [A,B]
        store.release("write"); // server writes []
        await flush();

        expect(enqueue.result()).toEqual({ ok: true });
        expect(removal.result()).toEqual({ ok: true });
        expect(ids()).toEqual([]);
    });

    /**
     * RESIDUAL LIMIT (candidate C1c, not fixed here): a finished upload that the server removed comes back
     * when an older browser write lands after the removal.
     */
    it("a finished upload removed by the server returns when an older browser write lands later", async () => {
        const { store, first, second, ids } = setUp([primary("A")]);

        const enqueue = start(first.setAsyncUploadById("B", undefined));
        await flush();
        store.release("read"); // browser reads [A]
        await flush();

        const removal = start(second.removeAsyncUploadById("A"));
        await flush();
        store.release("read"); // server reads [A]
        await flush();
        expect(store.count("write")).toBe(2); // the browser's [A,B] is still waiting
        store.release("write", 1); // server writes [] (A finished) before the browser's write lands
        await flush();
        expect(ids()).toEqual([]);

        store.release("write"); // browser writes [A,B] from its old read
        await flush();

        expect(enqueue.result()).toEqual({ ok: true });
        expect(removal.result()).toEqual({ ok: true });
        expect(ids()).toEqual(["A", "B"]); // A is back
    });
});
