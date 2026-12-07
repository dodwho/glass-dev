import { UseCase } from "../UseCase";
import { getCurrentOpenQuarterlyPeriod, getCurrentOpenYearlyPeriod } from "../../utils/currentPeriodHelper";
import { Future, FutureData } from "../entities/Future";
import { DataSubmissionsRead } from "../entities/GlassDataSubmission";
import { GlassDataSubmissionsRepository } from "../repositories/GlassDataSubmissionRepository";

export class GetOpenDataSubmissionsByOUUseCase implements UseCase {
    constructor(private glassDataSubmissionRepository: GlassDataSubmissionsRepository) {}

    public execute(orgUnit: string): FutureData<DataSubmissionsRead> {
        //Open Data Submissions are for the previous year and quarter
        return Future.joinObj({
            yearlyDataSubmissions: this.glassDataSubmissionRepository.getOpenDataSubmissionsByOU(
                orgUnit,
                getCurrentOpenYearlyPeriod()
            ),
            quarterlyDataSubmissions: this.glassDataSubmissionRepository.getOpenDataSubmissionsByOU(
                orgUnit,
                getCurrentOpenQuarterlyPeriod()
            ),
        }).flatMap(({ yearlyDataSubmissions, quarterlyDataSubmissions }) => {
            return Future.success({
                submissions: [...yearlyDataSubmissions.submissions, ...quarterlyDataSubmissions.submissions],
                blocked: [...yearlyDataSubmissions.blocked, ...quarterlyDataSubmissions.blocked],
            });
        });
    }
}
