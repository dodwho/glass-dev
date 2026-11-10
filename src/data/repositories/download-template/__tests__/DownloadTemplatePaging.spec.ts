import { vi } from "vitest";
import { D2Api } from "@eyeseetea/d2-api/2.41";
import { Instance } from "../../../entities/Instance";
import { DownloadTemplateDefaultRepository, getTeisFromApi } from "../DownloadTemplateDefaultRepository";

type Params = { page: number; pageSize: number; order?: unknown };

/** An API whose list endpoint answers 1,500 rows in pages of whatever size is asked, with no instances. */
function fakeList() {
    return vi.fn((params: Params) => ({
        getData: async () => ({ page: params.page, pageSize: params.pageSize, total: 1500, instances: [] }),
    }));
}

describe("download template: paged tracker reads", () => {
    it("reads the events of an org unit page by page in a total order (creation time, then uid)", async () => {
        const get = fakeList();
        const repository = new DownloadTemplateDefaultRepository(new Instance({ url: "https://dhis2.test" }));
        (repository as unknown as { api: unknown }).api = { tracker: { events: { get } } };
        const read = (
            repository as unknown as {
                getEventsForPopulatingBLTemplate: (...args: unknown[]) => Promise<unknown[]>;
            }
        ).getEventsForPopulatingBLTemplate;

        await read.call(repository, "programId", "orgUnitId", undefined, undefined);

        expect(get.mock.calls.map(([params]) => params.page)).toEqual([1, 2]);
        for (const [params] of get.mock.calls) expect(params.order).toBe("createdAt:asc,event:asc");
    });

    it("reads the tracked entities of an org unit page by page in a total order (creation time, then uid)", async () => {
        const get = fakeList();
        const api = { tracker: { trackedEntities: { get } } } as unknown as D2Api;

        await getTeisFromApi({
            api,
            program: { id: "programId" } as Parameters<typeof getTeisFromApi>[0]["program"],
            orgUnit: { id: "orgUnitId" },
            enrollmentStartDate: undefined,
            enrollmentEndDate: undefined,
        });

        expect(get.mock.calls.map(([params]) => params.page)).toEqual([1, 2]);
        for (const [params] of get.mock.calls) {
            expect(params.order).toEqual([
                { type: "field", field: "createdAt", direction: "asc" },
                { type: "field", field: "trackedEntity", direction: "asc" },
            ]);
        }
    });
});
