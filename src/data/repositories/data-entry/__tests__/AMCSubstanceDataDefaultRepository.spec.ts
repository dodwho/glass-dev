import { vi } from "vitest";
import { D2Api } from "@eyeseetea/d2-api/2.41";
import { AMCSubstanceDataDefaultRepository } from "../AMCSubstanceDataDefaultRepository";

type PagedEvents = (orgUnit: string, program: string, period: string) => { toPromise: () => Promise<unknown[]> };

describe("AMCSubstanceDataDefaultRepository: events of a program and period", () => {
    it("reads every page in a total order (creation time, then uid)", async () => {
        const get = vi.fn((params: { page: number; pageSize: number; order?: string }) => ({
            getData: async () => ({ page: params.page, pageSize: params.pageSize, total: 300, instances: [] }),
        }));
        const api = { tracker: { events: { get } } } as unknown as D2Api;
        const repository = new AMCSubstanceDataDefaultRepository(api) as unknown as {
            getAllD2EventsFromProgramByPeriod: PagedEvents;
        };

        await repository.getAllD2EventsFromProgramByPeriod("FRA", "programId", "2024").toPromise();

        expect(get.mock.calls.map(([params]) => params.page)).toEqual([1, 2]);
        for (const [params] of get.mock.calls) expect(params.order).toBe("createdAt:asc,event:asc");
    });
});
