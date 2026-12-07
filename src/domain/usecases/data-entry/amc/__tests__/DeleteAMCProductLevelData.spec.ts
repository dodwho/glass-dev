import { TrackerImportResult } from "../../../../entities/data-entry/TrackerImportResult";
import { Future, FutureData } from "../../../../entities/Future";
import { GlassUploads } from "../../../../entities/GlassUploads";
import { Id } from "../../../../entities/Ref";
import { TrackerPostRequest } from "../../../../entities/TrackedEntityInstance";
import { TrackerRepository } from "../../../../repositories/TrackerRepository";
import { DeleteAMCProductLevelData } from "../DeleteAMCProductLevelData";
import { AMC_PRODUCT_REGISTER_PROGRAM_ID, AMR_GLASS_AMC_TET_PRODUCT_REGISTER } from "../ImportAMCProductLevelData";

const PRODUCT_IDS = ["prod0000001", "prod0000002", "prod0000003"];
const CALCULATED_IDS = ["calc0000001", "calc0000002"];
const UPLOAD_ORG_UNIT = "orgUnit0001";
const FACILITY = "facility001";
const OTHER_COUNTRY = "otherCntry1";
/** The upload's country and the org units below it, as the tree lookup answers. */
const UPLOAD_TREE = [UPLOAD_ORG_UNIT, FACILITY];

class FakeDhis2 {
    existing = new Set<Id>([...PRODUCT_IDS, ...CALCULATED_IDS]);
    /** Tracked entities whose delete request is answered with an error and does nothing. */
    stuck = new Set<Id>();
    /** Records stored somewhere other than the upload's country. */
    orgUnitOf = new Map<Id, Id>();

    import(req: TrackerPostRequest): FutureData<TrackerImportResult> {
        const ids = [
            ...(req.trackedEntities ?? []).map(({ trackedEntity }) => trackedEntity),
            ...(req.events ?? []).map(({ event }) => event),
        ];
        ids.filter(id => !this.stuck.has(id)).forEach(id => this.existing.delete(id));
        return ids.some(id => this.stuck.has(id)) ? Future.error("socket hang up") : Future.success(okResult());
    }

    getExistingTrackedEntitiesWithPrograms(
        ids: Id[],
        trackedEntityType: Id
    ): FutureData<{ trackedEntity: Id; orgUnit: Id; programs: Id[] }[]> {
        return Future.success(
            trackedEntityType !== AMR_GLASS_AMC_TET_PRODUCT_REGISTER
                ? []
                : ids
                      .filter(id => this.existing.has(id) && PRODUCT_IDS.includes(id))
                      .map(id => ({
                          trackedEntity: id,
                          orgUnit: this.orgUnitOf.get(id) ?? UPLOAD_ORG_UNIT,
                          programs: [AMC_PRODUCT_REGISTER_PROGRAM_ID],
                      }))
        );
    }

