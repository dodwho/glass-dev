import _ from "lodash";
import { vi } from "vitest";
import { Future } from "../../../domain/entities/Future";
import {
    DataSubmissionStatusTypes,
    EDIT_MODE_STATUSES,
    GlassDataSubmission,
    StatusChange,
    submissionNotPreparedMessage,
} from "../../../domain/entities/GlassDataSubmission";
import { GlassModule } from "../../../domain/entities/GlassModule";
import { GlassUploads } from "../../../domain/entities/GlassUploads";
import { GlassDocumentsRepository } from "../../../domain/repositories/GlassDocumentsRepository";
import { GlassModuleRepository } from "../../../domain/repositories/GlassModuleRepository";
import { GlassUploadsRepository } from "../../../domain/repositories/GlassUploadsRepository";
import { InstanceRepository } from "../../../domain/repositories/InstanceRepository";
import { DeleteDocumentInfoByUploadIdUseCase } from "../../../domain/usecases/DeleteDocumentInfoByUploadIdUseCase";
import { GetDataSubmissionsByModuleAndOUUseCase } from "../../../domain/usecases/GetDataSubmissionsByModuleAndOUUseCase";
import { GetOpenDataSubmissionsByOUUseCase } from "../../../domain/usecases/GetOpenDataSubmissionsByOUUseCase";
import { GetSpecificDataSubmissionUseCase } from "../../../domain/usecases/GetSpecificDataSubmissionUseCase";
import { SaveDataSubmissionsUseCase } from "../../../domain/usecases/SaveDataSubmissionsUseCase";
import { SetDataSubmissionStatusUseCase } from "../../../domain/usecases/SetDataSubmissionStatusUseCase";
import { getCurrentOpenYearlyPeriod } from "../../../utils/currentPeriodHelper";
import { getGlassDataSubmissionRepository } from "../GlassDataSubmissionSelectedRepository";
import { AMC_MODULE_ID, EGASP_MODULE_ID } from "../../../domain/entities/GlassMetadataReferences";
import { dataSubmissionsProgramIds as ids, toTrackedEntity, whoStageOfModule } from "../utils/dataSubmissionsProgram";
import { fakeStore, FakeGeneral } from "./fakeSubmissionsDataStore";
import { FakeEntity, fakeProgram } from "./fakeSubmissionsProgram";
import { changedBy, submission } from "./glassDataSubmissionsContract";

/**
 * Everything that reads or writes a submission, run through the real use cases, the real selector and both real
 * adapters on in-memory fakes of DHIS2, with the switch `dataSubmissionsStore` set to "program" and to "datastore". Both
 * stores hold the same seed, so a write that went to the wrong one shows as a change in the store that must stay put.
 */
const STORES = ["program", "datastore"] as const;
type Store = typeof STORES[number];

const MODULES: Pick<GlassModule, "id" | "name">[] = [
    { id: AMC_MODULE_ID, name: "AMC" },
    { id: EGASP_MODULE_ID, name: "EGASP" },
];

const SUBMIT: StatusChange = { from: ["COMPLETE", "UPDATE_REQUEST_ACCEPTED"], to: "PENDING_APPROVAL" };
const REQUEST_UPDATE: StatusChange = { from: ["PENDING_APPROVAL", "APPROVED"], to: "PENDING_UPDATE_APPROVAL" };
const COMPLETE: StatusChange = { from: EDIT_MODE_STATUSES, to: "COMPLETE" };

const whoUser = { id: "whoUser1234", username: "who.admin" };

const WHO_STATUSES: DataSubmissionStatusTypes[] = ["APPROVED", "REJECTED", "UPDATE_REQUEST_ACCEPTED"];

