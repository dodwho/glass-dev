import { Future, FutureData } from "../../../domain/entities/Future";
import { D2Api } from "../../../types/d2-api";
import { apiToFuture } from "../../../utils/futures";

/** Where a read of every tracked entity of a program asks: everywhere, or below the given root org units. */
export type WholeProgramScope = { ouMode: "ALL" } | { ouMode: "DESCENDANTS"; orgUnit: string };

/**
 * DHIS2's refusal of a tracked-entity search with no attribute outside the account's capture org units (HTTP 409 "At
 * least 1 attributes should be mentioned in the search criteria."; DEV, country accounts, 10 Nov and 10 Dec 2026).
 * Matched on the message: the repository's reads reject with the message text only (`apiToFuture`).
 */
export function isAttributeSearchRefusal(error: unknown): boolean {
    const message =
        typeof error === "string"
            ? error
            : (error as { response?: { data?: { message?: unknown } }; message?: unknown })?.response?.data?.message ??
              (error as { message?: unknown })?.message;
    return typeof message === "string" && /attributes should be mentioned in the search criteria/i.test(message);
}

/** Every page of a paged read, `pageSize` rows each, until a short page. A page that fails fails the whole read. */
export function readAllPages<T>(
    readPage: (page: number) => FutureData<T[]>,
    pageSize: number,
    page = 1,
    read: T[] = []
): FutureData<T[]> {
    return readPage(page).flatMap(rows => {
        const all = [...read, ...rows];
        return rows.length < pageSize ? Future.success(all) : readAllPages(readPage, pageSize, page + 1, all);
    });
}

function readRootOrgUnits(api: D2Api): FutureData<string[]> {
    return apiToFuture(
        api.models.organisationUnits.get({ fields: { id: true }, filter: { level: { eq: "1" } }, paging: false })
    ).map(response => response.objects.map(orgUnit => orgUnit.id));
}

/**
 * Every tracked entity of a program, for the operator commands that must see the whole program (the migration, the
 * readiness reader). Asks with ouMode=ALL first, the form that answered on PREPROD (8 Dec 2026). If DHIS2 refuses it
 * with its attribute rule, asks once more for the descendants of every root org unit: the same entities, and a search
 * inside the capture scope for an account whose capture org unit is the root. That form is refused (403 outside the
 * search scope, the same 409 outside the capture scope), never answered with a part. A second refusal fails the read and
 * says what to do; this read never writes.
 */
export function readWholeProgram<T>(
    api: D2Api,
    readScope: (scope: WholeProgramScope) => FutureData<T[]>,
    note: (line: string) => void = console.warn
): FutureData<T[]> {
    return readScope({ ouMode: "ALL" }).flatMapError(first => {
        if (!isAttributeSearchRefusal(first)) return Future.error<string, T[]>(first);
        note("DHIS2 refused ouMode=ALL with no attribute (409): reading the descendants of the root org units instead");
        return readRootOrgUnits(api)
            .flatMap(roots =>
                roots.length === 0
                    ? Future.error<string, T[]>("no organisation unit of level 1 is visible to this account")
                    : readScope({ ouMode: "DESCENDANTS", orgUnit: roots.join(";") })
            )
            .flatMapError(second =>
                Future.error<string, T[]>(
                    `DHIS2 would not list the whole program for this account. ouMode=ALL: "${first}". Descendants of the root org units: "${second}". Nothing was written. Run it with an account whose data capture org unit is the root, or with a superuser.`
                )
            );
    });
}
