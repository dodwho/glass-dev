import { TrackerImportResult } from "../../../../entities/data-entry/TrackerImportResult";
import { Future, FutureData } from "../../../../entities/Future";
import { GlassUploads } from "../../../../entities/GlassUploads";
import { Id } from "../../../../entities/Ref";
import { TrackerPostRequest } from "../../../../entities/TrackedEntityInstance";
import { TrackerRepository } from "../../../../repositories/TrackerRepository";
import { DeleteRISIndividualFungalFile } from "../../amr-individual-fungal/DeleteRISIndividualFungalFile";
import { AMR_GLASS_AMR_TET_PATIENT, AMRIProgramID } from "../../amr-individual-fungal/ImportRISIndividualFungalFile";

const COUNTRY_A = "countryAAA1";
const COUNTRY_B = "countryBBB1";
const OTHER_PROGRAM = "otherProgr1";
const A_IDS = ["patientA001", "patientA002", "patientA003"];
const B_IDS = ["patientB001", "patientB002"];
const B_FACILITY = "facilityB01";
/** Each country and the org units below it, as the tree lookup answers. */
const TREES: Record<Id, Id[]> = { [COUNTRY_A]: [COUNTRY_A], [COUNTRY_B]: [COUNTRY_B, B_FACILITY] };

type Enrollment = { program: Id; enrolledAt: string };
type Stored = { orgUnit: Id; trackedEntityType: Id; enrollments: Enrollment[] };
const patient = (orgUnit: Id, enrollments: Enrollment[] = [enrolled(AMRIProgramID)]): Stored => ({
    orgUnit,
    trackedEntityType: AMR_GLASS_AMR_TET_PATIENT,
    enrollments,
});
/** Individual and Fungal enrol at the specimen date. */
const enrolled = (program: Id, enrolledAt = "2024-03-01"): Enrollment => ({ program, enrolledAt });

/**
 * DHIS2 as the finding assumes it, the worst case: a delete removes the stored record whatever org unit the request
 * names. The lookup answers from what is stored, as DHIS2 does: only records of the type asked for, with every
 * enrolment whatever its date. A record can have no enrolment at all.
 */
class FakeDhis2 {
    stored = new Map<Id, Stored>([
        ...A_IDS.map((id): [Id, Stored] => [id, patient(COUNTRY_A)]),
        ...B_IDS.map((id): [Id, Stored] => [id, patient(COUNTRY_B)]),
    ]);
    deleteRequests = 0;
    /** The lookups made, by kind, in order. */
    lookups: string[] = [];
    /** Ids a lookup adds to its answer although nobody asked for them. */
    leakIntoLookups: Id[] = [];
    /** Ids that only the lookups made after a delete request add to their answer (the confirm lookup). */
    leakAfterDelete: Id[] = [];

    import(req: TrackerPostRequest): FutureData<TrackerImportResult> {
        this.deleteRequests += 1;
        (req.trackedEntities ?? []).forEach(({ trackedEntity }) => this.stored.delete(trackedEntity));
        return Future.success(okResult());
    }

