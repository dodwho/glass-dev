export type GlassGeneralInfo = {
    countryLevel: number;
    enrolmentProgram: string;
    regionLevel: number;
    maxAttemptsForAsyncDeletions: number;
    maxAttemptsForAsyncUploads: number;
    uploadsMigrationCompleted?: boolean;
    uploadDateAddedToEventProgram?: boolean;
    /** Where data submissions are stored; missing means the DataStore. Switching it is the cutover (SUB-7). */
    dataSubmissionsStore?: "datastore" | "program";
};
