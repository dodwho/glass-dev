import * as references from "../../domain/entities/GlassMetadataReferences";
import { uploadsDHIS2Ids } from "../../data/repositories/GlassUploadsProgramRepository";
import { EGASP_FIELDS, getEgaspReliedOptionCodes } from "../../domain/usecases/data-entry/egasp/egaspChecks";
import {
    checkApproverMapping,
    collectReferenceIds,
    countryCaptureGroups,
    describeEarModule,
    findApproverMappingProblems,
    findMissing,
    findOptionDrift,
    findStageWriterProblems,
    StageSharing,
    submissionsProgramVerdict,
    submissionsStageReliance,
    toStageSharing,
    whoAdminGroupByModule,
} from "../utils/releasePreflightChecks";
import { AMC_MODULE_ID, AMR_INDIVIDUAL_MODULE_ID } from "../../domain/entities/GlassMetadataReferences";
import {
    dataSubmissionsProgramIds,
    RESERVED_EAR_WHO_STAGE,
    whoStageByModule,
} from "../../data/repositories/utils/dataSubmissionsProgram";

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
        expect(who?.stage).toBe(whoStageByModule.get(AMC_MODULE_ID));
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

describe("findApproverMappingProblems: a module's approver list against the groups that can write its WHO stage", () => {
    const stage = (module: string) => whoStageByModule.get(module) as string;
    const glassModule = (id: string, name: string, approvers: { id: string; name: string }[]) =>
        ({
            id,
            name,
            userGroups: { approveAccess: approvers, captureAccess: [], readAccess: [], confidentialAccess: [] },
        } as never);
    const sharing = (...writers: string[]) => ({
        publicAccess: "--------",
        userGroupAccesses: [
            ...writers.map(id => ({ id, access: "rwrw----" })),
            { id: "someReader1", access: "r-r-----" },
        ],
    });
    const amcAdmin = { id: "amcAdmin001", name: "AMR-AMC admin" };
    const countryGroup = { id: "amcCapture1", name: "AMR-AMC data capture" };

    it("finds nothing when each list equals the writers of its stage", () => {
        const modules = [glassModule(AMC_MODULE_ID, "AMC", [amcAdmin])];
        const only = new Map([[stage(AMC_MODULE_ID), sharing("amcAdmin001")]]);
        const problems = findApproverMappingProblems(modules, only);
        expect(problems.filter(problem => problem.includes("AMC"))).toEqual([]);
    });

    it("names a country group in the AMC list that cannot write the stage (the PROD finding)", () => {
        const modules = [glassModule(AMC_MODULE_ID, "AMC", [amcAdmin, countryGroup])];
        const problems = findApproverMappingProblems(
            modules,
            new Map([[stage(AMC_MODULE_ID), sharing("amcAdmin001")]])
        );
        expect(problems).toContain(
            `AMC (stage ${stage(
                AMC_MODULE_ID
            )}): approver AMR-AMC data capture (amcCapture1) cannot write the stage: its approve button would fail`
        );
    });

    it("names an Individual list that holds the AMR admin group, and the Individual admin group that is missing", () => {
        const modules = [
            glassModule(AMR_INDIVIDUAL_MODULE_ID, "AMR - Individual", [{ id: "amrAdmin001", name: "AMR-AMR admin" }]),
        ];
        const problems = findApproverMappingProblems(
            modules,
            new Map([[stage(AMR_INDIVIDUAL_MODULE_ID), sharing("indAdmin001")]])
        ).filter(problem => problem.includes("AMR - Individual"));
        expect(problems).toHaveLength(2);
        expect(problems.join("|")).toMatch(/approver AMR-AMR admin \(amrAdmin001\) cannot write the stage/);
        expect(problems.join("|")).toMatch(
            /group indAdmin001 can write the stage but is not in the module's approver list/
        );
    });

    it("reports a module that is missing, a stage whose sharing was not read, and a stage anyone can write", () => {
        const problems = findApproverMappingProblems(
            [glassModule(AMC_MODULE_ID, "AMC", [amcAdmin])],
            new Map([[stage(AMC_MODULE_ID), { publicAccess: "rwrw----", userGroupAccesses: [] }]])
        );
        expect(problems.some(problem => problem.includes("is not in glass/modules"))).toBe(true);
        expect(problems.some(problem => /AMC .*writable by everyone/.test(problem))).toBe(true);
        expect(
            problems.some(
                problem => /the stage sharing was not read/.test(problem) || /not in glass\/modules/.test(problem)
            )
        ).toBe(true);
    });
});

