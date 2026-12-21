import _ from "lodash";
import { CancelableResponse } from "@eyeseetea/d2-api/repositories/CancelableResponse";
import { GlassDataSubmission } from "../../../domain/entities/GlassDataSubmission";
import { D2Api } from "../../../types/d2-api";
import {
    dataSubmissionsProgramIds as ids,
    historyFromEvents,
    isWhoStage,
    parseDataSubmissionKey,
    toTrackedEntity,
} from "../utils/dataSubmissionsProgram";

export type FakeEntity = {
    trackedEntity: string;
    orgUnit: string;
    /** Set when the entity was deleted: DHIS2 keeps the row and hides it unless `includeDeleted` is asked for. */
    deleted?: boolean;
    attributes: { attribute: string; value: string }[];
    enrollments: { enrollment: string; program: string; deleted?: boolean; events: any[] }[];
};

export type FakeOptions = {
    /** Org units the user may search; any other gives the 403 DEV gave a country account (10 Nov). */
    searchableOrgUnits?: string[];
    /** Another tab or machine creates this submission just before our creation arrives. */
    createdByOtherTab?: GlassDataSubmission;
    /** DHIS2 checks the key before it saves, so two simultaneous creations of one key both succeed (DEV, 10 Nov). */
    duplicateKeysAccepted?: boolean;
    /** The user has no write access to the WHO decision stage (E1095 on DEV, 10 Nov). */
    noWhoStageAccess?: boolean;
    /** These entity uids were deleted: DHIS2 never lets one be used again (E1114). */
    deletedUids?: string[];
    /** The create is refused as a whole with these error codes (the first is the one DHIS2 names in `message`). */
    refuseCreate?: { codes: string[] };
    /**
     * The server answers the first `times` posts (default 1) with a 500 or with no answer at all. `persisted` says
     * whether the write was stored first (the answer was lost) or not (it was refused after the insert failed).
     */
    ambiguousPost?: { mode: "http-500" | "lose-response"; persisted: boolean; times?: number };
    /** Makes a read fail with no response, for the searches this returns true for. */
    searchFails?: (params: Record<string, any>) => boolean;
    /**
     * DHIS2's attribute rule (409, DEV 10 Nov and 10 Dec): ouMode=ALL with no filter is refused. `roots` are the level-1
     * org units; DESCENDANTS of them is answered whole when `descendantsAllowed`, refused with the same 409 otherwise.
     */
    attributeRule?: { roots: string[]; descendantsAllowed: boolean };
};

const ATTRIBUTE_RULE = "At least 1 attributes should be mentioned in the search criteria.";

const keyOf = (entity: FakeEntity) =>
    entity.attributes.find(attribute => attribute.attribute === ids.keyAttribute)?.value;

/** Fails as DHIS2 does: the HTTP status and the report in the response, as axios reports a refused request. */
function httpError(status: number, data: object): Error {
    return Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } });
}

function importRefusal(errorCode: string, message: string, ...more: { errorCode: string; message: string }[]) {
    return httpError(409, {
        status: "ERROR",
        message: "Import failed",
        validationReport: { errorReports: [{ errorCode, message }, ...more] },
    });
}

/** What axios throws when the answer never arrives: an error without `response`. */
const lostResponse = () => Object.assign(new Error("timeout of 60000ms exceeded"), { code: "ECONNABORTED" });

/**
 * The tracker API as DEV answered it for the submissions program: search by org unit and key filter, a unique key, a
 * 403 for an org unit outside the user's scope, events added to an existing enrolment, pages of `pageSize`.
 */
