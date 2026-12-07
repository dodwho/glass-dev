import { TrackerImportResult } from "../../../../entities/data-entry/TrackerImportResult";
import { Future, FutureData } from "../../../../entities/Future";
import { GlassUploads } from "../../../../entities/GlassUploads";
import { Id } from "../../../../entities/Ref";
import { TrackerPostRequest } from "../../../../entities/TrackedEntityInstance";
import { TrackerRepository } from "../../../../repositories/TrackerRepository";
import { DeleteAMCProductLevelData } from "../../amc/DeleteAMCProductLevelData";
import {
    AMC_PRODUCT_REGISTER_PROGRAM_ID,
    AMR_GLASS_AMC_TET_PRODUCT_REGISTER,
} from "../../amc/ImportAMCProductLevelData";
import { AMC_SUBSTANCE_CALCULATED_CONSUMPTION_PROGRAM_ID } from "../../amc/ImportAMCSubstanceLevelData";
import { DeleteBLTemplateEventProgram } from "../../DeleteBLTemplateEventProgram";
import { EGASP_PROGRAM_ID } from "../../../../entities/GlassMetadataReferences";

const COUNTRY_A = "countryAAA1";
const COUNTRY_B = "countryBBB1";
const PROGRAM = "program0001";
const CALCULATED_PROGRAM = AMC_SUBSTANCE_CALCULATED_CONSUMPTION_PROGRAM_ID;
const OTHER_PROGRAM = "otherProgr1";
const A_EVENTS = ["eventA00001", "eventA00002", "eventA00003"];
const B_EVENTS = ["eventB00001", "eventB00002"];
const A_CALCULATED = ["calcA000001", "calcA000002"];
const B_CALCULATED = ["calcB000001"];
const A_CLINIC = "clinicA0001";
const B_CLINIC = "clinicB0001";
const B_LAB = "labB0000001";
const B_CLINIC_EVENTS = ["eventBC0001", "eventBC0002"];
const B_LAB_EVENTS = ["eventBL0001"];
const A_CLINIC_EVENTS = ["eventAC0001", "eventAC0002"];
const A_PRODUCTS = ["prodA000001", "prodA000002"];
const B_PRODUCTS = ["prodB000001"];
const B_HOSPITAL = "hospB000001";
const B_HOSPITAL_EVENTS = ["eventBH0001", "eventBH0002"];

/**
 * The org unit tree as on PREPROD: countries at level 3, EGASP sites at levels 5 to 7. Group membership is kept apart
 * from the tree, as in DHIS2: the hospital is below country B but in neither EGASP group (it left one, or its events
 * predate the clinic check).
 */
const ORG_UNITS: Record<Id, { path: string; groups: ("clinic" | "lab")[] }> = {
    [COUNTRY_A]: { path: `/world000001/regionX0001/${COUNTRY_A}`, groups: [] },
    [A_CLINIC]: { path: `/world000001/regionX0001/${COUNTRY_A}/districtA01/${A_CLINIC}`, groups: ["clinic"] },
    [COUNTRY_B]: { path: `/world000001/regionX0001/${COUNTRY_B}`, groups: [] },
    [B_CLINIC]: { path: `/world000001/regionX0001/${COUNTRY_B}/districtB01/${B_CLINIC}`, groups: ["clinic"] },
    [B_LAB]: { path: `/world000001/regionX0001/${COUNTRY_B}/districtB01/${B_LAB}`, groups: ["lab"] },
    [B_HOSPITAL]: {
        path: `/world000001/regionX0001/${COUNTRY_B}/districtB01/subdistB001/townB000001/${B_HOSPITAL}`,
        groups: [],
    },
};

/** The metadata reads of a deletion, answered from the tree. */
class FakeMetadata {
    treeLookups = 0;
    /** The tree lookup fails (a transient error). */
    failTreeLookup = false;
    /** The tree lookup answers with nothing (the upload's org unit is unknown or not shared with the server). */
    emptyTree = false;

