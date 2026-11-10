import { Future, FutureData } from "../../../domain/entities/Future";

/**
 * Runs writes one after another. A write that reads the current state and then changes it (the whole DataStore list,
 * or the current status of a submission) would, run twice together from the same page, act on the same old state and
 * lose or repeat a change. Writers in other tabs or on other machines are not covered.
 */
export class WriteQueue {
    private last: Promise<unknown> = Promise.resolve();

    run<T>(write: () => FutureData<T>): FutureData<T> {
        return Future.fromComputation((resolve, reject) => {
            const result = this.last.then(() => write().toPromise());
            this.last = result.catch(() => undefined);
            result.then(resolve, error => reject(typeof error === "string" ? error : String(error)));
            return Future.noCancel;
        });
    }
}
