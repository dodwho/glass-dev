import _ from "lodash";
import { Id } from "../../domain/entities/Ref";
import {
    AMC_CALCULATED_CONSUMPTION_DATA_PROGRAM_ID,
    AMC_PRODUCT_REGISTER_PROGRAM_ID,
    AMC_RAW_SUBSTANCE_CONSUMPTION_PROGRAM_ID,
} from "../../domain/entities/data-entry/amc/amcProgramIds";
import { buildOperatorPlan, OperatorGuardError, OperatorPlan, OperatorPolicy, OwnershipResult } from "./operatorGuard";

/*
 * amc_delete_data_for_period_ou: for each (org unit, year) delete every tracked entity or event of the AMC programs
 * in TARGET_PROGRAM_IDS. Whether a program is cleared as tracked entities or as events is read from the instance's
 * own metadata. Kept free of DHIS2 access so the plan, the ownership test and the batching are tested with fakes;
 * amcDeletePeriodOuD2.ts holds the DHIS2 reads and the DELETE import, and the script wires them to the guard.
 */

export const AMC_DELETE_OPERATION = "delete-amc-data-for-period-ou";

/**
 * Every AMC program a country+year's data can live in. The three APVD copies are cleaned as a precaution: a
 * country+year is only truly re-uploadable if no stale rows survive in them either. They are skipped, with a
 * warning, wherever they do not exist.
 */
export const TARGET_PROGRAM_IDS: Id[] = [
    AMC_PRODUCT_REGISTER_PROGRAM_ID,
    AMC_CALCULATED_CONSUMPTION_DATA_PROGRAM_ID,
    AMC_RAW_SUBSTANCE_CONSUMPTION_PROGRAM_ID,
    // APVD copies of the above.
    "zMD4VltVy3v",
    "x6AC7eEnOHS",
    "s6WqZFyx88P",
];

export const DELETE_CHUNK = 100;
/** One run clears a few countries and years, not the whole instance. */
export const MAX_ORG_UNITS = 5;
export const MAX_PERIODS = 5;
export const DEFAULT_MAX_RECORDS = 5000;

export type RecordKind = "trackedEntities" | "events";
export type TargetProgram = { id: Id; name: string; kind: RecordKind };

/** What the read returned for one record. orgUnit is the record's own org unit, as DHIS2 reported it. */
export type ReadRecord = { id: Id; orgUnit?: Id };

/** Reads only. Programs that do not exist on the instance are left out of resolvePrograms. */
export interface AmcDeleteReader {
    resolvePrograms(programIds: Id[]): Promise<TargetProgram[]>;
    /** Level-3 org unit ids by code, Kosovo included. */
    orgUnitIdsByCode(): Promise<Record<string, Id>>;
    trackedEntities(orgUnitId: Id, period: string, programId: Id): Promise<ReadRecord[]>;
    events(orgUnitId: Id, period: string, programId: Id): Promise<ReadRecord[]>;
}

/** One DELETE import. Throws unless DHIS2 reports the import finished without ERROR. */
export interface AmcDeleteWriter {
    deleteTrackedEntities(entities: { id: Id; orgUnit: Id }[]): Promise<void>;
    deleteEvents(ids: Id[]): Promise<void>;
}

export type AmcRequest = { orgUnitCodes: string[]; periods: string[] };

export type AmcRecord = {
    kind: RecordKind;
    id: Id;
    programId: Id;
    programName: string;
    orgUnitCode: string;
    /** The org unit the operator named (resolved from the code). */
    orgUnitId: Id;
    /** The org unit the record itself is in, as read. */
    recordOrgUnit?: Id;
    period: string;
};

/** Refuses a request that is empty, malformed or wider than one run may be. Pure; run before any DHIS2 request. */
export function checkAmcRequest(request: AmcRequest): AmcRequest {
    const orgUnitCodes = _.uniq(request.orgUnitCodes);
    const periods = _.uniq(request.periods);
    if (orgUnitCodes.length === 0) throw new OperatorGuardError("Name at least one org unit code.");
    if (periods.length === 0) throw new OperatorGuardError("Name at least one period.");
    const invalid = periods.filter(period => !/^\d{4}$/.test(period));
    if (invalid.length > 0) throw new OperatorGuardError(`Periods must be 4-digit years, got: ${invalid.join(", ")}`);
    if (orgUnitCodes.length > MAX_ORG_UNITS)
        throw new OperatorGuardError(`${orgUnitCodes.length} org units is over the limit of ${MAX_ORG_UNITS} per run.`);
    if (periods.length > MAX_PERIODS)
        throw new OperatorGuardError(`${periods.length} periods is over the limit of ${MAX_PERIODS} per run.`);
    return { orgUnitCodes, periods };
}

function notOwned(reason: string): OwnershipResult {
    return { owned: false, reason };
}

/**
 * A record is deleted only if it was read from one of the AMC target programs, for the org unit and year the operator
 * named, and DHIS2 itself reported the record in that org unit. Anything else stops the whole run.
 */
export function checkAmcOwnership(record: AmcRecord): OwnershipResult {
    const label = `${record.kind} ${record.id} (${record.programId}, ${record.orgUnitCode} ${record.period})`;
    if (!TARGET_PROGRAM_IDS.includes(record.programId))
        return notOwned(`${label}: program is not an AMC target program`);
    if (!/^\d{4}$/.test(record.period)) return notOwned(`${label}: period is not a 4-digit year`);
    if (!record.recordOrgUnit) return notOwned(`${label}: the read did not say which org unit the record is in`);
    if (record.recordOrgUnit !== record.orgUnitId)
        return notOwned(`${label}: the record is in org unit ${record.recordOrgUnit}, not ${record.orgUnitId}`);
    return { owned: true };
}

