import { Future } from "../../entities/Future";
import { BlockedDataSubmission, DataSubmissionsRead, GlassDataSubmission } from "../../entities/GlassDataSubmission";
import { GlassDataSubmissionsRepository } from "../../repositories/GlassDataSubmissionRepository";
import { getCurrentOpenQuarterlyPeriod, getCurrentOpenYearlyPeriod } from "../../../utils/currentPeriodHelper";
import { GetOpenDataSubmissionsByOUUseCase } from "../GetOpenDataSubmissionsByOUUseCase";

/*
 * The landing page asks for the open year and the open quarter and joins the answers. One blocked submission is part of
 * the answer, not a failure of it (MF-10).
 */

const submission = (id: string, period: string): GlassDataSubmission => ({
    id,
    module: "AMC",
    orgUnit: "ou1",
    period,
    status: "NOT_COMPLETED",
    statusHistory: [],
});
const blockedOf = (id: string, period: string): BlockedDataSubmission => ({
    id,
    module: "AMC",
    orgUnit: "ou1",
    period,
    diagnostic: `Data submission ${id}: a status change was deleted`,
});

function repositoryWith(byPeriod: Record<string, Future<string, DataSubmissionsRead>>) {
    const asked: string[] = [];
    const repository = {
        getOpenDataSubmissionsByOU: (_orgUnit: string, period: string) => {
            asked.push(period);
            return byPeriod[period] ?? Future.success({ submissions: [], blocked: [] });
        },
    } as unknown as GlassDataSubmissionsRepository;
    return { repository, asked };
}

describe("GetOpenDataSubmissionsByOUUseCase", () => {
    const year = getCurrentOpenYearlyPeriod();
    const quarter = getCurrentOpenQuarterlyPeriod();

    it("joins the submissions and the blocked submissions of the open year and the open quarter", async () => {
        const { repository, asked } = repositoryWith({
            [year]: Future.success({ submissions: [submission("y1", year)], blocked: [blockedOf("by", year)] }),
            [quarter]: Future.success({
                submissions: [submission("q1", quarter)],
                blocked: [blockedOf("bq", quarter)],
            }),
        });

        const result = await new GetOpenDataSubmissionsByOUUseCase(repository).execute("ou1").runAsync();

        expect(asked).toEqual([year, quarter]);
        expect(result.error).toBeUndefined();
        expect(result.data?.submissions.map(item => item.id)).toEqual(["y1", "q1"]);
        expect(result.data?.blocked.map(item => item.id)).toEqual(["by", "bq"]);
    });

    it("hands the reference and the full diagnostic on for WHO/admin tools, unchanged", async () => {
        const { repository } = repositoryWith({
            [year]: Future.success({ submissions: [], blocked: [blockedOf("by", year)] }),
        });

        const result = await new GetOpenDataSubmissionsByOUUseCase(repository).execute("ou1").runAsync();

        expect(result.data?.blocked).toEqual([blockedOf("by", year)]);
    });

    it("still fails when a read fails (an entity whose key cannot be believed, R-27)", async () => {
        const { repository } = repositoryWith({
            [quarter]: Future.error("Data submission edited1234: its key names another org unit"),
        });

        const result = await new GetOpenDataSubmissionsByOUUseCase(repository).execute("ou1").runAsync();

        expect(result.data).toBeUndefined();
        expect(result.error).toContain("edited1234");
    });
});