/** The steps that lead to each status, as the app takes them. */
const PATH: Record<DataSubmissionStatusTypes, DataSubmissionStatusTypes[]> = {
    NOT_COMPLETED: ["NOT_COMPLETED"],
    COMPLETE: ["NOT_COMPLETED", "COMPLETE"],
    PENDING_APPROVAL: ["NOT_COMPLETED", "COMPLETE", "PENDING_APPROVAL"],
    APPROVED: ["NOT_COMPLETED", "COMPLETE", "PENDING_APPROVAL", "APPROVED"],
    REJECTED: ["NOT_COMPLETED", "COMPLETE", "PENDING_APPROVAL", "REJECTED"],
    PENDING_UPDATE_APPROVAL: ["NOT_COMPLETED", "COMPLETE", "PENDING_APPROVAL", "APPROVED", "PENDING_UPDATE_APPROVAL"],
    UPDATE_REQUEST_ACCEPTED: [
        "NOT_COMPLETED",
        "COMPLETE",
        "PENDING_APPROVAL",
        "APPROVED",
        "PENDING_UPDATE_APPROVAL",
        "UPDATE_REQUEST_ACCEPTED",
    ],
};

/** A submission in `status`, with the history that led there (WHO decisions made by the WHO user). */
function inStatus(status: DataSubmissionStatusTypes, overrides: Partial<GlassDataSubmission> = {}) {
    const statusHistory = PATH[status].map((to, index) => ({
        ...(index > 0
            ? { from: PATH[status][index - 1], changedBy: WHO_STATUSES.includes(to) ? whoUser : changedBy }
            : {}),
        to,
        changedAt: new Date(Date.UTC(2024, 1 + index, 1)).toISOString(),
    }));
    return submission("ds1", { module: AMC_MODULE_ID, status, statusHistory, ...overrides });
}

function setup(store: Store, initial: GlassDataSubmission[], general: FakeGeneral = { dataSubmissionsStore: store }) {
    const dataStore = fakeStore(initial, MODULES, general);
    const program = fakeProgram(initial);
    const repository = getGlassDataSubmissionRepository(program.api, dataStore.client);
    const stores = {
        program: { stored: program.stored, writes: program.writes },
        datastore: { stored: dataStore.stored, writes: dataStore.writes },
    };
    const other: Store = store === "program" ? "datastore" : "program";
    const otherBefore = JSON.stringify(stores[other].stored());
    return {
        repository,
        program,
        dataStore,
        active: stores[store],
        stores,
        /** True when nothing was written to the store the switch does not name. */
        otherUntouched: () => stores[other].writes() === 0 && JSON.stringify(stores[other].stored()) === otherBefore,
        setStatus: (id: string, change: StatusChange, by = changedBy) =>
            new SetDataSubmissionStatusUseCase(repository).execute(id, change, by).runAsync(),
    };
}

