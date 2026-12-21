import _ from "lodash";
import { TrackerImportResult } from "../../../../entities/data-entry/TrackerImportResult";
import { Future, FutureData } from "../../../../entities/Future";
import { GlassUploads } from "../../../../entities/GlassUploads";
import { Id } from "../../../../entities/Ref";
import { TrackerPostRequest } from "../../../../entities/TrackedEntityInstance";
import { TrackerRepository } from "../../../../repositories/TrackerRepository";
import { DeleteRISIndividualFungalFile } from "../../amr-individual-fungal/DeleteRISIndividualFungalFile";
import { AMR_GLASS_AMR_TET_PATIENT, AMRIProgramID } from "../../amr-individual-fungal/ImportRISIndividualFungalFile";

// What a country user needs to delete an Individual or Fungal upload from the browser. DHIS2 2.41 (stock source,
// tracker/imports/validation/validator/trackedentity/SecurityOwnershipValidator.java:114-118) refuses a tracked entity
// delete with E1100 when the entity has a live enrolment and the user lacks F_TEI_CASCADE_DELETE, and checks nothing
// else about authorities for it; the enrolments and events are then removed by DHIS2 itself, unchecked
// (DefaultTrackerObjectsDeletionService.java:145-181). F_ENROLLMENT_CASCADE_DELETE is checked only when an enrolment
// is deleted on its own (enrollment/SecurityOwnershipValidator.java:83-91). These tests model that rule offline and
// pin what the app sends, so the minimum authority stays one authority. The WIDP fork's source was not read.

const COUNTRY = "countryAAA1";
const OTHER_COUNTRY = "countryBBB1";
const SECOND_PROGRAM = "secondProg1"; // same entity type as the Individual program on PROD (the "-APDV" program)
const UPLOAD_IDS = ["patient0001", "patient0002", "patient0003"];
const UNLISTED_IDS = ["patient0098", "patient0099"];
const TREES: Record<Id, Id[]> = { [COUNTRY]: [COUNTRY], [OTHER_COUNTRY]: [OTHER_COUNTRY] };

const CASCADE = "F_TEI_CASCADE_DELETE";
const ENROLLMENT_CASCADE = "F_ENROLLMENT_CASCADE_DELETE";
const E1100 = (id: Id) =>
    `User: \`countryUser\`, is lacking 'F_TEI_CASCADE_DELETE' authority to delete TrackedEntity: \`${id}\`.`;

type Stored = { orgUnit: Id; trackedEntityType: Id; enrollments: { program: Id; events: number }[] };
const stored = (orgUnit: Id, programs: Id[] = [AMRIProgramID], events = 2): Stored => ({
    orgUnit,
    trackedEntityType: AMR_GLASS_AMR_TET_PATIENT,
    enrollments: programs.map(program => ({ program, events })),
});

/** DHIS2 for one signed-in user: the entity delete rule above and a delete that cascades to enrolments and events. */
class FakeDhis2 {
    records = new Map<Id, Stored>([
        ...[...UPLOAD_IDS, ...UNLISTED_IDS].map((id): [Id, Stored] => [id, stored(COUNTRY)]),
    ]);
    requests: TrackerPostRequest[] = [];
    deletedEnrollments = 0;
    deletedEvents = 0;
    /** The refusal reaches the app as a failed request (HTTP 409) instead of an ERROR answer. */
    refusalAsHttpError = false;

    constructor(private authorities: string[]) {}

    import(req: TrackerPostRequest): FutureData<TrackerImportResult> {
        this.requests.push(req);
        const requested = (req.trackedEntities ?? []).map(({ trackedEntity }) => trackedEntity);
        const refused = requested.filter(id => {
            const record = this.records.get(id);
            return record && record.enrollments.length > 0 && !this.authorities.includes(CASCADE);
        });

        // The whole request is refused when one entity is (DHIS2 imports are atomic by default).
        if (refused.length > 0) {
            if (this.refusalAsHttpError) return Future.error(`HTTP 409: ${E1100(refused[0] as Id)}`);
            return Future.success(
                result(
                    "ERROR",
                    refused.map(id => E1100(id))
                )
            );
        }

        requested.forEach(id => {
            const record = this.records.get(id);
            if (!record) return;
            this.deletedEnrollments += record.enrollments.length;
            this.deletedEvents += _.sum(record.enrollments.map(({ events }) => events));
            this.records.delete(id);
        });
        return Future.success(result("OK", []));
    }

