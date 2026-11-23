/**
 * Why the submissions migration must not write, or undefined when it may. Once the app uses the program
 * (`dataSubmissionsStore` in `glass/general` is "program"), the DataStore list is no longer updated, so copying it
 * would send stale statuses into the program.
 */
export function submissionsMigrationWriteRefusal(dataSubmissionsStore: unknown): string | undefined {
    return dataSubmissionsStore === "program"
        ? "Not run: the app already uses the program (glass/general dataSubmissionsStore), so the DataStore copy may be stale"
        : undefined;
}
