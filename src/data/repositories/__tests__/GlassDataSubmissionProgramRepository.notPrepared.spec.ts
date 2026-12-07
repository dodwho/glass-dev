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

// Tracker mode, decision 7 Dec 2026: a page load never creates a submission, for any account. A key that was read and is
// absent is "not prepared"; a read that failed or was refused is an error of its own and is never reported as absent.

const noModules = { listCollection: () => Future.success([]) } as unknown as DataStoreClient;
const candidate = (period: string) => submission(`candidate${period}`, { period });

function repositoryFor(program: ReturnType<typeof fakeProgram>) {
    return new GlassDataSubmissionProgramRepository(program.api, noModules, [0, 0], [0, 0]);
}

/** A country account: every create would be refused with E5000 listed first, then E1001 (lab MF-1, P4). */
const COUNTRY: FakeOptions = { refuseCreate: { codes: ["E5000", "E1001"] } };
/** An admin account: DHIS2 would accept a create. The page load must still not make one. */
const ADMIN: FakeOptions = {};
const accounts: [string, FakeOptions][] = [
    ["country account", COUNTRY],
    ["admin account (create allowed)", ADMIN],
];
const programWith = (options: FakeOptions = {}, initial: GlassDataSubmission[] = []) => fakeProgram(initial, options);

describe.each(accounts)("getOrCreate on a page load, %s", (_name, options) => {
    it("submission present: returns it and posts nothing", async () => {
        const program = programWith(options, [submission("stored2024", { period: "2024" })]);

        const result = await repositoryFor(program).getOrCreate(candidate("2024")).toPromise();

        expect(result.id).toBe("stored2024");
        expect(program.writes()).toBe(0);
    });

    it("key read and absent: the not-prepared message, no server text, zero POSTs, nothing stored", async () => {
        const program = programWith(options);

        const result = await repositoryFor(program).getOrCreate(candidate("2024")).runAsync();

        expect(result.error).toBe(submissionNotPreparedMessage());
        expect(result.error).not.toMatch(/E1001|E5000|refused|Data submission/);
        expect(program.writes()).toBe(0);
        expect(program.stored()).toEqual([]);
    });

    it("the read fails (no answer): an error that is not the not-prepared message, zero POSTs", async () => {
        const program = programWith({ ...options, searchFails: () => true });

        const result = await repositoryFor(program).getOrCreate(candidate("2024")).runAsync();

        expect(result.error).toBeTruthy();
        expect(isSubmissionNotPrepared(result.error as string)).toBe(false);
        expect(program.writes()).toBe(0);
    });

    it("the read is refused (403, org unit out of the user's scope): an error, not 'not prepared', zero POSTs", async () => {
        const program = programWith({ ...options, searchableOrgUnits: ["somewhereElse"] });

        const result = await repositoryFor(program).getOrCreate(candidate("2024")).runAsync();

        expect(result.error).toBeTruthy();
        expect(isSubmissionNotPrepared(result.error as string)).toBe(false);
        expect(program.writes()).toBe(0);
    });
});

describe.each(accounts)("saveMultiple (History) on a page load, %s", (_name, options) => {
    const periods = ["2025", "2024", "2023"];

    it("all periods present: succeeds and posts nothing", async () => {
        const program = programWith(
            options,
            periods.map(period => submission(`stored${period}`, { period }))
        );

        const result = await repositoryFor(program).saveMultiple(periods.map(candidate)).runAsync();

        expect(result.error).toBeUndefined();
        expect(program.writes()).toBe(0);
    });

    it("one period missing among present ones: the not-prepared message, zero POSTs, the present ones untouched", async () => {
        const program = programWith(options, [
            submission("stored2025", { period: "2025" }),
            submission("stored2023", { period: "2023" }),
        ]);

        const result = await repositoryFor(program).saveMultiple(periods.map(candidate)).runAsync();

        expect(result.error).toBe(submissionNotPreparedMessage());
        expect(program.writes()).toBe(0);
        expect(program.stored().map(item => item.id)).toEqual(["stored2025", "stored2023"]);
    });

    it("several periods missing: the same one message, zero POSTs", async () => {
        const program = programWith(options, [submission("stored2025", { period: "2025" })]);

        const result = await repositoryFor(program).saveMultiple(periods.map(candidate)).runAsync();

        expect(result.error).toBe(submissionNotPreparedMessage());
        expect(program.writes()).toBe(0);
        expect(program.stored().map(item => item.period)).toEqual(["2025"]);
    });

    it("the read fails: an error that is not the not-prepared message, zero POSTs", async () => {
        const program = programWith({ ...options, searchFails: () => true }, [
            submission("stored2025", { period: "2025" }),
        ]);

        const result = await repositoryFor(program).saveMultiple(periods.map(candidate)).runAsync();

        expect(result.error).toBeTruthy();
        expect(isSubmissionNotPrepared(result.error as string)).toBe(false);
        expect(program.writes()).toBe(0);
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
