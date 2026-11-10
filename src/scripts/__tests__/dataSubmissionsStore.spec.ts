import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const scriptsDir = path.resolve(__dirname, "..");

describe("scripts and the data submissions store", () => {
    it("no script builds the DataStore repository itself, so all follow the dataSubmissionsStore setting", () => {
        const files = readdirSync(scriptsDir, { recursive: true, encoding: "utf8" })
            .filter(file => file.endsWith(".ts") && !file.includes("__tests__"))
            .map(file => path.join(scriptsDir, file));

        const offenders = files.filter(file =>
            readFileSync(file, "utf8").includes("GlassDataSubmissionsDefaultRepository")
        );

        expect(files.length).toBeGreaterThan(10);
        expect(offenders.map(file => path.basename(file))).toEqual([]);
    });
});
