export interface TrackerImportErrorReport {
    message: string;
    errorCode: string;
    uid: string;
}

export interface TrackerImportStats {
    created: number;
    updated: number;
    deleted: number;
    ignored: number;
    total: number;
}

interface TrackerImportTypeReport {
    objectReports: { uid: string }[];
}

/** The outcome of a tracker import, as far as the domain needs to know about it. */
export interface TrackerImportResult {
    status: "OK" | "ERROR" | "WARNING";
    message: string;
    stats: TrackerImportStats;
    validationReport: {
        errorReports: TrackerImportErrorReport[];
        warningReports: TrackerImportErrorReport[];
    };
    bundleReport: {
        typeReportMap: {
            EVENT: TrackerImportTypeReport;
            TRACKED_ENTITY: TrackerImportTypeReport;
        };
    };
}

/**
 * The message of the report the app puts in place of a background job's summary when DHIS2 says the job completed
 * but gives no summary. That report is not DHIS2's: its zero counts and ERROR status say nothing about what was saved.
 */
export const JOB_SUMMARY_MISSING_MESSAGE = "An unexpected error occured when importing tracker";

/** True for that stand-in report (a real DHIS2 error report always has an error code). */
export function isMissingJobSummary(result: TrackerImportResult): boolean {
    const errorReports = result.validationReport?.errorReports ?? [];
    return (
        result.status === "ERROR" &&
        errorReports.length === 1 &&
        errorReports[0]?.message === JOB_SUMMARY_MISSING_MESSAGE &&
        !errorReports[0]?.errorCode
    );
}