    getExistingTrackedEntitiesWithPrograms(
        ids: Id[],
        trackedEntityType: Id
    ): FutureData<{ trackedEntity: Id; orgUnit: Id; programs: Id[] }[]> {
        this.lookups.push("by type, with programs");
        const leaked = [...this.leakIntoLookups, ...(this.deleteRequests > 0 ? this.leakAfterDelete : [])];
        const found = [...ids, ...leaked].flatMap(id => {
            const record = this.stored.get(id);
            return record && record.trackedEntityType === trackedEntityType
                ? [{ trackedEntity: id, orgUnit: record.orgUnit, programs: record.enrollments.map(e => e.program) }]
                : [];
        });
        return Future.success(found);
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

function setup(dhis2 = new FakeDhis2(), options: { failTreeLookup?: boolean } = {}) {
    const flagsSet: Id[] = [];
    // Document id -> the ids list it holds. Country A's list is readable by anyone in the module (the finding).
    const documents: Record<string, unknown> = {
        listA: A_IDS,
        listB: B_IDS,
        listMixed: [...B_IDS, ...A_IDS],
        listObject: { ids: B_IDS },
        listNumbers: [1, 2],
    };
    const deleteFile = new DeleteRISIndividualFungalFile({
        trackerRepository: dhis2 as unknown as TrackerRepository,
        glassDocumentsRepository: {
            download: (id: string) => Future.success({ text: () => Promise.resolve(JSON.stringify(documents[id])) }),
        } as never,
        metadataRepository: {
            getOrgUnitAndDescendantIds: (id: Id) =>
                options.failTreeLookup ? Future.error("socket hang up") : Future.success(TREES[id] ?? []),
        } as never,
        glassUploadsRepository: {
            setEventListDataDeleted: (uploadId: Id) => {
                flagsSet.push(uploadId);
                return Future.success(undefined);
            },
        } as never,
    });
    // Country B's own upload record, whose list pointer may have been edited by its owner.
    const runForB = (eventListFileId: string, uploadFields: Partial<GlassUploads> = {}) =>
        deleteFile
            .delete(
                { id: "uploadB0001", orgUnit: COUNTRY_B, eventListFileId, ...uploadFields } as GlassUploads,
                undefined,
                "AMR - Individual",
                undefined
            )
            .toPromise();

    return { dhis2, flagsSet, runForB };
}

describe("deleting an upload's tracked entities from its id list", () => {
    it("deletes the records of the country's own upload (control)", async () => {
        const { dhis2, flagsSet, runForB } = setup();

        const summary = await runForB("listB");

        expect([...dhis2.stored.keys()].sort()).toEqual([...A_IDS].sort());
        expect(flagsSet).toEqual(["uploadB0001"]);
        expect(summary).toMatchObject({ status: "SUCCESS", importCount: { deleted: 2, total: 2 } });
    });

    it("deletes a record of the upload stored at an org unit below its country", async () => {
        const dhis2 = new FakeDhis2();
        dhis2.stored.set("patientB001", patient(B_FACILITY));
        const { flagsSet, runForB } = setup(dhis2);

        const summary = await runForB("listB");

        expect([...dhis2.stored.keys()].sort()).toEqual([...A_IDS].sort());
        expect(flagsSet).toEqual(["uploadB0001"]);
        expect(summary.status).toBe("SUCCESS");
    });

    it("refuses and deletes nothing when the org unit tree cannot be read", async () => {
        const dhis2 = new FakeDhis2();
        const { flagsSet, runForB } = setup(dhis2, { failTreeLookup: true });

        const summary = await runForB("listB");

        expect(dhis2.deleteRequests).toBe(0);
        expect(flagsSet).toEqual([]);
        expect(summary.status).toBe("ERROR");
        expect(summary.blockingErrors[0]?.error).toContain("org unit tree");
    });

    it("refuses and deletes nothing when the upload points at another country's list", async () => {
        const { dhis2, flagsSet, runForB } = setup();

        const summary = await runForB("listA");

        expect([...dhis2.stored.keys()].sort()).toEqual([...A_IDS, ...B_IDS].sort());
        expect(dhis2.deleteRequests).toBe(0);
        expect(flagsSet).toEqual([]);
        expect(summary.status).toBe("ERROR");
        expect(summary.importCount.deleted).toBe(0);
        expect(summary.blockingErrors.length).toBeGreaterThan(0);
    });

    it("refuses the whole job, including the country's own records, when one listed record is another country's", async () => {
        const { dhis2, flagsSet, runForB } = setup();

        const summary = await runForB("listMixed");

        expect(dhis2.stored.size).toBe(A_IDS.length + B_IDS.length);
        expect(dhis2.deleteRequests).toBe(0);
        expect(flagsSet).toEqual([]);
        expect(summary.status).toBe("ERROR");
    });

    it("refuses when a listed record of the country belongs to another program", async () => {
        const dhis2 = new FakeDhis2();
        dhis2.stored.set("patientB001", patient(COUNTRY_B, [enrolled(OTHER_PROGRAM)]));
        const { flagsSet, runForB } = setup(dhis2);

        const summary = await runForB("listB");

        expect(dhis2.stored.has("patientB001") && dhis2.stored.has("patientB002")).toBe(true);
        expect(dhis2.deleteRequests).toBe(0);
        expect(flagsSet).toEqual([]);
        expect(summary.status).toBe("ERROR");
    });

    it("refuses when a listed record of the country is also enrolled in another program", async () => {
        const dhis2 = new FakeDhis2();
        dhis2.stored.set("patientB001", patient(COUNTRY_B, [enrolled(AMRIProgramID), enrolled(OTHER_PROGRAM)]));
        const { flagsSet, runForB } = setup(dhis2);

        const summary = await runForB("listB");

        expect(dhis2.stored.has("patientB001") && dhis2.stored.has("patientB002")).toBe(true);
        expect(dhis2.deleteRequests).toBe(0);
        expect(flagsSet).toEqual([]);
        expect(summary.status).toBe("ERROR");
    });

    // Older uploads: future specimen dates were refused at import only from 9 Jun 2026
    it("deletes a record of the upload whose enrolment is dated in the future", async () => {
        const dhis2 = new FakeDhis2();
        dhis2.stored.set("patientB001", patient(COUNTRY_B, [enrolled(AMRIProgramID, "2099-01-01")]));
        const { flagsSet, runForB } = setup(dhis2);

        const summary = await runForB("listB");

        expect([...dhis2.stored.keys()].sort()).toEqual([...A_IDS].sort());
        expect(flagsSet).toEqual(["uploadB0001"]);
        expect(summary).toMatchObject({ status: "SUCCESS", importCount: { deleted: 2, total: 2 } });
    });

    // Rule B: deleting a record removes its enrolments, and GLASS creates record and enrolment together. A record
    // with no visible enrolment (deleted separately, hidden from the account, field omitted) is not known to be the upload's.
    it("refuses and deletes nothing when a listed record of the country has no enrolment", async () => {
        const dhis2 = new FakeDhis2();
        dhis2.stored.set("patientB001", patient(COUNTRY_B, []));
        const { flagsSet, runForB } = setup(dhis2);

        const summary = await runForB("listB");

        expect(dhis2.deleteRequests).toBe(0);
        expect(dhis2.stored.size).toBe(A_IDS.length + B_IDS.length);
        expect(flagsSet).toEqual([]);
        expect(summary.status).toBe("ERROR");
        expect(summary.blockingErrors[0]?.error).toContain(
            "1 of the 2 listed records that exist are not in the upload's program"
        );
    });

    it("refuses when a listed record of the country is enrolled only in another program", async () => {
        const dhis2 = new FakeDhis2();
        dhis2.stored.set("patientB001", patient(COUNTRY_B, [enrolled(OTHER_PROGRAM)]));
        const { flagsSet, runForB } = setup(dhis2);

        const summary = await runForB("listB");

        expect(dhis2.deleteRequests).toBe(0);
        expect(flagsSet).toEqual([]);
        expect(summary.status).toBe("ERROR");
    });

    it("never deletes a listed record of another tracked entity type", async () => {
        const dhis2 = new FakeDhis2();
        dhis2.stored.set("patientB001", { ...patient(COUNTRY_B), trackedEntityType: "otherType01" });
        const { runForB } = setup(dhis2);

        await runForB("listB");

        expect(dhis2.stored.has("patientB001")).toBe(true);
        expect(dhis2.stored.has("patientB002")).toBe(false);
    });

    it("checks org unit and program with one lookup per chunk, and confirms the delete with the same lookup", async () => {
        const { dhis2, runForB } = setup();

        await runForB("listB");

        expect(dhis2.lookups).toEqual(["by type, with programs", "by type, with programs"]);
    });

    it("fails closed when a lookup returns an id that was not requested", async () => {
        const dhis2 = new FakeDhis2();
        dhis2.leakIntoLookups = ["patientA001"];
        const { flagsSet, runForB } = setup(dhis2);

        const summary = await runForB("listB");

        expect(dhis2.stored.has("patientA001")).toBe(true);
        expect(dhis2.deleteRequests).toBe(0);
        expect(flagsSet).toEqual([]);
        expect(summary.status).toBe("ERROR");
    });

    // The 2.43 case: DHIS2 answers with a record nobody asked for that is in the upload's own org unit and program, so
    // only the "requested" check can refuse it (the org unit and program checks pass).
    it("refuses when a lookup returns a record that was not requested but is of the same country and program", async () => {
        const dhis2 = new FakeDhis2();
        dhis2.stored.set("patientB003", patient(COUNTRY_B));
        dhis2.leakIntoLookups = ["patientB003"];
        const { flagsSet, runForB } = setup(dhis2);

        const summary = await runForB("listB");

        expect([...dhis2.stored.keys()].sort()).toEqual([...A_IDS, ...B_IDS, "patientB003"].sort());
        expect(dhis2.deleteRequests).toBe(0);
        expect(flagsSet).toEqual([]);
        expect(summary.status).toBe("ERROR");
        expect(summary.blockingErrors[0]?.error).toBe(
            "Nothing was deleted: 1 of the 3 listed records that exist were returned by DHIS2 although not requested."
        );
    });

    it("does not report success when the lookup after the delete returns a record that was not requested", async () => {
        const dhis2 = new FakeDhis2();
        dhis2.stored.set("patientB003", patient(COUNTRY_B));
        dhis2.leakAfterDelete = ["patientB003"];
        const { flagsSet, runForB } = setup(dhis2);

        const outcome = await runForB("listB").then(
            summary => ({ summary }),
            (error: unknown) => ({ error: String(error) })
        );

        expect(flagsSet).toEqual([]);
        expect(outcome).toEqual({ error: expect.stringContaining("1 records that were not requested") });
    });

    it.each(["listObject", "listNumbers"])(
        "refuses a list document that is not a list of id strings (%s)",
        async name => {
            const { dhis2, flagsSet, runForB } = setup();

            const summary = await runForB(name);

            expect(dhis2.deleteRequests).toBe(0);
            expect(flagsSet).toEqual([]);
            expect(summary.status).toBe("ERROR");
        }
    );

    it("logs counts, not record ids", async () => {
        const written: string[] = [];
        const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
            written.push(String(chunk));
            return true;
        });
        try {
            await setup().runForB("listMixed");
            await setup().runForB("listB");
        } finally {
            stderr.mockRestore();
        }

        const log = written.join("");
        expect(log.length).toBeGreaterThan(0);
        [...A_IDS, ...B_IDS].forEach(id => expect(log).not.toContain(id));
    });
});
