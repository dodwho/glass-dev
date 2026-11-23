import _ from "lodash";
import { D2Api } from "@eyeseetea/d2-api/2.41";
import { Id } from "../../domain/entities/Ref";
import { waitForJob } from "../../data/repositories/utils/waitForJob";
import { AmcDeleteReader, AmcDeleteWriter, ReadRecord } from "./amcDeletePeriodOu";

/** The DHIS2 side of amc_delete_data_for_period_ou: the same reads and DELETE imports the script always made. */

const PAGE_SIZE = 250;
/** Kosovo is not a level-3 org unit on every instance (special-cased in the bulk upload script too). */
const KOSOVO_CODE = "601624";
const KOSOVO_ID = "I8AMbKhxlj9";

async function readAllPages(readPage: (page: number) => Promise<ReadRecord[]>): Promise<ReadRecord[]> {
    const records: ReadRecord[] = [];
    for (let page = 1; ; page++) {
        const read = await readPage(page);
        records.push(...read);
        if (read.length < PAGE_SIZE) break;
    }
    return records;
}

export function createAmcD2Reader(api: D2Api): AmcDeleteReader {
    return {
        async resolvePrograms(programIds) {
            const response = await api.models.programs
                .get({
                    fields: { id: true, name: true, programType: true },
                    filter: { id: { in: programIds } },
                    paging: false,
                })
                .getData();
            const byId = _.keyBy(response.objects, program => program.id);
            return _.compact(
                programIds.map(id => {
                    const program = byId[id];
                    if (!program) return undefined;
                    return {
                        id,
                        name: program.name,
                        // A tracker program is cleared by deleting its tracked entities; an event program by its events.
                        kind:
                            program.programType === "WITH_REGISTRATION"
                                ? ("trackedEntities" as const)
                                : ("events" as const),
                    };
                })
            );
        },

        async orgUnitIdsByCode() {
            const response = await api.models.organisationUnits
                .get({ fields: { id: true, code: true }, filter: { level: { eq: "3" } }, paging: false })
                .getData();
            const ids: Record<string, Id> = {};
            response.objects.forEach(orgUnit => {
                if (orgUnit.code) ids[orgUnit.code] = orgUnit.id;
            });
            ids[KOSOVO_CODE] = KOSOVO_ID;
            return ids;
        },

        trackedEntities(orgUnitId, period, programId) {
            return readAllPages(async page => {
                const response = await api.tracker.trackedEntities
                    .get({
                        program: programId,
                        orgUnit: orgUnitId,
                        ouMode: "SELECTED",
                        enrollmentEnrolledAfter: `${period}-01-01`,
                        enrollmentEnrolledBefore: `${period}-12-31`,
                        fields: { trackedEntity: true, orgUnit: true },
                        page,
                        pageSize: PAGE_SIZE,
                    })
                    .getData();
                const instances = (response.instances ?? []) as { trackedEntity?: string; orgUnit?: string }[];
                return _.compact(
                    instances.map(i => (i.trackedEntity ? { id: i.trackedEntity, orgUnit: i.orgUnit } : undefined))
                );
            });
        },

        events(orgUnitId, period, programId) {
            return readAllPages(async page => {
                const response = await api.tracker.events
                    .get({
                        program: programId,
                        orgUnit: orgUnitId,
                        ouMode: "SELECTED",
                        occurredAfter: `${period}-01-01`,
                        occurredBefore: `${period}-12-31`,
                        fields: { event: true, orgUnit: true },
                        page,
                        pageSize: PAGE_SIZE,
                    })
                    .getData();
                const instances = (response.instances ?? []) as { event?: string; orgUnit?: string }[];
                return _.compact(instances.map(i => (i.event ? { id: i.event, orgUnit: i.orgUnit } : undefined)));
            });
        },
    };
}

type DeleteJobResult = {
    status?: string;
    stats?: { deleted?: number };
    validationReport?: { errorReports?: { message?: string }[] };
};

/**
 * One tracker DELETE import, waited for. The script used to log an ERROR and carry on, and to read an unknown result as
 * "0 deleted"; both now fail the batch, so the audit record says what happened. The deleted count is not compared
 * with the batch here (DHIS2 itself reports a record that no longer exists as an error); the read-back after the run
 * checks the end state.
 */
async function trackerDelete(api: D2Api, payload: unknown, label: string): Promise<void> {
    const postResponse = await api.tracker
        .postAsync({ importStrategy: "DELETE", skipRuleEngine: true }, payload as any)
        .getData();
    const result = (await waitForJob(
        api,
        "TRACKER_IMPORT_JOB",
        postResponse.response.id
    ).toPromise()) as DeleteJobResult | null;
    if (!result) throw new Error(`${label}: DHIS2 gave no result for the delete job ${postResponse.response.id}`);
    if (result.status === "ERROR") {
        const messages = (result.validationReport?.errorReports ?? []).map(report => report.message ?? "").slice(0, 3);
        throw new Error(
            `${label}: the delete job ended with ERROR${messages.length ? `: ${messages.join(" | ")}` : ""}`
        );
    }
}

export function createAmcD2Writer(api: D2Api): AmcDeleteWriter {
    return {
        deleteTrackedEntities: entities =>
            trackerDelete(
                api,
                { trackedEntities: entities.map(entity => ({ trackedEntity: entity.id, orgUnit: entity.orgUnit })) },
                "trackedEntities"
            ),
        deleteEvents: ids => trackerDelete(api, { events: ids.map(id => ({ event: id })) }, "events"),
    };
}