describe.each(STORES)("submissions with the switch on %s", store => {
    describe("country actions", () => {
        it("Submit: records PENDING_APPROVAL with who and when, in the named store only", async () => {
            const { setStatus, active, otherUntouched } = setup(store, [inStatus("COMPLETE")]);

            expect((await setStatus("ds1", SUBMIT)).error).toBeUndefined();

            const [stored] = active.stored();
            expect(stored?.status).toBe("PENDING_APPROVAL");
            const [previous, last] = _.takeRight(stored?.statusHistory ?? [], 2);
            expect(last).toMatchObject({ from: "COMPLETE", to: "PENDING_APPROVAL", changedBy });
            expect(Date.parse(last?.changedAt ?? "")).toBeGreaterThan(Date.parse(previous?.changedAt ?? ""));
            expect(stored?.statusHistory).toHaveLength(3);
            expect(otherUntouched()).toBe(true);
        });

        it("complete after a WHO rejection, then Submit again: the history keeps every step in order", async () => {
            const { setStatus, active, otherUntouched } = setup(store, [inStatus("REJECTED")]);

            expect((await setStatus("ds1", COMPLETE)).error).toBeUndefined();
            expect((await setStatus("ds1", SUBMIT)).error).toBeUndefined();

            const [stored] = active.stored();
            expect(stored?.statusHistory.map(change => change.to)).toEqual([
                "NOT_COMPLETED",
                "COMPLETE",
                "PENDING_APPROVAL",
                "REJECTED",
                "COMPLETE",
                "PENDING_APPROVAL",
            ]);
            const times = stored?.statusHistory.map(change => Date.parse(change.changedAt)) ?? [];
            expect(times).toEqual([...times].sort((a, b) => a - b));
            expect(stored?.statusHistory[3]?.changedBy).toEqual(whoUser);
            expect(otherUntouched()).toBe(true);
        });

        it("Request update from an approved submission", async () => {
            const { setStatus, active, otherUntouched } = setup(store, [inStatus("APPROVED")]);

            expect((await setStatus("ds1", REQUEST_UPDATE)).error).toBeUndefined();

            expect(active.stored()[0]?.status).toBe("PENDING_UPDATE_APPROVAL");
            expect(otherUntouched()).toBe(true);
        });

        it("a page that is out of date is refused with the current status named, and nothing is written", async () => {
            const { setStatus, active, otherUntouched } = setup(store, [inStatus("PENDING_APPROVAL")]);
            const before = JSON.stringify(active.stored());

            const { error } = await setStatus("ds1", SUBMIT);

            expect(error).toContain("PENDING_APPROVAL");
            expect(JSON.stringify(active.stored())).toBe(before);
            expect(otherUntouched()).toBe(true);
        });

        it("a submission that does not exist is an error", async () => {
            const { setStatus } = setup(store, [inStatus("COMPLETE")]);
            expect((await setStatus("missing", SUBMIT)).error).toBe("Data Submission does not exist");
        });
    });

    describe("page open (GetSpecificDataSubmissionUseCase)", () => {
        const open = (
            repository: ReturnType<typeof setup>["repository"],
            moduleName = "AMC",
            moduleId = AMC_MODULE_ID
        ) =>
            new GetSpecificDataSubmissionUseCase(repository)
                .execute(moduleId, moduleName, "ou1", "2024", false)
                .runAsync();

        it("returns the stored submission and creates nothing", async () => {
            const { repository, active, stores } = setup(store, [inStatus("COMPLETE")]);

            const { data } = await open(repository);

            expect(data?.id).toBe("ds1");
            expect(active.writes()).toBe(0);
            expect(stores[store].stored()).toHaveLength(1);
        });

        it.runIf(store === "datastore")(
            "datastore: creates a NOT_COMPLETED submission when there is none, once, in the DataStore only",
            async () => {
                const { repository, active, otherUntouched } = setup(store, []);

                const first = await open(repository);
                const second = await open(repository);

                expect(first.data).toMatchObject({
                    module: AMC_MODULE_ID,
                    orgUnit: "ou1",
                    period: "2024",
                    status: "NOT_COMPLETED",
                });
                expect(second.data?.id).toBe(first.data?.id);
                expect(active.stored()).toHaveLength(1);
                expect(otherUntouched()).toBe(true);
            }
        );

        it.runIf(store === "program")(
            "program: a key nobody prepared is 'not prepared', twice, with zero POSTs and no write to either store",
            async () => {
                const { repository, program, dataStore } = setup(store, []);

                const first = await open(repository);
                const second = await open(repository);

                expect(first.data).toBeUndefined();
                expect(first.error).toBe(submissionNotPreparedMessage());
                expect(second.error).toBe(submissionNotPreparedMessage());
                expect(program.requests.posts).toHaveLength(0);
                expect(program.writes()).toBe(0);
                expect(dataStore.writes()).toBe(0);
            }
        );
    });

    describe("history page and lists", () => {
        it.runIf(store === "datastore")(
            "datastore: adds one NOT_COMPLETED submission per new period and none for periods that exist, even when run twice",
            async () => {
                const { repository, active, otherUntouched } = setup(store, [inStatus("COMPLETE")]);
                const save = () =>
                    new SaveDataSubmissionsUseCase(repository)
                        .execute(AMC_MODULE_ID, "ou1", ["2022", "2023", "2024"])
                        .runAsync();

                expect((await save()).error).toBeUndefined();
                expect((await save()).error).toBeUndefined();

                expect(_.sortBy(active.stored().map(ds => `${ds.period}:${ds.status}`))).toEqual([
                    "2022:NOT_COMPLETED",
                    "2023:NOT_COMPLETED",
                    "2024:COMPLETE",
                ]);
                expect(otherUntouched()).toBe(true);
            }
        );

        it.runIf(store === "program")(
            "program: periods that exist are accepted; a missing one is 'not prepared' and nothing is posted, run twice",
            async () => {
                const { repository, program, dataStore } = setup(store, [inStatus("COMPLETE")]);
                const save = (periods: string[]) =>
                    new SaveDataSubmissionsUseCase(repository).execute(AMC_MODULE_ID, "ou1", periods).runAsync();

                expect((await save(["2024"])).error).toBeUndefined();
                expect((await save(["2022", "2023", "2024"])).error).toBe(submissionNotPreparedMessage());
                expect((await save(["2022", "2023", "2024"])).error).toBe(submissionNotPreparedMessage());

                expect(program.requests.posts).toHaveLength(0);
                expect(program.writes()).toBe(0);
                expect(program.stored().map(ds => `${ds.period}:${ds.status}`)).toEqual(["2024:COMPLETE"]);
                expect(dataStore.writes()).toBe(0);
            }
        );

        it("lists the submissions of one module in one org unit, each once, when there are more than 1,200", async () => {
            const many = _.range(1201).map(index =>
                submission(`id${String(index).padStart(5, "0")}`, { module: AMC_MODULE_ID, period: `${1000 + index}` })
            );
            const { repository } = setup(store, [
                ...many,
                inStatus("COMPLETE", { id: "other", module: EGASP_MODULE_ID }),
            ]);

            const { data, error } = await new GetDataSubmissionsByModuleAndOUUseCase(repository)
                .execute(AMC_MODULE_ID, "ou1")
                .runAsync();

            expect(error).toBeUndefined();
            expect(data?.submissions).toHaveLength(1201);
            expect(_.uniq(data?.submissions.map(ds => ds.id))).toHaveLength(1201);
            expect(data?.blocked).toEqual([]);
        });

        it("lists the open submissions of the open year without the modules that have none (EGASP)", async () => {
            const period = getCurrentOpenYearlyPeriod();
            const { repository } = setup(store, [
                inStatus("NOT_COMPLETED", { id: "amc1", period }),
                inStatus("NOT_COMPLETED", { id: "egasp1", period, module: EGASP_MODULE_ID }),
            ]);

            const { data } = await new GetOpenDataSubmissionsByOUUseCase(repository).execute("ou1").runAsync();

            expect(data?.submissions.map(ds => ds.id)).toEqual(["amc1"]);
            expect(data?.blocked).toEqual([]);
        });
    });

    describe("deleting or undoing an upload (DeleteDocumentInfoByUploadIdUseCase)", () => {
        function deleteUpload(repository: ReturnType<typeof setup>["repository"]) {
            const upload = {
                id: "u1",
                status: "COMPLETED",
                module: AMC_MODULE_ID,
                orgUnit: "ou1",
                period: "2024",
                fileId: "file1",
            } as GlassUploads;
            const uploadsRepository = {
                getByIdIncludingDeleted: () => Future.success(upload),
                delete: () => Future.success({ fileId: "file1" }),
                getUploadsByModuleOUPeriod: () => Future.success([upload]),
            } as unknown as GlassUploadsRepository;
            const documentsRepository = {
                deleteDocumentApi: () => Future.success(undefined),
            } as unknown as GlassDocumentsRepository;
            const moduleRepository = {
                getById: () => Future.success({ id: AMC_MODULE_ID, name: "AMC" }),
            } as unknown as GlassModuleRepository;
            const instanceRepository = {
                getCurrentUser: () => Future.success({ id: "user1", username: "country.user" }),
            } as unknown as InstanceRepository;
            return new DeleteDocumentInfoByUploadIdUseCase(
                documentsRepository,
                uploadsRepository,
                repository,
                moduleRepository,
                instanceRepository
            )
                .execute("u1")
                .runAsync();
        }

        it.each<DataSubmissionStatusTypes>(["COMPLETE", "REJECTED", "UPDATE_REQUEST_ACCEPTED"])(
            "puts a %s submission back to NOT_COMPLETED in the deleting user's name",
            async status => {
                const { repository, active, otherUntouched } = setup(store, [inStatus(status)]);

                expect((await deleteUpload(repository)).error).toBeUndefined();

                const [stored] = active.stored();
                expect(stored?.status).toBe("NOT_COMPLETED");
                expect(_.last(stored?.statusHistory)).toMatchObject({
                    from: status,
                    to: "NOT_COMPLETED",
                    changedBy: { id: "user1", username: "country.user" },
                });
                expect(otherUntouched()).toBe(true);
            }
        );

        it.each<DataSubmissionStatusTypes>(["PENDING_APPROVAL", "APPROVED", "PENDING_UPDATE_APPROVAL"])(
            "leaves a %s submission alone",
            async status => {
                const { repository, active, otherUntouched } = setup(store, [inStatus(status)]);

                expect((await deleteUpload(repository)).error).toBeUndefined();

                expect(active.stored()[0]?.status).toBe(status);
                expect(active.writes()).toBe(0);
                expect(otherUntouched()).toBe(true);
            }
        );
    });
});

