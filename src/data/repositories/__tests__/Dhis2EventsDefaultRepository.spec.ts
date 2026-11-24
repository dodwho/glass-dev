import { vi } from "vitest";
import { CancelableResponse } from "@eyeseetea/d2-api/repositories/CancelableResponse";
import { isMissingJobSummary } from "../../../domain/entities/data-entry/TrackerImportResult";
import { Instance } from "../../entities/Instance";
import { Dhis2EventsDefaultRepository, EGASP_EVENTS_PAGE_SIZE } from "../Dhis2EventsDefaultRepository";

type EventsPage = Awaited<ReturnType<Dhis2EventsDefaultRepository["getEGASPEvents"]>>;

function page(pageNumber: number, count: number): EventsPage {
    const instances = Array.from({ length: count }, (_, i) => ({ event: `p${pageNumber}e${i}` }));
    return { page: pageNumber, pageSize: EGASP_EVENTS_PAGE_SIZE, instances } as unknown as EventsPage;
}

describe("Dhis2EventsDefaultRepository.import", () => {
    async function postParams(options?: { skipRuleEngine?: boolean; validateOnly?: boolean }) {
        const repository = new Dhis2EventsDefaultRepository(new Instance({ url: "https://dhis2.test" }));
        const postAsync = vi.fn(() => ({
            getData: () => Promise.reject(new Error("stop after post")),
            cancel: () => undefined,
        }));
        (repository as unknown as { api: unknown }).api = { tracker: { postAsync } };
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        await repository
            .import({ events: [] }, "CREATE_AND_UPDATE", options)
            .toPromise()
            .catch(() => undefined);
        return (postAsync.mock.calls[0] as unknown[])[0];
    }

    it("posts with the rule engine on by default", async () => {
        expect(await postParams()).toEqual({ importStrategy: "CREATE_AND_UPDATE" });
    });

    it("skips the rule engine only when asked (EGASP)", async () => {
        expect(await postParams({ skipRuleEngine: true })).toEqual({
            importStrategy: "CREATE_AND_UPDATE",
            skipRuleEngine: true,
        });
        expect(await postParams({ skipRuleEngine: false })).toEqual({ importStrategy: "CREATE_AND_UPDATE" });
    });

    it("sends importMode VALIDATE (nothing stored) only when asked", async () => {
        expect(await postParams({ skipRuleEngine: true, validateOnly: true })).toEqual({
            importStrategy: "CREATE_AND_UPDATE",
            skipRuleEngine: true,
            importMode: "VALIDATE",
        });
        expect(await postParams({ validateOnly: false })).toEqual({ importStrategy: "CREATE_AND_UPDATE" });
    });

    it("a completed job with no summary gives the stand-in the B-15 import recognises as unreadable", async () => {
        const repository = new Dhis2EventsDefaultRepository(new Instance({ url: "https://dhis2.test" }));
        const answer = (data: unknown) =>
            CancelableResponse.build({ response: () => Promise.resolve({ status: 200, data, headers: {} } as any) });
        (repository as unknown as { api: unknown }).api = {
            tracker: { postAsync: () => answer({ response: { id: "job-1" } }) },
            request: ({ url }: { url: string }) =>
                answer(url.includes("/system/tasks/") ? [{ completed: true }] : null),
        };

        const result = await repository.import({ events: [] }, "CREATE_AND_UPDATE").toPromise();

        expect(isMissingJobSummary(result)).toBe(true);
    });
});

describe("Dhis2EventsDefaultRepository.getEGASPEvents", () => {
    it("pages in a total order (creation time, then uid) so no event is repeated or skipped", async () => {
        const repository = new Dhis2EventsDefaultRepository(new Instance({ url: "https://dhis2.test" }));
        const get = vi.fn(() => ({ getData: async () => page(2, 0) }));
        (repository as unknown as { api: unknown }).api = { tracker: { events: { get } } };

        await repository.getEGASPEvents("UGA", 2);

        expect(get).toHaveBeenCalledWith(
            expect.objectContaining({
                orgUnit: "UGA",
                page: 2,
                pageSize: EGASP_EVENTS_PAGE_SIZE,
                order: "createdAt:asc,event:asc",
            })
        );
    });
});

describe("Dhis2EventsDefaultRepository.getEGASPEventsByOrgUnit", () => {
    it("reads every page of the country's EGASP events, not only the first one", async () => {
        const repository = new Dhis2EventsDefaultRepository(new Instance({ url: "https://dhis2.test" }));
        const full = EGASP_EVENTS_PAGE_SIZE;
        const pages = [page(1, full), page(2, full), page(3, 17)];
        const getEGASPEvents = vi
            .spyOn(repository, "getEGASPEvents")
            .mockImplementation(async (_orgUnit, pageNumber) => pages[pageNumber - 1] ?? page(pageNumber, 0));

        const events = await repository.getEGASPEventsByOrgUnit("UGA").toPromise();

        expect(events).toHaveLength(2 * full + 17);
        expect(getEGASPEvents.mock.calls.map(([orgUnit, pageNumber]) => `${orgUnit}:${pageNumber}`)).toEqual([
            "UGA:1",
            "UGA:2",
            "UGA:3",
        ]);
    });

    it("asks for one more page when the last full page happens to end the list", async () => {
        const repository = new Dhis2EventsDefaultRepository(new Instance({ url: "https://dhis2.test" }));
        const getEGASPEvents = vi
            .spyOn(repository, "getEGASPEvents")
            .mockImplementation(async (_orgUnit, pageNumber) =>
                page(pageNumber, pageNumber === 1 ? EGASP_EVENTS_PAGE_SIZE : 0)
            );

        const events = await repository.getEGASPEventsByOrgUnit("UGA").toPromise();

        expect(events).toHaveLength(EGASP_EVENTS_PAGE_SIZE);
        expect(getEGASPEvents).toHaveBeenCalledTimes(2);
    });
});