    getOrgUnitAndDescendantIds(id: Id): FutureData<Id[]> {
        this.treeLookups += 1;
        if (this.failTreeLookup) return Future.error("socket hang up");
        if (this.emptyTree) return Future.success([]);
        return Future.success(
            Object.entries(ORG_UNITS)
                .filter(([, { path }]) => path.split("/").includes(id))
                .map(([orgUnit]) => orgUnit)
        );
    }
}

type Stored = { orgUnit: Id; program: Id };
const stored = (ids: Id[], orgUnit: Id, program: Id): [Id, Stored][] => ids.map(id => [id, { orgUnit, program }]);

/**
 * DHIS2 as the finding assumes it, the worst case: a delete removes the stored record whatever org unit the request
 * names. The lookups answer from what is stored.
 */
class FakeDhis2 {
    events = new Map<Id, Stored>([
        ...stored(A_EVENTS, COUNTRY_A, PROGRAM),
        ...stored(B_EVENTS, COUNTRY_B, PROGRAM),
        ...stored(A_CALCULATED, COUNTRY_A, CALCULATED_PROGRAM),
        ...stored(B_CALCULATED, COUNTRY_B, CALCULATED_PROGRAM),
    ]);
    trackedEntities = new Map<Id, Stored>([
        ...stored(A_PRODUCTS, COUNTRY_A, AMC_PRODUCT_REGISTER_PROGRAM_ID),
        ...stored(B_PRODUCTS, COUNTRY_B, AMC_PRODUCT_REGISTER_PROGRAM_ID),
    ]);
    deleteRequests = 0;
    /** Event ids that every event lookup adds to its answer although nobody asked for them (2.43 with a filter ignored). */
    leakIntoLookups: Id[] = [];
    /** Event ids that only the lookups made after a delete request add to their answer (the confirm lookup). */
    leakAfterDelete: Id[] = [];
    /** The event lookup ignores its program filter. */
    ignoreProgramFilter = false;
    /** The event lookup answers without the list of events (a transient bad answer). */
    unreadableAnswer = false;

    import(req: TrackerPostRequest): FutureData<TrackerImportResult> {
        this.deleteRequests += 1;
        (req.events ?? []).forEach(({ event }) => this.events.delete(event));
        (req.trackedEntities ?? []).forEach(({ trackedEntity }) => this.trackedEntities.delete(trackedEntity));
        return Future.success(okResult());
    }

    private answer(ids: Id[], programId: Id) {
        const found = ids.flatMap(id => {
            const record = this.events.get(id);
            return record && (this.ignoreProgramFilter || record.program === programId)
                ? [{ event: id, ...record }]
                : [];
        });
        // A leaked record is of the program asked about: the leak is a record DHIS2 returns although it was not requested
        const leakedIds = [...this.leakIntoLookups, ...(this.deleteRequests > 0 ? this.leakAfterDelete : [])];
        const leaked = leakedIds.flatMap(id => {
            const record = this.events.get(id);
            return record && record.program === programId ? [{ event: id, ...record }] : [];
        });
        return [...found, ...leaked];
    }

    getExistingEvents(ids: Id[], programId: Id): FutureData<{ event: Id; orgUnit: Id; program: Id }[]> {
        return this.unreadableAnswer
            ? Future.error("Unexpected response when looking up events")
            : Future.success(this.answer(ids, programId));
    }

    /** Every stored tracked entity is a product register record: another type answers with none. */
    getExistingTrackedEntitiesWithPrograms(
        ids: Id[],
        trackedEntityType: Id
    ): FutureData<{ trackedEntity: Id; orgUnit: Id; programs: Id[] }[]> {
        return Future.success(
            trackedEntityType !== AMR_GLASS_AMC_TET_PRODUCT_REGISTER
                ? []
                : ids.flatMap(id => {
                      const record = this.trackedEntities.get(id);
                      return record ? [{ trackedEntity: id, orgUnit: record.orgUnit, programs: [record.program] }] : [];
                  })
        );
    }
}

function okResult(): TrackerImportResult {
    return {
        status: "OK",
        message: "",
        stats: { created: 0, updated: 0, deleted: 0, ignored: 0, total: 0 },
        validationReport: { errorReports: [], warningReports: [] },
        bundleReport: { typeReportMap: { EVENT: { objectReports: [] }, TRACKED_ENTITY: { objectReports: [] } } },
    };
}