describe("the switch itself", () => {
    it("a missing setting means the DataStore", async () => {
        const { setStatus, stores, otherUntouched } = setup("datastore", [inStatus("COMPLETE")], undefined);

        expect((await setStatus("ds1", SUBMIT)).error).toBeUndefined();

        expect(stores.datastore.stored()[0]?.status).toBe("PENDING_APPROVAL");
        expect(stores.program.writes()).toBe(0);
        expect(otherUntouched()).toBe(true);
    });

    it("an unknown value is an error, and neither store is written", async () => {
        const { setStatus, stores } = setup("datastore", [inStatus("COMPLETE")], { dataSubmissionsStore: "banana" });

        expect((await setStatus("ds1", SUBMIT)).error).toBe(
            'Unknown dataSubmissionsStore "banana" in the general settings'
        );
        expect(stores.program.writes() + stores.datastore.writes()).toBe(0);
    });

    it("switching back before the first write: the next change goes to the DataStore again, with the program left as it was", async () => {
        const { setStatus, dataStore, stores } = setup("program", [inStatus("COMPLETE")]);
        expect((await setStatus("ds1", SUBMIT)).error).toBeUndefined();
        expect(stores.program.stored()[0]?.status).toBe("PENDING_APPROVAL");

        dataStore.setGeneral({ dataSubmissionsStore: "datastore" });
        const programAfterFirst = JSON.stringify(stores.program.stored());
        expect((await setStatus("ds1", SUBMIT)).error).toBeUndefined();

        expect(stores.datastore.stored()[0]?.status).toBe("PENDING_APPROVAL");
        expect(JSON.stringify(stores.program.stored())).toBe(programAfterFirst);
    });
});

