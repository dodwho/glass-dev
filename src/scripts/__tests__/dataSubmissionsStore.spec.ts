import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const scriptsDir = path.resolve(__dirname, "..");
const srcDir = path.resolve(__dirname, "../..");

/** Every non-test source file under `src`, as a path relative to `src` with forward slashes. */
const sourceFiles = readdirSync(srcDir, { recursive: true, encoding: "utf8" })
    .map(file => file.replace(/\\/g, "/"))
    .filter(file => /\.tsx?$/.test(file) && !file.includes("__tests__") && !file.includes("locales/"));
const read = (file: string) => readFileSync(path.join(srcDir, file), "utf8");

/**
 * The one deliberate exception (W6): `yarn submissions-prepare-key` creates a key in the Tracker program whatever the
 * switch says, and reads the legacy DataStore copy to refuse a key that must be migrated instead. Only these three files.
 */
const PREPARE_KEY_CLI = [
    "scripts/submissions_prepare_key.ts",
    "scripts/utils/submissionsPrepareKey.ts",
    "scripts/utils/submissionsPrepareKeyRun.ts",
    // The bulk mode of the same command (`--from <readiness.json>`): the same reads and the same one create per key.
    "scripts/utils/submissionsPrepareBulk.ts",
];

/**
 * Read-only and WHO-only operator tools of the final safety package (7 Dec 2026). They build the Tracker repository
 * directly, like the prepare-key command. Only the readiness readers read the old DataStore key (GET only).
 */
const OPERATOR_TOOLS = [
    "scripts/consistency_diagnostics.ts",
    "scripts/submissions_readiness.ts",
    "scripts/repair_submission_status.ts",
    "scripts/utils/repairSubmissionStatus.ts",
    "scripts/utils/submissionsReadiness.ts",
    "scripts/utils/submissionsReadinessReaders.ts",
    "scripts/utils/submissionsReadinessRun.ts",
    "scripts/utils/submissionsReadinessTypes.ts",
];
const ALLOWED_ADAPTER_NAMERS = [...PREPARE_KEY_CLI, ...OPERATOR_TOOLS];
const LEGACY_KEY_READERS = ["scripts/utils/submissionsReadinessReaders.ts"];

describe("scripts and the data submissions store", () => {
    it("no script builds the DataStore repository itself, so all follow the dataSubmissionsStore setting", () => {
        const files = readdirSync(scriptsDir, { recursive: true, encoding: "utf8" })
            .filter(file => file.endsWith(".ts") && !file.includes("__tests__"))
            .map(file => path.join(scriptsDir, file));

        const offenders = files.filter(
            file =>
                readFileSync(file, "utf8").includes("GlassDataSubmissionsDefaultRepository") &&
                !ALLOWED_ADAPTER_NAMERS.includes(path.relative(srcDir, file).split(path.sep).join("/"))
        );

        expect(files.length).toBeGreaterThan(10);
        expect(offenders.map(file => path.basename(file))).toEqual([]);
    });

    it("every file that builds a submissions use case gets its repository from the selector", () => {
        const useCases =
            /new (GetSpecificDataSubmission|SetDataSubmissionStatus|SaveDataSubmissions|GetOpenDataSubmissionsByOU|GetDataSubmissionsByModuleAndOU|DeleteDocumentInfoByUploadId|GetGlassUploadsByDataSubmission|GetUploadsByDataSubmission)UseCase\(/;
        const builders = sourceFiles.filter(file => useCases.test(read(file)));

        expect(builders).toEqual(expect.arrayContaining(["CompositionRoot.ts", "scripts/cliAsyncDeletions.ts"]));
        expect(builders.filter(file => !read(file).includes("getGlassDataSubmissionRepository"))).toEqual([]);
    });
});

describe("the app and the stores", () => {
    const adapters = /GlassDataSubmissions?(Default|Program)Repository/;

    it("only the selector and the two adapters name an adapter: the webapp, the domain and the scripts never do", () => {
        const namers = sourceFiles.filter(file => adapters.test(read(file)));

        expect(namers.filter(file => !ALLOWED_ADAPTER_NAMERS.includes(file)).sort()).toEqual([
            "data/repositories/GlassDataSubmissionDefaultRepository.ts",
            "data/repositories/GlassDataSubmissionProgramRepository.ts",
            "data/repositories/GlassDataSubmissionSelectedRepository.ts",
        ]);
    });

    it("only the prepare-key command and the operator tools name the Tracker adapter, and none but the readers reads the DataStore key", () => {
        const namers = sourceFiles.filter(file => file.startsWith("scripts/") && adapters.test(read(file)));

        // Every file that names an adapter is on the lists; the lists hold no file that does not exist.
        expect(namers.filter(file => !ALLOWED_ADAPTER_NAMERS.includes(file)).sort()).toEqual([]);
        expect(ALLOWED_ADAPTER_NAMERS.filter(file => !sourceFiles.includes(file))).toEqual([]);
        expect(
            [...PREPARE_KEY_CLI, ...OPERATOR_TOOLS].filter(
                file => !LEGACY_KEY_READERS.includes(file) && read(file).includes("DataStoreKeys.DATA_SUBMISSIONS")
            )
        ).toEqual([]);
    });

    it("the DataStore key of the old store is read only by its adapter and by the migration, which reads it by design", () => {
        const readers = sourceFiles.filter(file => read(file).includes("DataStoreKeys.DATA_SUBMISSIONS"));

        expect(readers.sort()).toEqual([
            "data/repositories/GlassDataSubmissionDefaultRepository.ts",
            "scripts/submissions_datastore_to_program_migration.ts",
            ...LEGACY_KEY_READERS,
        ]);
    });
});