    getExistingTrackedEntitiesWithPrograms(
        ids: Id[],
        trackedEntityType: Id
    ): FutureData<{ trackedEntity: Id; orgUnit: Id; programs: Id[] }[]> {
        return Future.success(
            ids.flatMap(id => {
                const record = this.records.get(id);
                return record && record.trackedEntityType === trackedEntityType
                    ? [{ trackedEntity: id, orgUnit: record.orgUnit, programs: record.enrollments.map(e => e.program) }]
                    : [];
            })
        );
    }
}

function result(status: "OK" | "ERROR", messages: string[]): TrackerImportResult {
    return {
        status,
        message: "",
        stats: { created: 0, updated: 0, deleted: 0, ignored: 0, total: 0 },
        validationReport: {
            errorReports: messages.map(message => ({ message, errorCode: "E1100", uid: "" })),
            warningReports: [],
        },
        bundleReport: { typeReportMap: { EVENT: { objectReports: [] }, TRACKED_ENTITY: { objectReports: [] } } },
    };
}

function setup(authorities: string[], listedIds: Id[] = UPLOAD_IDS) {
    const dhis2 = new FakeDhis2(authorities);
    const markedDeleted: Id[] = [];
    const deleteFile = new DeleteRISIndividualFungalFile({
        trackerRepository: dhis2 as unknown as TrackerRepository,
        glassDocumentsRepository: {
            download: () => Future.success({ text: () => Promise.resolve(JSON.stringify(listedIds)) }),
        } as never,
        metadataRepository: {
            getOrgUnitAndDescendantIds: (id: Id) => Future.success(TREES[id] ?? []),
        } as never,
        glassUploadsRepository: {
            setEventListDataDeleted: (uploadId: Id) => {
                markedDeleted.push(uploadId);
                return Future.success(undefined);
            },
        } as never,
    });
    const run = (orgUnit: Id = COUNTRY) =>
        deleteFile
            .delete(
                { id: "upload000001", orgUnit, eventListFileId: "list0000001" } as GlassUploads,
                undefined,
                "AMR - Individual",
                undefined
            )
            .toPromise();
    return { dhis2, markedDeleted, run };
}