describe("the submissions program only", () => {
    const stageOf = (program: ReturnType<typeof fakeProgram>) =>
        _.last(program.requests.posts)?.request.events?.[0]?.programStage;

    it.each<[DataSubmissionStatusTypes, DataSubmissionStatusTypes, "country" | "who"]>([
        ["COMPLETE", "PENDING_APPROVAL", "country"],
        ["COMPLETE", "NOT_COMPLETED", "country"],
        ["PENDING_APPROVAL", "APPROVED", "who"],
        ["PENDING_APPROVAL", "REJECTED", "who"],
        ["PENDING_APPROVAL", "NOT_COMPLETED", "who"],
        ["APPROVED", "PENDING_UPDATE_APPROVAL", "country"],
        ["PENDING_UPDATE_APPROVAL", "UPDATE_REQUEST_ACCEPTED", "who"],
    ])("a change from %s to %s is stored on the %s stage", async (from, to, stage) => {
        const { setStatus, program } = setup("program", [inStatus(from)]);

        expect((await setStatus("ds1", { from: [from], to })).error).toBeUndefined();

        expect(stageOf(program)).toBe(stage === "who" ? whoStageOfModule(AMC_MODULE_ID) : ids.countryStage);
    });

    it("a WHO status on the country stage is a named error, on read and on page open, and nothing is created", async () => {
        const { repository, program, stores } = setup("program", [inStatus("APPROVED")]);
        const event = program
            .entity("ds1")
            ?.enrollments[0]?.events.find(item => item.programStage === whoStageOfModule(AMC_MODULE_ID));
        event.programStage = ids.countryStage;
        event.dataValues = event.dataValues.map((value: any) =>
            value.dataElement === ids.whoDecision ? { ...value, dataElement: ids.countryStatus } : value
        );

        const read = await repository.getSpecificDataSubmission(AMC_MODULE_ID, "ou1", "2024").runAsync();
        const open = await new GetSpecificDataSubmissionUseCase(repository)
            .execute(AMC_MODULE_ID, "AMC", "ou1", "2024", false)
            .runAsync();

        expect(read.error).toContain("sets APPROVED, which is not a country status");
        expect(open.error).toContain("which is not a country status");
        expect(stores.program.writes()).toBe(0);
    });

    it("a key that names another org unit is a named error in the lists, and nothing is written", async () => {
        const { repository, program, stores } = setup("program", [inStatus("COMPLETE")]);
        const attribute = program.entity("ds1")?.attributes.find(item => item.attribute === ids.keyAttribute);
        if (attribute) attribute.value = `${AMC_MODULE_ID}|ou2|2024`;

        const byModule = await new GetDataSubmissionsByModuleAndOUUseCase(repository)
            .execute(AMC_MODULE_ID, "ou1")
            .runAsync();

        expect(byModule.error).toContain("names org unit ou2 but it is registered in ou1");
        expect(stores.program.writes()).toBe(0);
    });

    it("another country's key registered in this org unit: that country's page open is an error and posts nothing", async () => {
        const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
        const { repository, program } = setup("program", []);
        const squat = toTrackedEntity(inStatus("COMPLETE", { orgUnit: "ou2" })) as unknown as FakeEntity;
        program.add({ ...squat, orgUnit: "ou1" });

        const open = await new GetSpecificDataSubmissionUseCase(repository)
            .execute(AMC_MODULE_ID, "AMC", "ou2", "2024", false)
            .runAsync();
        const ou1List = await new GetDataSubmissionsByModuleAndOUUseCase(repository)
            .execute(AMC_MODULE_ID, "ou1")
            .runAsync();

        // Nothing is stored under ou2's own key, so the page says "not prepared"; it no longer tries a create.
        expect(open.error).toBe(submissionNotPreparedMessage());
        expect(program.requests.posts).toHaveLength(0);
        expect(program.stored().map(ds => ds.id)).toEqual(["ds1"]);
        expect(ou1List.error).toContain("names org unit ou2 but it is registered in ou1");
        consoleError.mockRestore();
    });

    it("a country account without access to the WHO stage cannot reject, and nothing is half-written", async () => {
        const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
        const initial = [inStatus("PENDING_APPROVAL")];
        const dataStore = fakeStore(initial, MODULES, { dataSubmissionsStore: "program" });
        const program = fakeProgram(initial, { noWhoStageAccess: true });
        const repository = getGlassDataSubmissionRepository(program.api, dataStore.client);
        const before = JSON.stringify(program.stored());

        const { error } = await new SetDataSubmissionStatusUseCase(repository)
            .execute("ds1", { from: ["PENDING_APPROVAL"], to: "REJECTED" }, whoUser)
            .runAsync();

        expect(error).toContain("E1095");
        expect(JSON.stringify(program.stored())).toBe(before);
        consoleError.mockRestore();
    });
});