describe("findStageWriterProblems: who can really write each WHO decision stage", () => {
    const sharing = (groups: string[], users: string[] = [], publicAccess = "--------"): StageSharing => ({
        publicAccess,
        userGroupAccesses: [
            ...groups.map(id => ({ id, access: "rwrw----" })),
            { id: "someReader1", access: "r-r-----" },
        ],
        userAccesses: users.map(id => ({ id, access: "rwrw----" })),
    });
    const closed = sharing([]);
    const amcCountry = [...countryCaptureGroups.keys()][0] as string;
    /** Every module stage written by its own admin group only: the intended end state. */
    const clean = () =>
        new Map<string, StageSharing | undefined>(
            [...whoStageByModule.entries()].map(([module, stage]) => [
                stage,
                sharing([whoAdminGroupByModule.get(module) as string]),
            ])
        );
    const amcStage = whoStageByModule.get(AMC_MODULE_ID) as string;

    it("finds nothing when each stage is written by its module's admin group only and the old stage by nobody", () => {
        expect(findStageWriterProblems(clean(), closed)).toEqual([]);
    });

    it("names a country capture group with data write on a module stage, even when it is in the module's approver list", () => {
        const stages = clean();
        stages.set(amcStage, sharing([whoAdminGroupByModule.get(AMC_MODULE_ID) as string, amcCountry]));

        const problems = findStageWriterProblems(stages, closed);

        expect(problems).toHaveLength(1);
        expect(problems[0]).toMatch(
            new RegExp(`country capture group AMR-AMC data capture \\(${amcCountry}\\) can write it`)
        );
    });

    it("is the check the approver-list comparison cannot make: a country group listed AND given write passes that one", () => {
        const admin = whoAdminGroupByModule.get(AMC_MODULE_ID) as string;
        const modules = [
            {
                id: AMC_MODULE_ID,
                name: "AMC",
                userGroups: {
                    approveAccess: [
                        { id: admin, name: "AMR-AMC admin" },
                        { id: amcCountry, name: "AMR-AMC data capture" },
                    ],
                },
            },
        ] as never;
        const stages = clean();
        stages.set(amcStage, sharing([admin, amcCountry]));

        const amcOnly = (problems: string[]) => problems.filter(problem => problem.includes(amcStage));
        expect(amcOnly(findApproverMappingProblems(modules, stages))).toEqual([]);
        expect(amcOnly(findStageWriterProblems(stages, closed))).toHaveLength(1);
    });

    it("names another module's admin group on a stage (the Individual and AMR admin groups are not interchangeable)", () => {
        const stages = clean();
        stages.set(amcStage, sharing([whoAdminGroupByModule.get(AMC_MODULE_ID) as string, "indAdmin0001"]));

        expect(findStageWriterProblems(stages, closed)).toEqual([
            expect.stringMatching(/group indAdmin0001 can write it; only the module's admin group/),
        ]);
    });

    it("names an individual user with data write, and a read-only user is fine", () => {
        const stages = clean();
        stages.set(amcStage, {
            ...sharing([whoAdminGroupByModule.get(AMC_MODULE_ID) as string]),
            userAccesses: [
                { id: "userWriter01", access: "rwrw----" },
                { id: "userReader01", access: "r-r-----" },
            ],
        });

        const problems = findStageWriterProblems(stages, closed);

        expect(problems).toEqual([expect.stringMatching(/user userWriter01 can write it; no individual user may/)]);
    });

    it("names the module's own admin group when it cannot write its stage", () => {
        const stages = clean();
        stages.set(amcStage, sharing([]));

        expect(findStageWriterProblems(stages, closed)).toEqual([
            expect.stringMatching(/admin group .* cannot write it/),
        ]);
    });

    it.each([
        ["a country capture group", sharing([amcCountry]), /country capture group .* can still write it/],
        [
            "an admin group",
            sharing([whoAdminGroupByModule.get(AMC_MODULE_ID) as string]),
            /group .* can still write it/,
        ],
        ["an individual user", sharing([], ["userWriter01"]), /user userWriter01 can still write it/],
        ["everyone (public write)", sharing([], [], "rwrw----"), /writable by everyone/],
    ])("the closed first stage is not closed: %s can write it", (_name, legacy, message) => {
        expect(findStageWriterProblems(clean(), legacy)).toEqual([expect.stringMatching(message)]);
    });

    it("checks the stage reserved for EAR when it exists: nobody may write it, and an absent one is skipped", () => {
        expect(findStageWriterProblems(clean(), closed, undefined)).toEqual([]);
        expect(findStageWriterProblems(clean(), closed, closed)).toEqual([]);
        expect(findStageWriterProblems(clean(), closed, sharing([amcCountry], ["userWriter01"]))).toEqual([
            expect.stringMatching(/reserved for EAR.*country capture group .* nobody may/),
            expect.stringMatching(/reserved for EAR.*user userWriter01 .* nobody may/),
        ]);
    });

    it("reports a sharing that was not read or cannot be read exactly, never a pass", () => {
        const stages = clean();
        stages.set(amcStage, undefined);
        expect(findStageWriterProblems(stages, undefined)).toEqual([
            expect.stringMatching(/the stage sharing was not read/),
            expect.stringMatching(/closed first stage .*the stage sharing was not read/),
        ]);

        const noUsers = clean();
        noUsers.set(amcStage, { publicAccess: "--------", userGroupAccesses: [] });
        expect(findStageWriterProblems(noUsers, closed)).toEqual([
            expect.stringMatching(/individual user sharing could not be read exactly/),
        ]);

        const garbled = clean();
        garbled.set(amcStage, { ...sharing([]), userGroupAccesses: [{ id: "g", access: "yes" }] });
        expect(findStageWriterProblems(garbled, closed)).toEqual([
            expect.stringMatching(/user group sharing could not be read exactly/),
        ]);
    });
});

describe("toStageSharing: both shapes DHIS2 can return", () => {
    it("reads the flat fields, and the sharing object when the flat ones are absent", () => {
        expect(toStageSharing({ publicAccess: "--------", userGroupAccesses: [], userAccesses: [] })).toEqual({
            publicAccess: "--------",
            userGroupAccesses: [],
            userAccesses: [],
        });
        expect(
            toStageSharing({
                sharing: {
                    public: "--------",
                    userGroups: { g1: { id: "g1", access: "rwrw----" } },
                    users: { u1: { id: "u1", access: "r-r-----" } },
                },
            })
        ).toEqual({
            publicAccess: "--------",
            userGroupAccesses: [{ id: "g1", access: "rwrw----" }],
            userAccesses: [{ id: "u1", access: "r-r-----" }],
        });
    });

    it("leaves an absent shape unreadable (undefined fields), and a non-object as nothing", () => {
        expect(toStageSharing({})).toEqual({
            publicAccess: undefined,
            userGroupAccesses: undefined,
            userAccesses: undefined,
        });
        expect(toStageSharing(undefined)).toBeUndefined();
    });
});

describe("describeEarModule: which module is EAR, and whether it has a WHO stage", () => {
    const module = (id: string, name: string) => ({ id, name } as never);

    it("names the EAR module and says it has no stage", () => {
        expect(describeEarModule([module("earModule01", "EAR"), module(AMC_MODULE_ID, "AMC")])).toMatch(
            /EAR module is earModule01 and has no WHO decision stage/
        );
    });

    it("refuses to guess when none or several modules are named EAR", () => {
        expect(describeEarModule([module(AMC_MODULE_ID, "AMC")])).toMatch(/0 modules .* named EAR/);
        expect(describeEarModule([module("a", "EAR"), module("b", "EAR")])).toMatch(/2 modules .* named EAR/);
    });
});

describe("checkApproverMapping: the writer check does not depend on glass/modules (F1)", () => {
    const sharing = (groups: string[]): StageSharing => ({
        publicAccess: "--------",
        userGroupAccesses: groups.map(id => ({ id, access: "rwrw----" })),
        userAccesses: [],
    });
    const adminOf = (stage: string) => {
        const module = [...whoStageByModule.entries()].find(([, id]) => id === stage)?.[0] as string;
        return whoAdminGroupByModule.get(module) as string;
    };
    /** Each module stage written by its own admin group; the old and the reserved EAR stage by nobody. */
    const cleanReader = async (stage: string) =>
        stage === dataSubmissionsProgramIds.legacyWhoStage || stage === RESERVED_EAR_WHO_STAGE
            ? sharing([])
            : sharing([adminOf(stage)]);
    const modulesList = [...whoStageByModule.entries()].map(([id]) => ({
        id,
        name: id,
        userGroups: { approveAccess: [{ id: whoAdminGroupByModule.get(id), name: "admin" }] },
    }));
    const amcStage = whoStageByModule.get(AMC_MODULE_ID) as string;
    const countryWrites = async (stage: string) =>
        stage === amcStage
            ? sharing([adminOf(stage), [...countryCaptureGroups.keys()][0] as string])
            : cleanReader(stage);
    const unreadable = async () => undefined;
    /** What release_preflight prints for the program check while the switch is "datastore" (Tracker OFF). */
    const passesWhileOff = (result: { writers: string[]; mapping: string[] }) =>
        submissionsProgramVerdict("datastore", result.mapping).ok && result.writers.length === 0;

    it("passes when every stage is clean and glass/modules is a list", async () => {
        const result = await checkApproverMapping(async () => modulesList, cleanReader);

        expect(result.writers).toEqual([]);
        expect(passesWhileOff(result)).toBe(true);
        expect(result.info).toMatch(/EAR/);
    });

    it.each([
        ["the read throws", () => Promise.reject(new Error("HTTP 500"))],
        ["the key is absent (undefined)", async () => undefined],
        ["the key is null", async () => null],
        ["the value is an object, not a list", async () => ({ modules: [] })],
        ["the value is a string", async () => "modules"],
    ])(
        "fails while the switch is OFF when stage sharing is unreadable and glass/modules is bad: %s",
        async (_name, read) => {
            const result = await checkApproverMapping(read as () => Promise<unknown>, unreadable);

            expect(result.writers).toHaveLength(whoStageByModule.size + 1);
            expect(result.writers.every(problem => /the stage sharing was not read/.test(problem))).toBe(true);
            expect(passesWhileOff(result)).toBe(false);
        }
    );

    it.each([
        ["the read throws", () => Promise.reject(new Error("HTTP 500"))],
        ["the value is not a list", async () => ({})],
    ])("still names a country group with write when glass/modules is bad: %s", async (_name, read) => {
        const result = await checkApproverMapping(read as () => Promise<unknown>, countryWrites);

        expect(result.writers).toEqual([expect.stringMatching(/country capture group AMR-AMC data capture/)]);
        expect(result.mapping).toHaveLength(1);
        expect(passesWhileOff(result)).toBe(false);
    });

    it("keeps the writer verdict clean when only glass/modules is bad: the approver lists are reported, the writers are known", async () => {
        const result = await checkApproverMapping(() => Promise.reject(new Error("HTTP 500")), cleanReader);

        expect(result.writers).toEqual([]);
        expect(result.mapping).toEqual([expect.stringMatching(/approver lists could not be checked: HTTP 500/)]);
    });

    it("treats a sharing read that throws as an unread stage, not as a pass and not as a crash", async () => {
        const result = await checkApproverMapping(
            async () => modulesList,
            () => Promise.reject(new Error("HTTP 403"))
        );

        expect(result.writers).toHaveLength(whoStageByModule.size + 1);
        expect(passesWhileOff(result)).toBe(false);
    });

    it("reads each stage once, whatever the state of glass/modules", async () => {
        const reads: string[] = [];
        await checkApproverMapping(
            () => Promise.reject(new Error("x")),
            async stage => {
                reads.push(stage);
                return cleanReader(stage);
            }
        );

        expect([...reads].sort()).toEqual(
            [...whoStageByModule.values(), dataSubmissionsProgramIds.legacyWhoStage, RESERVED_EAR_WHO_STAGE].sort()
        );
    });
});