/** Stands for a repository the delete must not use: any call fails the test. */
const unused = <T>(name: string): T =>
    new Proxy(
        {},
        { get: (_target, key) => () => Promise.reject(new Error(`${name}.${String(key)} must not be called`)) }
    ) as T;

function setup(dhis2 = new FakeDhis2(), metadata = new FakeMetadata()) {
    const flagsSet: string[] = [];
    // Document id -> the ids list it holds. Country A's lists are readable by anyone in the module (the finding).
    const documents: Record<string, unknown> = {
        listA: A_EVENTS,
        listB: B_EVENTS,
        listMixed: [...B_EVENTS, ...A_EVENTS],
        listObject: { ids: B_EVENTS },
        listNumbers: [1, 2],
        egaspB: [...B_CLINIC_EVENTS, ...B_LAB_EVENTS],
        egaspMixed: [...B_CLINIC_EVENTS, ...A_CLINIC_EVENTS],
        egaspHospital: [...B_CLINIC_EVENTS, ...B_HOSPITAL_EVENTS],
        calculatedA: A_CALCULATED,
        calculatedB: B_CALCULATED,
        productsA: A_PRODUCTS,
        productsB: B_PRODUCTS,
    };
    const glassDocumentsRepository = {
        download: (id: string) => Future.success({ text: () => Promise.resolve(JSON.stringify(documents[id])) }),
    } as never;
    const glassUploadsRepository = {
        setEventListDataDeleted: () => {
            flagsSet.push("events");
            return Future.success(undefined);
        },
        setCalculatedEventListDataDeleted: () => {
            flagsSet.push("calculated");
            return Future.success(undefined);
        },
    } as never;
    const trackerRepository = dhis2 as unknown as TrackerRepository;

    const deleteEventProgram = new DeleteBLTemplateEventProgram(
        unused("excelRepository"),
        unused("instanceRepository"),
        glassDocumentsRepository,
        unused("dhis2EventsDefaultRepository"),
        metadata as never,
        glassUploadsRepository,
        trackerRepository
    );
    const deleteAmcProducts = new DeleteAMCProductLevelData({
        trackerRepository,
        glassDocumentsRepository,
        metadataRepository: metadata as never,
        amcSubstanceDataRepository: {} as never,
        glassUploadsRepository,
    });

    // Country B's own upload record, whose list pointers may have been edited by its owner.
    const upload = (fields: Partial<GlassUploads>) =>
        ({ id: "uploadB0001", orgUnit: COUNTRY_B, ...fields } as GlassUploads);
    const runEventsForB = (fields: Partial<GlassUploads>, calculatedProgramId?: Id, programId = PROGRAM) =>
        deleteEventProgram
            .delete({
                arrayBuffer: new ArrayBuffer(0),
                programId,
                upload: upload(fields),
                calculatedProgramId,
            })
            .toPromise();
    const runProductsForB = (fields: Partial<GlassUploads>) =>
        deleteAmcProducts.delete(upload(fields), undefined).toPromise();

    return { dhis2, metadata, flagsSet, runEventsForB, runProductsForB };
}

const allEventIds = [...A_EVENTS, ...B_EVENTS, ...A_CALCULATED, ...B_CALCULATED].sort();

