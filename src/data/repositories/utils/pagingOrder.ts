import { TrackedOrderBase } from "@eyeseetea/d2-api/api/trackerTrackedEntities";

/**
 * Order for every tracker read that is paged with `page` + `pageSize` (WP2-13). DHIS2 pages with LIMIT/OFFSET, so
 * without a total order a row written while the pages are being read can make another row appear twice or never.
 * Creation time first puts rows created meanwhile after the pages already read; the uid breaks ties.
 *
 * Measured on PREPROD (10 Nov 2026, 2 runs each, 0 duplicates with or without it): the same time per page for AMC
 * products and substances, and 2.8x faster for EGASP events (1.5 s against 4.1 s per page of 250). Do NOT order by the
 * uid alone: `order=event:asc` made AMC product pages 10x slower (see AmcExportDefaultRepository).
 */
export const EVENTS_PAGING_ORDER = "createdAt:asc,event:asc";

export const TRACKED_ENTITIES_PAGING_ORDER: TrackedOrderBase[] = [
    { type: "field", field: "createdAt", direction: "asc" },
    { type: "field", field: "trackedEntity", direction: "asc" },
];
