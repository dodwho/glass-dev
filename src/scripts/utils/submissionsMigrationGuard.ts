import { stageOfStatusChange } from "../../data/repositories/utils/dataSubmissionsProgram";
import { GlassDataSubmission } from "../../domain/entities/GlassDataSubmission";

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

/**
 * What the source holds for the EAR module, found by its name in `glass/modules` (never by a remembered id): EAR has no WHO
 * decision stage, so a submission of it that holds a WHO decision stops the migration (`findDataSubmissionProblems`) and its
 * decision is kept, not dropped. This line says which id was found and how many such submissions there are, so the stop is
 * explained and the EAR module id is verified from the data actually migrated.
 */
export function earSubmissionsSummary(
    submissions: Pick<GlassDataSubmission, "module" | "statusHistory">[],
    modules: { id: string; name: string }[],
    hasWhoStage: (moduleId: string) => boolean
): string {
    const ear = modules.filter(item => item.name === "EAR");
    if (ear.length !== 1)
        return `EAR: ${ear.length} modules in glass/modules are named EAR, not exactly one: the module cannot be identified`;
    const id = ear[0]?.id ?? "";
    const own = submissions.filter(item => item.module === id);
    const withDecision = own.filter(item => item.statusHistory.some(change => stageOfStatusChange(change) === "WHO"));
    return (
        `EAR: module ${id}, ${own.length} submissions, ${withDecision.length} with a WHO decision` +
        (hasWhoStage(id)
            ? " (the module has a WHO decision stage)"
            : withDecision.length > 0
            ? ": the migration stops on them, nothing is dropped"
            : ": none, so none is stopped")
    );
}