describe("deleting an upload's events from its id lists", () => {
    it("deletes the events and calculated events of the country's own upload (control)", async () => {
        const { dhis2, flagsSet, runEventsForB } = setup();

        const summary = await runEventsForB(
            { eventListFileId: "listB", calculatedEventListFileId: "calculatedB" },
            CALCULATED_PROGRAM
        );

        expect([...dhis2.events.keys()].sort()).toEqual([...A_EVENTS, ...A_CALCULATED].sort());
        expect(flagsSet).toEqual(["events", "calculated"]);
        expect(summary).toMatchObject({ status: "SUCCESS", importCount: { deleted: 3, total: 3 } });
    });

    it("refuses and deletes nothing when the upload points at another country's event list", async () => {
        const { dhis2, flagsSet, runEventsForB } = setup();

        const summary = await runEventsForB({ eventListFileId: "listA" });

        expect([...dhis2.events.keys()].sort()).toEqual(allEventIds);
        expect(dhis2.deleteRequests).toBe(0);
        expect(flagsSet).toEqual([]);
        expect(summary.status).toBe("ERROR");
        expect(summary.importCount.deleted).toBe(0);
        expect(summary.blockingErrors.length).toBeGreaterThan(0);
    });

    it("refuses the whole job, including the country's own events, when one listed event is another country's", async () => {
        const { dhis2, flagsSet, runEventsForB } = setup();

        const summary = await runEventsForB({ eventListFileId: "listMixed" });

        expect(dhis2.events.size).toBe(allEventIds.length);
        expect(dhis2.deleteRequests).toBe(0);
        expect(flagsSet).toEqual([]);
        expect(summary.status).toBe("ERROR");
    });

    it("refuses the whole job, leaving the country's own raw events, when only the calculated list is another country's", async () => {
        const { dhis2, flagsSet, runEventsForB } = setup();

        const summary = await runEventsForB(
            { eventListFileId: "listB", calculatedEventListFileId: "calculatedA" },
            CALCULATED_PROGRAM
        );

        expect(dhis2.events.size).toBe(allEventIds.length);
        expect(dhis2.deleteRequests).toBe(0);
        expect(flagsSet).toEqual([]);
        expect(summary.status).toBe("ERROR");
    });

    it("never deletes a listed event of another program", async () => {
        const dhis2 = new FakeDhis2();
        dhis2.events.set("eventB00001", { orgUnit: COUNTRY_B, program: OTHER_PROGRAM });
        const { runEventsForB } = setup(dhis2);

        await runEventsForB({ eventListFileId: "listB" });

        expect(dhis2.events.has("eventB00001")).toBe(true);
    });

    it("refuses when the lookup ignores its program filter and returns an event of another program", async () => {
        const dhis2 = new FakeDhis2();
        dhis2.ignoreProgramFilter = true;
        dhis2.events.set("eventB00001", { orgUnit: COUNTRY_B, program: OTHER_PROGRAM });
        const { flagsSet, runEventsForB } = setup(dhis2);

        const summary = await runEventsForB({ eventListFileId: "listB" });

        expect(dhis2.events.has("eventB00001")).toBe(true);
        expect(dhis2.deleteRequests).toBe(0);
        expect(flagsSet).toEqual([]);
        expect(summary.status).toBe("ERROR");
    });

    it("fails closed when a lookup returns an event that was not requested", async () => {
        const dhis2 = new FakeDhis2();
        dhis2.leakIntoLookups = ["eventA00001"];
        const { flagsSet, runEventsForB } = setup(dhis2);

        const summary = await runEventsForB({ eventListFileId: "listB" });

        expect(dhis2.events.has("eventA00001")).toBe(true);
        expect(dhis2.deleteRequests).toBe(0);
        expect(flagsSet).toEqual([]);
        expect(summary.status).toBe("ERROR");
    });

    // The 2.43 case: DHIS2 answers with a record nobody asked for that is in the upload's own org unit and program, so
    // only the "requested" check can refuse it (the org unit and program checks pass).
    it("refuses when a lookup returns an event that was not requested but is of the same country and program", async () => {
        const dhis2 = new FakeDhis2();
        dhis2.events.set("eventB00003", { orgUnit: COUNTRY_B, program: PROGRAM });
        dhis2.leakIntoLookups = ["eventB00003"];
        const { flagsSet, runEventsForB } = setup(dhis2);

        const summary = await runEventsForB({ eventListFileId: "listB" });

        expect(dhis2.events.has("eventB00003")).toBe(true);
        B_EVENTS.forEach(id => expect(dhis2.events.has(id)).toBe(true));
        expect(dhis2.deleteRequests).toBe(0);
        expect(flagsSet).toEqual([]);
        expect(summary.status).toBe("ERROR");
        expect(summary.blockingErrors[0]?.error).toBe(
            "Nothing was deleted: 1 of the 3 listed records that exist were returned by DHIS2 although not requested."
        );
    });

    it("refuses when the calculated events lookup returns an event that was not requested but is of the same country and program", async () => {
        const dhis2 = new FakeDhis2();
        dhis2.events.set("calcB000002", { orgUnit: COUNTRY_B, program: CALCULATED_PROGRAM });
        dhis2.leakIntoLookups = ["calcB000002"];
        const { flagsSet, runEventsForB } = setup(dhis2);

        const summary = await runEventsForB(
            { eventListFileId: "listB", calculatedEventListFileId: "calculatedB" },
            CALCULATED_PROGRAM
        );

        expect(dhis2.events.has("calcB000002")).toBe(true);
        [...B_EVENTS, ...B_CALCULATED].forEach(id => expect(dhis2.events.has(id)).toBe(true));
        expect(dhis2.deleteRequests).toBe(0);
        expect(flagsSet).toEqual([]);
        expect(summary.status).toBe("ERROR");
        expect(summary.blockingErrors[0]?.error).toBe(
            "Nothing was deleted: 1 of the 2 listed records that exist were returned by DHIS2 although not requested."
        );
    });

    it("does not report success when the lookup after the delete returns an event that was not requested", async () => {
        const dhis2 = new FakeDhis2();
        dhis2.events.set("eventB00003", { orgUnit: COUNTRY_B, program: PROGRAM });
        dhis2.leakAfterDelete = ["eventB00003"];
        const { flagsSet, runEventsForB } = setup(dhis2);

        const outcome = await runEventsForB({ eventListFileId: "listB" }).then(
            summary => ({ summary }),
            (error: unknown) => ({ error: String(error) })
        );

        expect(flagsSet).toEqual([]);
        expect(outcome).toEqual({ error: expect.stringContaining("1 records that were not requested") });
    });

    it.each(["listObject", "listNumbers"])(
        "refuses a list document that is not a list of id strings (%s)",
        async name => {
            const { dhis2, flagsSet, runEventsForB } = setup();

            const summary = await runEventsForB({ eventListFileId: name });

            expect(dhis2.deleteRequests).toBe(0);
            expect(flagsSet).toEqual([]);
            expect(summary.status).toBe("ERROR");
        }
    );

    it("does not mark the list as deleted when the lookup's answer cannot be read", async () => {
        const dhis2 = new FakeDhis2();
        dhis2.unreadableAnswer = true;
        const { flagsSet, runEventsForB } = setup(dhis2);

        const result = await runEventsForB({ eventListFileId: "listB" }).catch(() => ({ status: "ERROR" }));

        expect(flagsSet).toEqual([]);
        expect(dhis2.deleteRequests).toBe(0);
        expect(result).toMatchObject({ status: "ERROR" });
    });

    it("logs counts, not event ids", async () => {
        const written: string[] = [];
        const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
            written.push(String(chunk));
            return true;
        });
        try {
            await setup().runEventsForB({ eventListFileId: "listMixed" });
            await setup().runEventsForB({ eventListFileId: "listB" });
        } finally {
            stderr.mockRestore();
        }

        const log = written.join("");
        expect(log.length).toBeGreaterThan(0);
        [...A_EVENTS, ...B_EVENTS].forEach(id => expect(log).not.toContain(id));
    });
});