    getExistingEvents(ids: Id[], program: Id): FutureData<{ event: Id; orgUnit: Id; program: Id }[]> {
        return Future.success(
            ids
                .filter(id => this.existing.has(id))
                .map(id => ({ event: id, orgUnit: this.orgUnitOf.get(id) ?? UPLOAD_ORG_UNIT, program }))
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

function setup(dhis2 = new FakeDhis2()) {
    const flagsSet: string[] = [];
    const documents: Record<string, Id[]> = { productList: PRODUCT_IDS, calculatedList: CALCULATED_IDS };
    // No excelRepository and no instanceRepository: the delete must not need the original file.
    const deleteProducts = new DeleteAMCProductLevelData({
        trackerRepository: dhis2 as unknown as TrackerRepository,
        glassDocumentsRepository: {
            download: (id: string) => Future.success({ text: () => Promise.resolve(JSON.stringify(documents[id])) }),
        } as never,
        metadataRepository: {
            getOrgUnitAndDescendantIds: (id: Id) => Future.success(id === UPLOAD_ORG_UNIT ? UPLOAD_TREE : []),
        } as never,
        amcSubstanceDataRepository: {} as never,
        glassUploadsRepository: {
            setEventListDataDeleted: () => {
                flagsSet.push("products");
                return Future.success(undefined);
            },
            setCalculatedEventListDataDeleted: () => {
                flagsSet.push("calculated");
                return Future.success(undefined);
            },
        } as never,
    });
    const run = (uploadFields: Partial<GlassUploads>) =>
        deleteProducts
            .delete({ id: "upload00001", orgUnit: UPLOAD_ORG_UNIT, ...uploadFields } as GlassUploads, undefined)
            .toPromise();

    return { dhis2, flagsSet, run };
}

describe("DeleteAMCProductLevelData", () => {
    it("deletes the products and the calculated events of an upload without reading its file", async () => {
        const { dhis2, flagsSet, run } = setup();

        const summary = await run({ eventListFileId: "productList", calculatedEventListFileId: "calculatedList" });

        expect(dhis2.existing.size).toBe(0);
        expect(flagsSet).toEqual(["products", "calculated"]);
        expect(summary).toMatchObject({ status: "SUCCESS", importCount: { deleted: 5, total: 5 } });
    });

    it("leaves the calculated events and the flags unset when a product is not deleted", async () => {
        const dhis2 = new FakeDhis2();
        dhis2.stuck.add("prod0000002");
        const { flagsSet, run } = setup(dhis2);

        const summary = await run({ eventListFileId: "productList", calculatedEventListFileId: "calculatedList" });

        expect(summary.status).toBe("ERROR");
        expect(summary.importCount).toMatchObject({ deleted: 2, ignored: 1, total: 3 });
        expect(flagsSet).toEqual([]);
        expect(dhis2.existing).toEqual(new Set(["prod0000002", ...CALCULATED_IDS]));
    });

    it("deletes only the listed products that exist and succeeds when some listed ids were never stored (B-15 saves the list before the products)", async () => {
        const dhis2 = new FakeDhis2();
        dhis2.existing.delete("prod0000002");
        const requested: Id[][] = [];
        const send = dhis2.import.bind(dhis2);
        dhis2.import = req => {
            requested.push((req.trackedEntities ?? []).map(({ trackedEntity }) => trackedEntity));
            return send(req);
        };
        const { flagsSet, run } = setup(dhis2);

        const summary = await run({ eventListFileId: "productList" });

        expect(requested.flat()).toEqual(["prod0000001", "prod0000003"]);
        expect(summary).toMatchObject({ status: "SUCCESS", importCount: { deleted: 2, ignored: 0, total: 2 } });
        expect(flagsSet).toContain("products");
    });

    it("marks an upload as deleted when none of the listed products was ever stored", async () => {
        const dhis2 = new FakeDhis2();
        PRODUCT_IDS.forEach(id => dhis2.existing.delete(id));
        const { flagsSet, run } = setup(dhis2);

        const summary = await run({ eventListFileId: "productList" });

        expect(summary.status).toBe("SUCCESS");
        expect(flagsSet).toContain("products");
    });

    // Product records take their org unit from the file; the import has refused another org unit only since 10 Jan 2024.
    it("refuses a legacy upload (15 Nov 2023 to 10 Jan 2024) whose file stored a product under another country", async () => {
        const dhis2 = new FakeDhis2();
        dhis2.orgUnitOf.set("prod0000002", OTHER_COUNTRY);
        const { flagsSet, run } = setup(dhis2);

        const summary = await run({ eventListFileId: "productList", calculatedEventListFileId: "calculatedList" });

        expect(summary.status).toBe("ERROR");
        expect(flagsSet).toEqual([]);
        expect(dhis2.existing.size).toBe(5);
    });

    it("deletes a legacy product stored at an org unit below the upload's country", async () => {
        const dhis2 = new FakeDhis2();
        dhis2.orgUnitOf.set("prod0000002", FACILITY);
        const { flagsSet, run } = setup(dhis2);

        const summary = await run({ eventListFileId: "productList", calculatedEventListFileId: "calculatedList" });

        expect(summary.status).toBe("SUCCESS");
        expect(flagsSet).toEqual(["products", "calculated"]);
        expect(dhis2.existing.size).toBe(0);
    });

    it("marks an upload without a product list as deleted", async () => {
        const { dhis2, flagsSet, run } = setup();

        const summary = await run({});

        expect(flagsSet).toEqual(["products"]);
        expect(dhis2.existing.size).toBe(5);
        expect(summary.status).toBe("SUCCESS");
    });
});