const recordKey = (record: Pick<AmcRecord, "kind" | "id">) => `${record.kind}:${record.id}`;

function describe(record: AmcRecord): string {
    return `${record.orgUnitCode} ${record.period} ${record.programName}: ${
        record.kind === "events" ? "event" : "tracked entity"
    } ${record.id}`;
}

/**
 * Reads every record that --execute would delete. Writes nothing. A tracked entity can be enrolled in more than one
 * of these programs, or in more than one of the named years, and deleting it removes it outright; a second DELETE of
 * it would fail. So a record that comes back twice anywhere in the run is planned once, under the first read.
 */
export async function planAmcDeletion(
    reader: AmcDeleteReader,
    request: AmcRequest,
    warn: (line: string) => void = () => undefined
): Promise<OperatorPlan<AmcRecord>> {
    const { orgUnitCodes, periods } = checkAmcRequest(request);

    const programs = await reader.resolvePrograms(TARGET_PROGRAM_IDS);
    TARGET_PROGRAM_IDS.filter(id => !programs.some(program => program.id === id)).forEach(id =>
        warn(`[skip] program ${id} does not exist on this instance`)
    );

    const orgUnitIds = await reader.orgUnitIdsByCode();
    const unknown = orgUnitCodes.filter(code => !orgUnitIds[code]);
    if (unknown.length > 0) throw new OperatorGuardError(`Unknown org unit code(s): ${unknown.join(", ")}`);

    const records: AmcRecord[] = [];
    const seen = new Set<string>();
    for (const orgUnitCode of orgUnitCodes) {
        const orgUnitId = orgUnitIds[orgUnitCode] as Id;
        for (const period of periods) {
            for (const program of programs) {
                const read =
                    program.kind === "trackedEntities"
                        ? await reader.trackedEntities(orgUnitId, period, program.id)
                        : await reader.events(orgUnitId, period, program.id);
                read.forEach(entry => {
                    const key = recordKey({ kind: program.kind, id: entry.id });
                    if (seen.has(key)) return;
                    seen.add(key);
                    records.push({
                        kind: program.kind,
                        id: entry.id,
                        programId: program.id,
                        programName: program.name,
                        orgUnitCode,
                        orgUnitId,
                        recordOrgUnit: entry.orgUnit,
                        period,
                    });
                });
            }
        }
    }

    return buildOperatorPlan({
        operation: AMC_DELETE_OPERATION,
        objectType: "AMC record (tracked entity or event)",
        ownershipBasis:
            "tracked entities and events read from the AMC programs in the GLASS target list, in the level-3 org " +
            "unit named by code, enrolled or occurring in the named year; DHIS2 itself reported each record in " +
            "that org unit. Each tracked entity is deleted WHOLE, with all its enrollments and events, including " +
            "those in other years; the year only selects which tracked entities are deleted",
        scope: {
            orgUnits: orgUnitCodes.join(","),
            periods: periods.join(","),
            programs: `${programs.length} of ${TARGET_PROGRAM_IDS.length}`,
            records: records.length,
            trackedEntities: records.filter(record => record.kind === "trackedEntities").length,
            events: records.filter(record => record.kind === "events").length,
        },
        items: records,
        describe,
        checkOwnership: checkAmcOwnership,
        concurrency: 1,
    });
}

/** Deletes one batch: its tracked entities in one DELETE import and its events in another. Throws on any failure. */
export function applyAmcBatch(writer: AmcDeleteWriter) {
    return {
        batchSize: DELETE_CHUNK,
        applyBatch: async (records: AmcRecord[]): Promise<void> => {
            const entities = records.filter(record => record.kind === "trackedEntities");
            const events = records.filter(record => record.kind === "events");
            if (entities.length > 0)
                await writer.deleteTrackedEntities(
                    entities.map(record => ({ id: record.id, orgUnit: record.orgUnitId }))
                );
            if (events.length > 0) await writer.deleteEvents(events.map(record => record.id));
        },
    };
}

/** Bounded by --max-records; --execute needs the exact record count from the dry run. One batch at a time. */
export function amcDeletePolicy(params: { expectedCount?: number; maxRecords: number }): OperatorPolicy {
    return {
        maxObjects: params.maxRecords,
        expectedCount: params.expectedCount,
        requireExpectedCount: true,
        maxConcurrency: 1,
        requiredScope: ["orgUnits", "periods", "programs", "records"],
    };
}

/**
 * The read-back after a delete: reads the same org units and years again and names how many of the deleted records
 * can still be read (undefined when none). Records that appeared after the plan was read (a new upload) are not
 * part of this run, so they are not counted.
 */
export async function checkDeleted(
    reader: AmcDeleteReader,
    request: AmcRequest,
    deleted: OperatorPlan<AmcRecord>
): Promise<string | undefined> {
    const deletedKeys = new Set(deleted.items.map(entry => recordKey(entry.item)));
    const again = await planAmcDeletion(reader, request);
    const remaining = again.items.filter(entry => deletedKeys.has(recordKey(entry.item)));
    if (remaining.length === 0) return undefined;
    return (
        `${remaining.length} of the ${deletedKeys.size} deleted records can still be read, e.g. ` +
        remaining
            .slice(0, 3)
            .map(entry => entry.label)
            .join("; ")
    );
}