describe("browser delete of an Individual or Fungal upload: the minimum DHIS2 authority", () => {
    it("works for a user holding F_TEI_CASCADE_DELETE alone and removes the records with their enrolments and events", async () => {
        const { dhis2, markedDeleted, run } = setup([CASCADE]);

        const summary = await run();

        expect(summary).toMatchObject({ status: "SUCCESS", importCount: { deleted: 3, total: 3 } });
        expect([...dhis2.records.keys()].sort()).toEqual([...UNLISTED_IDS].sort());
        expect(dhis2.deletedEnrollments).toBe(3);
        expect(dhis2.deletedEvents).toBe(6);
        expect(markedDeleted).toEqual(["upload000001"]);
    });

    it("sends only tracked entity deletes with no nested enrolment or event, so F_ENROLLMENT_CASCADE_DELETE is never exercised", async () => {
        const ids = _.range(45).map(i => `patient${String(i + 100).padStart(4, "0")}`);
        const { dhis2, run } = setup([CASCADE], ids);
        ids.forEach(id => dhis2.records.set(id, stored(COUNTRY)));

        await run();

        expect(dhis2.requests.map(request => Object.keys(request))).toEqual([
            ["trackedEntities"],
            ["trackedEntities"],
            ["trackedEntities"],
        ]);
        const sent = dhis2.requests.flatMap(request => request.trackedEntities ?? []);
        expect(sent).toHaveLength(45);
        sent.forEach(entity => expect(entity.enrollments).toEqual([]));
        // Every listed record is gone; the country's other records are not touched.
        expect([...dhis2.records.keys()].sort()).toEqual([...UPLOAD_IDS, ...UNLISTED_IDS].sort());
    });

    it("is refused for a user without it: nothing is deleted, the upload is not marked deleted, the summary names the authority", async () => {
        const { dhis2, markedDeleted, run } = setup([ENROLLMENT_CASCADE, "F_UNCOMPLETE_EVENT"]);

        const summary = await run();

        expect(summary.status).toBe("ERROR");
        expect(summary.importCount).toMatchObject({ deleted: 0, ignored: 3, total: 3 });
        expect(summary.blockingErrors.map(({ error }) => error).join(" ")).toContain("F_TEI_CASCADE_DELETE");
        expect(dhis2.records.size).toBe(UPLOAD_IDS.length + UNLISTED_IDS.length);
        expect(dhis2.deletedEnrollments + dhis2.deletedEvents).toBe(0);
        expect(markedDeleted).toEqual([]);
    });

    it("holding F_ENROLLMENT_CASCADE_DELETE without F_TEI_CASCADE_DELETE does not help", async () => {
        const { dhis2, run } = setup([ENROLLMENT_CASCADE]);

        const summary = await run();

        expect(summary.status).toBe("ERROR");
        expect(dhis2.records.size).toBe(UPLOAD_IDS.length + UNLISTED_IDS.length);
    });

    it("is refused the same way when DHIS2 answers the refusal as an HTTP 409 failure, with one request per chunk and no retry storm", async () => {
        const ids = _.range(45).map(i => `patient${String(i + 100).padStart(4, "0")}`);
        const { dhis2, markedDeleted, run } = setup([], ids);
        ids.forEach(id => dhis2.records.set(id, stored(COUNTRY)));
        dhis2.refusalAsHttpError = true;

        const summary = await run();

        expect(summary.status).toBe("ERROR");
        expect(summary.importCount).toMatchObject({ deleted: 0, total: 45 });
        expect(dhis2.requests).toHaveLength(3);
        expect(markedDeleted).toEqual([]);
        expect(dhis2.records.size).toBe(45 + UPLOAD_IDS.length + UNLISTED_IDS.length);
    });

    describe("with the authority held, the app's own limits still apply (they are app-only: a direct API call skips them)", () => {
        it("a record also enrolled in a second program of the same entity type is refused before any request", async () => {
            const { dhis2, markedDeleted, run } = setup([CASCADE]);
            dhis2.records.set("patient0002", stored(COUNTRY, [AMRIProgramID, SECOND_PROGRAM]));

            const summary = await run();

            expect(summary.status).toBe("ERROR");
            expect(dhis2.requests).toHaveLength(0);
            expect(dhis2.records.size).toBe(UPLOAD_IDS.length + UNLISTED_IDS.length);
            expect(markedDeleted).toEqual([]);
        });

        it("a listed record of another country is refused before any request, and so are the country's own listed records", async () => {
            const { dhis2, run } = setup([CASCADE]);
            dhis2.records.set("patient0003", stored(OTHER_COUNTRY));

            const summary = await run();

            expect(summary.status).toBe("ERROR");
            expect(dhis2.requests).toHaveLength(0);
            expect(dhis2.records.size).toBe(UPLOAD_IDS.length + UNLISTED_IDS.length);
        });

        it("only the listed records are in the requests: the country's other records are never touched", async () => {
            const { dhis2, run } = setup([CASCADE]);

            await run();

            const sent = dhis2.requests.flatMap(request => request.trackedEntities ?? []).map(e => e.trackedEntity);
            expect(sent.sort()).toEqual([...UPLOAD_IDS].sort());
            UNLISTED_IDS.forEach(id => expect(dhis2.records.has(id)).toBe(true));
        });
    });
});
