import { vi } from "vitest";
import { Future } from "../../../domain/entities/Future";
import {
    GlassDataSubmission,
    isSubmissionNotPrepared,
    submissionNotPreparedMessage,
} from "../../../domain/entities/GlassDataSubmission";
import { DataStoreClient } from "../../data-store/DataStoreClient";
import { GlassDataSubmissionSelectedRepository } from "../GlassDataSubmissionSelectedRepository";
import { GlassDataSubmissionsRepository } from "../../../domain/repositories/GlassDataSubmissionRepository";
import { GlassDataSubmissionProgramRepository } from "../GlassDataSubmissionProgramRepository";
import { fakeProgram, FakeOptions } from "./fakeSubmissionsProgram";
import { submission } from "./glassDataSubmissionsContract";

// Under metadata-first a country account cannot create a submission entity: DHIS2 refuses the create with E1001 and
// stores nothing. When the submission was not prepared by the GLASS team, the country must get one clear message, never
// the server's text, and nothing may be created, retried or replaced by a random-id fallback.

const noModules = { listCollection: () => Future.success([]) } as unknown as DataStoreClient;
const candidate = (period: string) => submission(`candidate${period}`, { period });

function repositoryFor(program: ReturnType<typeof fakeProgram>) {
    return new GlassDataSubmissionProgramRepository(program.api, noModules, [0, 0], [0, 0]);
}

/** A country account: every create is refused with E5000 listed first, then E1001 (lab MF-1, P4). */
const COUNTRY: FakeOptions = { refuseCreate: { codes: ["E5000", "E1001"] } };
const programWith = (options: FakeOptions = {}, initial: GlassDataSubmission[] = []) => fakeProgram(initial, options);

describe("GlassDataSubmissionProgramRepository: a country asks for a submission that was not prepared", () => {
    it("country, submission present: returns it and posts nothing", async () => {
        const program = programWith(COUNTRY, [submission("stored2024", { period: "2024" })]);

        const result = await repositoryFor(program).getOrCreate(candidate("2024")).toPromise();

        expect(result.id).toBe("stored2024");
        expect(program.requests.posts).toHaveLength(0);
    });

    it("country, submission missing: the message is the not-prepared one, with no server text", async () => {
        const program = programWith(COUNTRY);

        const result = await repositoryFor(program).getOrCreate(candidate("2024")).runAsync();

        expect(result.error).toBe(submissionNotPreparedMessage());
        expect(isSubmissionNotPrepared(result.error as string)).toBe(true);
        expect(result.error).not.toMatch(/E1001|E5000|refused|Data submission/);
    });

    it("country, submission missing: one refused post, nothing stored, no retry, no random-id fallback", async () => {
        const program = programWith(COUNTRY);

        await repositoryFor(program).getOrCreate(candidate("2024")).runAsync();

        expect(program.requests.posts).toHaveLength(1);
        expect(program.stored()).toEqual([]);
    });

    it("the refusal is recognised by its error code in any position, not by the message text", async () => {
        const program = programWith({ refuseCreate: { codes: ["E1001"] } });

        const result = await repositoryFor(program).getOrCreate(candidate("2024")).runAsync();

        expect(result.error).toBe(submissionNotPreparedMessage());
    });

    it("another refusal (E5000 alone) is still a plain 'not saved' and not the not-prepared message", async () => {
        const program = programWith({ refuseCreate: { codes: ["E5000"] } });

        const result = await repositoryFor(program).getOrCreate(candidate("2024")).runAsync();

        expect(isSubmissionNotPrepared(result.error as string)).toBe(false);
        expect(result.error).toContain("was not saved");
    });

    it("E1001 but the submission can be read afterwards: returns it, not the message", async () => {
        // Another caller (a WHO tool) stores it between our read and our refused post.
        const stored = submission("storedByWho", { period: "2024" });
        const program = programWith({ ...COUNTRY, createdByOtherTab: stored });

        const result = await repositoryFor(program).getOrCreate(candidate("2024")).runAsync();

        expect(result.error).toBeUndefined();
        expect(result.data?.id).toBe("storedByWho");
    });

    it("WHO or admin account (create allowed): a missing submission is still created", async () => {
        const program = programWith();

        const result = await repositoryFor(program).getOrCreate(candidate("2024")).toPromise();

        expect(program.requests.posts).toHaveLength(1);
        expect(program.stored().map(item => item.period)).toEqual(["2024"]);
        expect(result.period).toBe("2024");
    });
});

describe("GlassDataSubmissionProgramRepository.saveMultiple (History): several periods, one or more not prepared", () => {
    const periods = ["2025", "2024", "2023"];

    it("country, all periods present: succeeds and posts nothing", async () => {
        const program = programWith(
            COUNTRY,
            periods.map(period => submission(`stored${period}`, { period }))
        );

        const result = await repositoryFor(program).saveMultiple(periods.map(candidate)).runAsync();

        expect(result.error).toBeUndefined();
        expect(program.requests.posts).toHaveLength(0);
    });

    it("country, one period missing among present ones: the not-prepared message, the present ones untouched", async () => {
        const program = programWith(COUNTRY, [
            submission("stored2025", { period: "2025" }),
            submission("stored2023", { period: "2023" }),
        ]);

        const result = await repositoryFor(program).saveMultiple(periods.map(candidate)).runAsync();

        expect(result.error).toBe(submissionNotPreparedMessage());
        expect(program.requests.posts).toHaveLength(1);
        expect(program.stored().map(item => item.id)).toEqual(["stored2025", "stored2023"]);
    });

    it("country, several periods missing: stops at the first refusal, so only one create is attempted", async () => {
        const program = programWith(COUNTRY, [submission("stored2025", { period: "2025" })]);

        const result = await repositoryFor(program).saveMultiple(periods.map(candidate)).runAsync();

        expect(result.error).toBe(submissionNotPreparedMessage());
        expect(program.requests.posts).toHaveLength(1);
        expect(program.stored().map(item => item.period)).toEqual(["2025"]);
    });

    it("WHO or admin account: every missing period is created, none is skipped", async () => {
        const program = programWith({}, [submission("stored2024", { period: "2024" })]);

        const result = await repositoryFor(program).saveMultiple(periods.map(candidate)).runAsync();

        expect(result.error).toBeUndefined();
        expect(program.stored().map(item => item.period)).toEqual(["2024", "2025", "2023"]);
    });
});

describe("switch OFF (dataSubmissionsStore is the DataStore): the not-prepared rule is never reached", () => {
    it("a create goes to the DataStore adapter; the program adapter is not asked and its refusal never shows", async () => {
        const stored = submission("dataStoreId", { period: "2024" });
        const dataStoreAdapter = {
            getOrCreate: () => Future.success(stored),
        } as unknown as GlassDataSubmissionsRepository;
        const programAdapter = {
            getOrCreate: vi.fn(() => Future.error(submissionNotPreparedMessage())),
        } as unknown as GlassDataSubmissionsRepository;
        const settings = { getObject: () => Future.success({ countryLevel: 3 }) } as unknown as DataStoreClient;
        const selected = new GlassDataSubmissionSelectedRepository(settings, dataStoreAdapter, programAdapter);

        const result = await selected.getOrCreate(candidate("2024")).runAsync();

        expect(result.data?.id).toBe("dataStoreId");
        expect(programAdapter.getOrCreate).not.toHaveBeenCalled();
    });
});
