import { ExternalData } from "./ExternalData";

export interface SampleData extends ExternalData {
    // null is a blank cell or an absent column: no value, which is not the same as a real 0.
    NUMINFECTED: number | null;
    NUMSAMPLEDPATIENTS: number | null;
}

export const SAMPLE_COUNT_COLUMNS = ["NUMINFECTED", "NUMSAMPLEDPATIENTS"] as const;
