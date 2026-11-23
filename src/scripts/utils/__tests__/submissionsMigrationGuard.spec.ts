import { readFileSync } from "node:fs";
import path from "node:path";
import { submissionsMigrationWriteRefusal } from "../submissionsMigrationGuard";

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
