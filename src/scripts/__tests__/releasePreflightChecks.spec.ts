import * as references from "../../domain/entities/GlassMetadataReferences";
import { uploadsDHIS2Ids } from "../../data/repositories/GlassUploadsProgramRepository";
import { EGASP_FIELDS, getEgaspReliedOptionCodes } from "../../domain/usecases/data-entry/egasp/egaspChecks";
import {
    collectReferenceIds,
    findMissing,
    findOptionDrift,
    submissionsProgramVerdict,
    submissionsStageReliance,
} from "../utils/releasePreflightChecks";
import { dataSubmissionsProgramIds } from "../../data/repositories/utils/dataSubmissionsProgram";

describe("findOptionDrift", () => {
    const element = (id: string, codes?: string[]) => ({
        id,
        optionSet: codes ? { options: codes.map(code => ({ code })) } : undefined,
    });

    it("reports nothing when the fields and codes are all there", () => {
        const found = [element("a", ["1", "2", "9"]), element("b")];
        expect(findOptionDrift(found, ["a", "b"], { a: ["1", "9"] }, {})).toEqual([]);
    });

    it("reports a missing data element, a missing code and an element with no option set", () => {
        const found = [element("a", ["1", "2"]), element("b")];
        expect(findOptionDrift(found, ["a", "b", "c"], { a: ["1", "9"], b: ["1"], c: ["1"] }, { a: "retest" })).toEqual(
            ["c (c) is not in the program", "retest (a) lacks option codes: 9", "b (b) lacks option codes: 1"]
        );
    });
});

describe("getEgaspReliedOptionCodes", () => {
    it("lists the codes by data element id for fields, MIC 9999 and alert labels", () => {
        const codes = getEgaspReliedOptionCodes();

        expect(codes[EGASP_FIELDS.retest]).toEqual(["1", "2", "9"]);
        expect(codes[EGASP_FIELDS.azm]).toEqual(["9999"]);
        expect(Object.values(codes).filter(list => list.join() === "N,A,HA")).toHaveLength(12);
    });
});

describe("collectReferenceIds", () => {
    it("separates module ids from metadata ids and reads nested objects", () => {
        const { metadataIds, moduleIds } = collectReferenceIds({
            AMR_MODULE_ID: "AVnpk4xiXGG",
            EAR_PROGRAM_ID: "SQe26z0smFP",
            QUESTIONS: { communityPublic: "OyEpE54Ni9M" },
            NOT_AN_ID: "hello",
            A_NUMBER: 3,
        });

        expect(moduleIds).toEqual([{ name: "AMR_MODULE_ID", id: "AVnpk4xiXGG" }]);
        expect(metadataIds).toEqual([
            { name: "EAR_PROGRAM_ID", id: "SQe26z0smFP" },
            { name: "QUESTIONS.communityPublic", id: "OyEpE54Ni9M" },
        ]);
    });

    it("keeps instance-specific ids out of the ids checked on the server", () => {
        const { metadataIds, instanceSpecificIds } = collectReferenceIds({
            DEFAULT_CATEGORY_COMBO_ID: "bjDvmb4bfuf",
            EAR_PROGRAM_ID: "SQe26z0smFP",
        });

        expect(instanceSpecificIds).toEqual([{ name: "DEFAULT_CATEGORY_COMBO_ID", id: "bjDvmb4bfuf" }]);
        expect(metadataIds).toEqual([{ name: "EAR_PROGRAM_ID", id: "SQe26z0smFP" }]);
        expect(collectReferenceIds(references).metadataIds.map(({ name }) => name)).not.toContain(
            "DEFAULT_CATEGORY_COMBO_ID"
        );
    });

    it("finds every id in GlassMetadataReferences, including the 5 module ids", () => {
        const { metadataIds, moduleIds } = collectReferenceIds(references);

        expect(moduleIds.map(({ id }) => id).sort()).toEqual(
            ["AVnpk4xiXGG", "BVnik5xiXGJ", "CVVp44xiXGJ", "FVnpk6xiXGG", "IVnpk5xiXGG"].sort()
        );
        expect(metadataIds.map(({ id }) => id)).toEqual(
            expect.arrayContaining(["oo0bqS0AqMI", "mMAj6Gofe49", "OyEpE54Ni9M"])
        );
    });
});

describe("findMissing", () => {
    it("lists only the entries not found", () => {
        const expected = [
            { name: "a", id: "aaaaaaaaaaa" },
            { name: "b", id: "bbbbbbbbbbb" },
        ];

        expect(findMissing(expected, ["aaaaaaaaaaa"])).toEqual([{ name: "b", id: "bbbbbbbbbbb" }]);
        expect(findMissing(expected, ["aaaaaaaaaaa", "bbbbbbbbbbb"])).toEqual([]);
    });
});

describe("uploads program data elements", () => {
    it("include the three audit-trail data elements the release needs on every instance", () => {
        expect(uploadsDHIS2Ids).toMatchObject({
            deletionRequestedBy: "qROG1TPI09C",
            deletionRequestedAt: "EQ8KdQ0aaic",
            deletionReason: "m870FaDlihh",
        });
    });
});

describe("submissionsStageReliance", () => {
    const ids = dataSubmissionsProgramIds;

    it("lists what each stage must hold: the status elements and the codes the apps write", () => {
        const [country, who] = submissionsStageReliance();

        expect(country?.stage).toBe(ids.countryStage);
        expect(country?.dataElements).toEqual([ids.countryStatus, ids.previousStatus, ids.originalChangedBy]);
        expect(country?.codes[ids.countryStatus]).toEqual([
            "NOT_COMPLETED",
            "COMPLETE",
            "PENDING_APPROVAL",
            "PENDING_UPDATE_APPROVAL",
        ]);
        expect(who?.stage).toBe(ids.whoStage);
        expect(who?.dataElements).toEqual([ids.whoDecision, ids.decidedKey, ids.previousStatus, ids.originalChangedBy]);
        expect(who?.codes[ids.whoDecision]).toEqual([
            "APPROVED",
            "REJECTED",
            "UPDATE_REQUEST_ACCEPTED",
            "NOT_COMPLETED",
        ]);
        expect(who?.codes[ids.previousStatus]).toHaveLength(7);
    });
});

describe("submissionsProgramVerdict", () => {
    it("passes a complete program whatever the switch says", () => {
        expect(submissionsProgramVerdict(undefined, [])).toEqual({
            ok: true,
            lines: [expect.stringMatching(/^OK .*switch: datastore/)],
        });
        expect(submissionsProgramVerdict("program", [])).toEqual({
            ok: true,
            lines: [expect.stringMatching(/^OK .*switch: program/)],
        });
    });

    it("only warns about a missing program while the app still uses the DataStore", () => {
        const verdict = submissionsProgramVerdict("datastore", ["program tYrldPT7GdM is not on this instance"]);

        expect(verdict.ok).toBe(true);
        expect(verdict.lines[0]).toMatch(/^WARN .*must not be set to "program"/);
        expect(verdict.lines[1]).toContain("tYrldPT7GdM is not on this instance");
    });

    it("fails a missing program when the app already reads it, and an unknown switch value", () => {
        expect(submissionsProgramVerdict("program", ["x"]).ok).toBe(false);
        expect(submissionsProgramVerdict("program", ["x"]).lines[0]).toMatch(/^FAIL .*switch: program/);
        expect(submissionsProgramVerdict("tracker", []).ok).toBe(false);
        expect(submissionsProgramVerdict("tracker", []).lines[0]).toMatch(/^FAIL .*"tracker"/);
    });
});
