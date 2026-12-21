import { Future } from "../../../../domain/entities/Future";
import { GlassDataSubmissionProgramRepository } from "../../GlassDataSubmissionProgramRepository";
import { fakeProgram } from "../../__tests__/fakeSubmissionsProgram";
import { submission } from "../../__tests__/glassDataSubmissionsContract";
import { dataSubmissionKey } from "../dataSubmissionsProgram";
import { submissionEntityId } from "../submissionId";
import { isAttributeSearchRefusal, readAllPages } from "../wholeProgramRead";

const ROOT = "rootOrgUnit";

function stored(orgUnit: string) {
    const base = submission("x", { module: "AMC", orgUnit, period: "2024" });
    return { ...base, id: submissionEntityId(dataSubmissionKey(base)) };
}

async function snapshotWith(options: Parameters<typeof fakeProgram>[1]) {
    const program = fakeProgram([stored("ouA"), stored("ouB")], options);
    const repository = new GlassDataSubmissionProgramRepository(program.api, {} as never, [0, 0]);
    const result = await repository.readSnapshot().runAsync();
    const asked = program.requests.searches.map(search =>
        "organisationUnits" in search ? "level-1 org units" : `${search.ouMode} ${search.orgUnit ?? ""}`.trim()
    );
    return { program, result, asked: [...new Set(asked)] };
}

describe("reading the whole submissions program (migration and readiness)", () => {
    it("asks with ouMode=ALL only, where DHIS2 answers it (PREPROD, 8 Dec)", async () => {
        const { result, asked, program } = await snapshotWith({});

        expect(result.data?.entities.map(entity => entity.orgUnit).sort()).toEqual(["ouA", "ouB"]);
        expect(asked).toEqual(["ALL"]);
        expect(program.writes()).toBe(0);
    });

    it("after the 409 attribute rule, reads the descendants of the roots and gets every entity", async () => {
        const { result, asked, program } = await snapshotWith({
            attributeRule: { roots: [ROOT], descendantsAllowed: true },
        });

        expect(result.error).toBeUndefined();
        expect(result.data?.entities.map(entity => entity.orgUnit).sort()).toEqual(["ouA", "ouB"]);
        expect(asked).toEqual(["ALL", "level-1 org units", `DESCENDANTS ${ROOT}`]);
        expect(program.writes()).toBe(0);
    });

    it("joins several roots into one request", async () => {
        const { asked } = await snapshotWith({
            attributeRule: { roots: [ROOT, "secondRoot1"], descendantsAllowed: true },
        });

        expect(asked).toContain(`DESCENDANTS ${ROOT};secondRoot1`);
    });

    it("when DHIS2 refuses both forms, fails with both answers and what to do, and writes nothing", async () => {
        const { result, program } = await snapshotWith({
            attributeRule: { roots: [ROOT], descendantsAllowed: false },
        });

        expect(result.data).toBeUndefined();
        expect(result.error).toContain("would not list the whole program");
        expect(result.error).toContain("At least 1 attributes should be mentioned");
        expect(result.error).toContain("Nothing was written");
        expect(program.writes()).toBe(0);
    });

    it("never falls back for any other failure: a lost answer stays a failed read", async () => {
        const { result, asked } = await snapshotWith({
            attributeRule: { roots: [ROOT], descendantsAllowed: true },
            searchFails: params => params.ouMode === "ALL",
        });

        expect(result.error).toBeDefined();
        expect(asked).toEqual(["ALL"]);
    });

    it("recognises the rule by its message only", () => {
        const rule = "At least 1 attributes should be mentioned in the search criteria.";
        expect(isAttributeSearchRefusal(rule)).toBe(true);
        expect(isAttributeSearchRefusal({ response: { status: 409, data: { message: rule } } })).toBe(true);
        expect(isAttributeSearchRefusal("Organisation unit is not part of the search scope")).toBe(false);
        expect(isAttributeSearchRefusal(undefined)).toBe(false);
    });

    it("reads pages until a short page", async () => {
        const rows = [1, 2, 3, 4, 5];
        const pages: number[] = [];
        const all = await readAllPages(page => {
            pages.push(page);
            return Future.success(rows.slice((page - 1) * 2, page * 2));
        }, 2).toPromise();

        expect(all).toEqual(rows);
        expect(pages).toEqual([1, 2, 3]);
    });
});
