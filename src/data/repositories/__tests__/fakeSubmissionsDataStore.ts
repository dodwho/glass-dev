import { Future } from "../../../domain/entities/Future";
import { GlassDataSubmission } from "../../../domain/entities/GlassDataSubmission";
import { GlassModule } from "../../../domain/entities/GlassModule";
import { DataStoreClient } from "../../data-store/DataStoreClient";
import { DataStoreKeys } from "../../data-store/DataStoreKeys";

/** The `glass/general` settings the fake serves; `dataSubmissionsStore` is the switch (any text, to test a wrong one). */
export type FakeGeneral = { dataSubmissionsStore?: string } | undefined;

/** The data-submissions key, answered asynchronously (as over HTTP) and copied in and out (as JSON). */
export function fakeStore(
    initial: GlassDataSubmission[],
    modules: Pick<GlassModule, "id" | "name">[] = [],
    initialGeneral?: FakeGeneral
) {
    let stored: GlassDataSubmission[] = JSON.parse(JSON.stringify(initial));
    let writes = 0;
    let general = initialGeneral;
    const later = <T>(value: () => T) =>
        Future.fromPromise(new Promise<T>(resolve => setTimeout(() => resolve(value()), 5)));
    const read = () => later(() => JSON.parse(JSON.stringify(stored)) as GlassDataSubmission[]);
    const client = {
        getObject: (key: string) =>
            key === DataStoreKeys.GENERAL ? later(() => general) : Future.error(`Unexpected key ${key}`),
        listCollection: (key: string) => (key === DataStoreKeys.MODULES ? later(() => modules) : read()),
        getObjectsFilteredByProps: (_key: string, filters: Map<string, unknown>) =>
            read().map(list =>
                list.filter(ds =>
                    [...filters].every(([prop, value]) => ds[prop as keyof GlassDataSubmission] === value)
                )
            ),
        saveObject: (_key: string, value: GlassDataSubmission[]) =>
            later(() => {
                writes++;
                stored = JSON.parse(JSON.stringify(value));
            }),
    } as unknown as DataStoreClient;
    return {
        client,
        stored: () => stored,
        writes: () => writes,
        /** The switch changes in the settings, as it does when the cutover is done or undone. */
        setGeneral: (value: FakeGeneral) => {
            general = value;
        },
    };
}
