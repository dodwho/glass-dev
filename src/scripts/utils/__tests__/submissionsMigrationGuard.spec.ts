import { readFileSync } from "node:fs";
import path from "node:path";
import { earSubmissionsSummary, submissionsMigrationWriteRefusal } from "../submissionsMigrationGuard";

describe("submissionsMigrationWriteRefusal", () => {
    it("refuses to write once the app uses the program", () => {
        expect(submissionsMigrationWriteRefusal("program")).toContain("Not run: the app already uses the program");
    });

    it.each([undefined, "datastore"])("lets the migration write while the app uses the DataStore (%s)", store => {
        expect(submissionsMigrationWriteRefusal(store)).toBeUndefined();
    });

    it("the migration checks it on a write run, before it reads the DataStore list", () => {
        const script = readFileSync(
            path.resolve(__dirname, "../../submissions_datastore_to_program_migration.ts"),
            "utf8"
        );
        const guard = script.indexOf("submissionsMigrationWriteRefusal(general?.dataSubmissionsStore)");
        const commitBranch = script.lastIndexOf("if (args.commit && dataStore)", guard);
        const readList = script.indexOf("listCollection<GlassDataSubmission>(DataStoreKeys.DATA_SUBMISSIONS)");

        expect(commitBranch).toBeGreaterThan(-1);
        expect(guard).toBeGreaterThan(commitBranch);
        expect(readList).toBeGreaterThan(guard);
    });
});

describe("earSubmissionsSummary: the EAR module is found by name, and its WHO decisions are named, not dropped", () => {
    const modules = [
        { id: "earModule01", name: "EAR" },
        { id: "amcModule01", name: "AMC" },
    ];
    const submission = (module: string, ...to: string[]) => ({
        module,
        statusHistory: to.map(status => ({ to: status as never, changedAt: "2026-01-01T00:00:00.000Z" })),
    });
    const noStage = () => false;

    it("names the id found and counts EAR submissions and their WHO decisions", () => {
        const line = earSubmissionsSummary(
            [
                submission("earModule01", "COMPLETE", "PENDING_APPROVAL", "APPROVED"),
                submission("earModule01", "COMPLETE"),
                submission("amcModule01", "APPROVED"),
            ],
            modules,
            noStage
        );

        expect(line).toBe(
            "EAR: module earModule01, 2 submissions, 1 with a WHO decision: the migration stops on them, nothing is dropped"
        );
    });

    it("says none is stopped when no EAR submission holds a WHO decision", () => {
        expect(earSubmissionsSummary([submission("earModule01", "COMPLETE")], modules, noStage)).toMatch(
            /1 submissions, 0 with a WHO decision: none, so none is stopped/
        );
    });

    it("says so when the module has a stage, and refuses to guess when no or several modules are named EAR", () => {
        expect(earSubmissionsSummary([], modules, () => true)).toMatch(/the module has a WHO decision stage/);
        expect(earSubmissionsSummary([], [{ id: "a", name: "AMC" }], noStage)).toMatch(/0 modules .* named EAR/);
        expect(
            earSubmissionsSummary(
                [],
                [
                    { id: "a", name: "EAR" },
                    { id: "b", name: "EAR" },
                ],
                noStage
            )
        ).toMatch(/2 modules .* named EAR/);
    });
});