describe("deleting events stored below the country (EGASP sites), against the upload's org unit tree", () => {
    const egaspDhis2 = () => {
        const dhis2 = new FakeDhis2();
        B_CLINIC_EVENTS.forEach(id => dhis2.events.set(id, { orgUnit: B_CLINIC, program: EGASP_PROGRAM_ID }));
        B_LAB_EVENTS.forEach(id => dhis2.events.set(id, { orgUnit: B_LAB, program: EGASP_PROGRAM_ID }));
        A_CLINIC_EVENTS.forEach(id => dhis2.events.set(id, { orgUnit: A_CLINIC, program: EGASP_PROGRAM_ID }));
        B_HOSPITAL_EVENTS.forEach(id => dhis2.events.set(id, { orgUnit: B_HOSPITAL, program: EGASP_PROGRAM_ID }));
        return dhis2;
    };

    it("deletes the events at the country's own clinics and labs (control for the real shape)", async () => {
        const dhis2 = egaspDhis2();
        const { flagsSet, runEventsForB } = setup(dhis2);

        const summary = await runEventsForB({ eventListFileId: "egaspB" }, undefined, EGASP_PROGRAM_ID);

        expect([...B_CLINIC_EVENTS, ...B_LAB_EVENTS].some(id => dhis2.events.has(id))).toBe(false);
        A_CLINIC_EVENTS.forEach(id => expect(dhis2.events.has(id)).toBe(true));
        expect(flagsSet).toEqual(["events", "calculated"]);
        expect(summary).toMatchObject({ status: "SUCCESS", importCount: { deleted: 3, total: 3 } });
    });

    it("refuses the whole job when a listed event is at another country's clinic", async () => {
        const dhis2 = egaspDhis2();
        const { flagsSet, runEventsForB } = setup(dhis2);

        const summary = await runEventsForB({ eventListFileId: "egaspMixed" }, undefined, EGASP_PROGRAM_ID);

        [...B_CLINIC_EVENTS, ...A_CLINIC_EVENTS].forEach(id => expect(dhis2.events.has(id)).toBe(true));
        expect(dhis2.deleteRequests).toBe(0);
        expect(flagsSet).toEqual([]);
        expect(summary.status).toBe("ERROR");
    });

    it("deletes events at a site below the country that is in neither EGASP group (the tree decides, not the groups)", async () => {
        const dhis2 = egaspDhis2();
        const { flagsSet, runEventsForB } = setup(dhis2);

        const summary = await runEventsForB({ eventListFileId: "egaspHospital" }, undefined, EGASP_PROGRAM_ID);

        expect([...B_CLINIC_EVENTS, ...B_HOSPITAL_EVENTS].some(id => dhis2.events.has(id))).toBe(false);
        expect(flagsSet).toEqual(["events", "calculated"]);
        expect(summary).toMatchObject({ status: "SUCCESS", importCount: { deleted: 4, total: 4 } });
    });

    it("applies the same rule to every module: an event of another program at a site below the country is deleted", async () => {
        const dhis2 = new FakeDhis2();
        dhis2.events.set("eventB00001", { orgUnit: B_HOSPITAL, program: PROGRAM });
        const { flagsSet, runEventsForB } = setup(dhis2);

        const summary = await runEventsForB({ eventListFileId: "listB" });

        B_EVENTS.forEach(id => expect(dhis2.events.has(id)).toBe(false));
        expect(flagsSet).toEqual(["events", "calculated"]);
        expect(summary.status).toBe("SUCCESS");
    });

    it("looks the org unit tree up once for the whole job, both lists included", async () => {
        const { metadata, runEventsForB } = setup();

        await runEventsForB({ eventListFileId: "listB", calculatedEventListFileId: "calculatedB" }, CALCULATED_PROGRAM);

        expect(metadata.treeLookups).toBe(1);
    });

    it.each([
        ["fails", (metadata: FakeMetadata) => (metadata.failTreeLookup = true)],
        ["answers with nothing", (metadata: FakeMetadata) => (metadata.emptyTree = true)],
    ])("refuses and deletes nothing when the org unit tree lookup %s", async (_case, breakLookup) => {
        const metadata = new FakeMetadata();
        breakLookup(metadata);
        const { dhis2, flagsSet, runEventsForB } = setup(egaspDhis2(), metadata);

        const summary = await runEventsForB({ eventListFileId: "egaspB" }, undefined, EGASP_PROGRAM_ID);

        expect(dhis2.deleteRequests).toBe(0);
        expect(flagsSet).toEqual([]);
        expect(summary.status).toBe("ERROR");
        expect(summary.blockingErrors[0]?.error).toContain("org unit");
    });

    it("needs no tree lookup when no list is left to delete", async () => {
        const metadata = new FakeMetadata();
        metadata.failTreeLookup = true;
        const { flagsSet, runEventsForB } = setup(new FakeDhis2(), metadata);

        const summary = await runEventsForB({ eventListFileId: "listB", eventListDataDeleted: true });

        expect(metadata.treeLookups).toBe(0);
        expect(flagsSet).toEqual(["events", "calculated"]);
        expect(summary.status).toBe("SUCCESS");
    });
});