export function fakeProgram(initial: GlassDataSubmission[], options: FakeOptions = {}) {
    const copy = <T>(value: T) => JSON.parse(JSON.stringify(value)) as T;
    // DHIS2's own clock for createdAt and updatedAt: no zone, one second apart. Migrated events share one time.
    let clock = Date.parse("2026-12-01T10:00:00.000Z");
    const serverNow = () => new Date((clock += 1000)).toISOString().replace(/Z$/, "");
    const MIGRATED_AT = "2026-11-01T00:00:00.000";
    const stamp = (event: any, at: string, by: string) => ({
        ...event,
        deleted: false,
        createdAt: at,
        updatedAt: at,
        updatedBy: { username: by },
    });
    const entities: FakeEntity[] = initial.map(item => {
        const entity = copy(toTrackedEntity(item) as unknown as FakeEntity);
        entity.enrollments.forEach(
            enrollment => (enrollment.events = enrollment.events.map(event => stamp(event, MIGRATED_AT, "migration")))
        );
        return entity;
    });
    let otherTabDone = false;
    const requests = { searches: [] as Record<string, any>[], posts: [] as { params: any; request: any }[] };

    const respond = <T>(compute: () => T) =>
        CancelableResponse.build<T>({
            response: () =>
                new Promise((resolve, reject) =>
                    setTimeout(() => {
                        try {
                            resolve({ status: 200, headers: {}, data: compute() });
                        } catch (error) {
                            reject(error);
                        }
                    }, 5)
                ),
        });

    const search = (params: Record<string, any>) => {
        requests.searches.push(params);
        if (options.searchFails?.(params)) throw lostResponse();
        if (
            params.ouMode === "SELECTED" &&
            options.searchableOrgUnits &&
            !options.searchableOrgUnits.includes(params.orgUnit)
        )
            throw httpError(403, { message: "Organisation unit is not part of the search scope" });

        const rule = options.attributeRule;
        if (rule && !params.filter && params.ouMode === "ALL") throw httpError(409, { message: ATTRIBUTE_RULE });
        if (rule && params.ouMode === "DESCENDANTS") {
            if (params.orgUnit !== rule.roots.join(";"))
                throw httpError(403, { message: "Organisation unit is not part of the search scope" });
            if (!rule.descendantsAllowed) throw httpError(409, { message: ATTRIBUTE_RULE });
        }

        let found = entities;
        if (params.ouMode === "SELECTED") found = found.filter(entity => entity.orgUnit === params.orgUnit);
        if (params.trackedEntity) found = found.filter(entity => entity.trackedEntity === params.trackedEntity);
        if (params.filter) {
            const [attribute, operator, ...rest] = String(params.filter).split(":");
            const wanted = rest.join(":");
            found = found.filter(entity => {
                const value = entity.attributes.find(item => item.attribute === attribute)?.value ?? "";
                return operator === "eq"
                    ? value === wanted
                    : operator === "sw"
                    ? value.startsWith(wanted)
                    : value.endsWith(wanted);
            });
        }
        const start = (params.page - 1) * params.pageSize;
        const page = copy(found.slice(start, start + params.pageSize));
        // Like DHIS2: deleted entities, enrolments and events come back only with includeDeleted, flagged `deleted`.
        return {
            instances: params.includeDeleted
                ? page
                : page
                      .filter(entity => !entity.deleted)
                      .map(entity => ({
                          ...entity,
                          enrollments: entity.enrollments
                              .filter(enrollment => !enrollment.deleted)
                              .map(enrollment => ({
                                  ...enrollment,
                                  events: enrollment.events.filter(event => !event.deleted),
                              })),
                      })),
        };
    };

    let ambiguousLeft = options.ambiguousPost?.times ?? 1;

    const store = (request: any) => {
        for (const entity of (request.trackedEntities ?? []) as FakeEntity[]) {
            const key = keyOf(entity);
            if (options.refuseCreate) {
                const [first = "E5000", ...rest] = options.refuseCreate.codes;
                throw importRefusal(
                    first,
                    `${first}: refused`,
                    ...rest.map(errorCode => ({ errorCode, message: `${errorCode}: refused` }))
                );
            }
            const refusals = [
                ...(options.deletedUids?.includes(entity.trackedEntity)
                    ? [{ errorCode: "E1114", message: `E1114: Tracked entity \`${entity.trackedEntity}\` was deleted` }]
                    : []),
                ...(entities.some(stored => stored.trackedEntity === entity.trackedEntity)
                    ? [
                          {
                              errorCode: "E1002",
                              message: `E1002: Tracked entity \`${entity.trackedEntity}\` already exists`,
                          },
                      ]
                    : []),
                ...(!options.duplicateKeysAccepted && entities.some(stored => keyOf(stored) === key)
                    ? [
                          {
                              errorCode: "E1064",
                              message: `E1064: Non-unique attribute value \`${key}\` for attribute \`${ids.keyAttribute}\``,
                          },
                      ]
                    : []),
            ];
            if (refusals[0]) throw importRefusal(refusals[0].errorCode, refusals[0].message, ...refusals.slice(1));
            entities.push(copy(entity));
        }
        for (const event of (request.events ?? []) as any[]) {
            if (isWhoStage(event.programStage) && options.noWhoStageAccess)
                throw importRefusal(
                    "E1095",
                    `E1095: User: \`user1\`, has no data write access to ProgramStage: \`${event.programStage}\`.`
                );
            const enrollment = entities
                .find(entity => entity.trackedEntity === event.trackedEntity)
                ?.enrollments.find(item => item.enrollment === event.enrollment);
            if (!enrollment) throw importRefusal("E1000", "enrolment not found");
            if (entities.some(entity => entity.enrollments.some(e => e.events.some(old => old.event === event.event))))
                throw importRefusal("E1030", `E1030: Event \`${event.event}\` already exists`);
            enrollment.events.push(stamp(copy(event), serverNow(), "user1"));
        }
    };

    const post = (params: any, request: any) => {
        requests.posts.push({ params: copy(params), request: copy(request) });
        if (options.createdByOtherTab && !otherTabDone) {
            otherTabDone = true;
            entities.push(copy(toTrackedEntity(options.createdByOtherTab) as unknown as FakeEntity));
        }
        const ambiguous = options.ambiguousPost && ambiguousLeft > 0 ? options.ambiguousPost : undefined;
        if (ambiguous) {
            ambiguousLeft -= 1;
            if (ambiguous.persisted) store(request);
            throw ambiguous.mode === "http-500"
                ? httpError(500, { status: "ERROR", message: "", validationReport: { errorReports: [] } })
                : lostResponse();
        }
        store(request);
        return { status: "OK" };
    };

    const api = {
        tracker: {
            trackedEntities: { get: (params: Record<string, any>) => respond(() => search(params)) },
            post: (params: any, request: any) => respond(() => post(params, request)),
        },
        models: {
            organisationUnits: {
                get: (params: Record<string, any>) =>
                    respond(() => {
                        requests.searches.push({ organisationUnits: params });
                        return { objects: (options.attributeRule?.roots ?? []).map(id => ({ id })) };
                    }),
            },
        },
    } as unknown as D2Api;

    const stored = (): GlassDataSubmission[] =>
        entities.map(entity => {
            const statusHistory = historyFromEvents(
                entity.enrollments[0]?.events ?? [],
                parseDataSubmissionKey(keyOf(entity) ?? "")?.module
            );
            return {
                id: entity.trackedEntity,
                ...(parseDataSubmissionKey(keyOf(entity) ?? "") as Pick<
                    GlassDataSubmission,
                    "module" | "orgUnit" | "period"
                >),
                status: _.last(statusHistory)?.to as GlassDataSubmission["status"],
                statusHistory,
            };
        });

    return {
        api,
        stored,
        requests,
        add: (entity: FakeEntity) => entities.push(entity),
        /** The tracker DELETE of one event: HTTP 200, the row stays with `deleted`; DHIS2 stamps updatedAt and updatedBy. */
        deleteEvent: (uid: string, by = "country_a") => {
            const event = entities
                .flatMap(entity => entity.enrollments.flatMap(item => item.events))
                .find(e => e.event === uid);
            if (!event) throw new Error(`no event ${uid}`);
            Object.assign(event, { deleted: true, updatedAt: serverNow(), updatedBy: { username: by } });
        },
        deleteEntity: (id: string) => {
            const entity = entities.find(item => item.trackedEntity === id);
            if (!entity) throw new Error(`no entity ${id}`);
            entity.deleted = true;
        },
        entity: (id: string) => entities.find(entity => entity.trackedEntity === id),
        writes: () => requests.posts.length,
    };
}
