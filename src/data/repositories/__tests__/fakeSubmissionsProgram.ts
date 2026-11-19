import _ from "lodash";
import { CancelableResponse } from "@eyeseetea/d2-api/repositories/CancelableResponse";
import { GlassDataSubmission } from "../../../domain/entities/GlassDataSubmission";
import { D2Api } from "../../../types/d2-api";
import {
    dataSubmissionsProgramIds as ids,
    historyFromEvents,
    parseDataSubmissionKey,
    toTrackedEntity,
} from "../utils/dataSubmissionsProgram";

export type FakeEntity = {
    trackedEntity: string;
    orgUnit: string;
    attributes: { attribute: string; value: string }[];
    enrollments: { enrollment: string; program: string; events: any[] }[];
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
};

const keyOf = (entity: FakeEntity) =>
    entity.attributes.find(attribute => attribute.attribute === ids.keyAttribute)?.value;

/** Fails as DHIS2 does: the HTTP status and the report in the response, as axios reports a refused request. */
function httpError(status: number, data: object): Error {
    return Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } });
}

function importRefusal(errorCode: string, message: string) {
    return httpError(409, {
        status: "ERROR",
        message: "Import failed",
        validationReport: { errorReports: [{ errorCode, message }] },
    });
}

/**
 * The tracker API as DEV answered it for the submissions program: search by org unit and key filter, a unique key, a
 * 403 for an org unit outside the user's scope, events added to an existing enrolment, pages of `pageSize`.
 */
export function fakeProgram(initial: GlassDataSubmission[], options: FakeOptions = {}) {
    const copy = <T>(value: T) => JSON.parse(JSON.stringify(value)) as T;
    const entities: FakeEntity[] = initial.map(item => copy(toTrackedEntity(item) as unknown as FakeEntity));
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
        if (
            params.ouMode === "SELECTED" &&
            options.searchableOrgUnits &&
            !options.searchableOrgUnits.includes(params.orgUnit)
        )
            throw httpError(403, { message: "Organisation unit is not part of the search scope" });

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
        return { instances: copy(found.slice(start, start + params.pageSize)) };
    };

    const post = (params: any, request: any) => {
        requests.posts.push({ params: copy(params), request: copy(request) });
        if (options.createdByOtherTab && !otherTabDone) {
            otherTabDone = true;
            entities.push(copy(toTrackedEntity(options.createdByOtherTab) as unknown as FakeEntity));
        }
        for (const entity of (request.trackedEntities ?? []) as FakeEntity[]) {
            const key = keyOf(entity);
            if (!options.duplicateKeysAccepted && entities.some(stored => keyOf(stored) === key))
                throw importRefusal(
                    "E1064",
                    `E1064: Non-unique attribute value \`${key}\` for attribute \`${ids.keyAttribute}\``
                );
            entities.push(copy(entity));
        }
        for (const event of (request.events ?? []) as any[]) {
            if (event.programStage === ids.whoStage && options.noWhoStageAccess)
                throw importRefusal(
                    "E1095",
                    `E1095: User: \`user1\`, has no data write access to ProgramStage: \`${ids.whoStage}\`.`
                );
            const enrollment = entities
                .find(entity => entity.trackedEntity === event.trackedEntity)
                ?.enrollments.find(item => item.enrollment === event.enrollment);
            if (!enrollment) throw importRefusal("E1000", "enrolment not found");
            enrollment.events.push(copy(event));
        }
        return { status: "OK" };
    };

    const api = {
        tracker: {
            trackedEntities: { get: (params: Record<string, any>) => respond(() => search(params)) },
            post: (params: any, request: any) => respond(() => post(params, request)),
        },
    } as unknown as D2Api;

    const stored = (): GlassDataSubmission[] =>
        entities.map(entity => {
            const statusHistory = historyFromEvents(entity.enrollments[0]?.events ?? []);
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
        entity: (id: string) => entities.find(entity => entity.trackedEntity === id),
        writes: () => requests.posts.length,
    };
}