describe("deleting an AMC upload's products and calculated events from its id lists", () => {
    const productUpload = { eventListFileId: "productsB", calculatedEventListFileId: "calculatedB" };

    it("deletes the products and calculated events of the country's own upload (control)", async () => {
        const { dhis2, flagsSet, runProductsForB } = setup();

        const summary = await runProductsForB(productUpload);

        expect([...dhis2.trackedEntities.keys()].sort()).toEqual([...A_PRODUCTS].sort());
        expect([...dhis2.events.keys()].sort()).toEqual([...A_EVENTS, ...B_EVENTS, ...A_CALCULATED].sort());
        expect(flagsSet).toEqual(["events", "calculated"]);
        expect(summary).toMatchObject({ status: "SUCCESS", importCount: { deleted: 2, total: 2 } });
    });

    it("refuses the whole job, leaving the country's own products, when the calculated list is another country's", async () => {
        const { dhis2, flagsSet, runProductsForB } = setup();

        const summary = await runProductsForB({ ...productUpload, calculatedEventListFileId: "calculatedA" });

        expect(dhis2.trackedEntities.size).toBe(A_PRODUCTS.length + B_PRODUCTS.length);
        expect(dhis2.events.size).toBe(allEventIds.length);
        expect(dhis2.deleteRequests).toBe(0);
        expect(flagsSet).toEqual([]);
        expect(summary.status).toBe("ERROR");
    });

    it("fails closed when the calculated events lookup returns an event that was not requested", async () => {
        const dhis2 = new FakeDhis2();
        dhis2.leakIntoLookups = ["calcA000001"];
        const { flagsSet, runProductsForB } = setup(dhis2);

        const summary = await runProductsForB(productUpload);

        expect(dhis2.events.has("calcA000001")).toBe(true);
        expect(dhis2.trackedEntities.size).toBe(A_PRODUCTS.length + B_PRODUCTS.length);
        expect(flagsSet).toEqual([]);
        expect(summary.status).toBe("ERROR");
    });

    it("refuses, products included, when the calculated events lookup returns an unrequested event of the same country and program", async () => {
        const dhis2 = new FakeDhis2();
        dhis2.events.set("calcB000002", { orgUnit: COUNTRY_B, program: CALCULATED_PROGRAM });
        dhis2.leakIntoLookups = ["calcB000002"];
        const { flagsSet, runProductsForB } = setup(dhis2);

        const summary = await runProductsForB(productUpload);

        expect(dhis2.events.has("calcB000002")).toBe(true);
        expect(dhis2.trackedEntities.size).toBe(A_PRODUCTS.length + B_PRODUCTS.length);
        expect(dhis2.deleteRequests).toBe(0);
        expect(flagsSet).toEqual([]);
        expect(summary.status).toBe("ERROR");
        expect(summary.blockingErrors[0]?.error).toContain("although not requested");
    });

    it("looks the org unit tree up once for the calculated list and the product list together", async () => {
        const { metadata, runProductsForB } = setup();

        await runProductsForB(productUpload);

        expect(metadata.treeLookups).toBe(1);
    });

    it("refuses the products and calculated events when the org unit tree lookup fails", async () => {
        const metadata = new FakeMetadata();
        metadata.failTreeLookup = true;
        const { dhis2, flagsSet, runProductsForB } = setup(new FakeDhis2(), metadata);

        const summary = await runProductsForB(productUpload);

        expect(dhis2.deleteRequests).toBe(0);
        expect(flagsSet).toEqual([]);
        expect(summary.status).toBe("ERROR");
    });

    it("still refuses a product list that is another country's (S-1, through the same upload)", async () => {
        const { dhis2, flagsSet, runProductsForB } = setup();

        const summary = await runProductsForB({ eventListFileId: "productsA" });

        expect(dhis2.trackedEntities.size).toBe(A_PRODUCTS.length + B_PRODUCTS.length);
        expect(flagsSet).toEqual([]);
        expect(summary.status).toBe("ERROR");
    });
});
