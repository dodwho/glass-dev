import { ConsistencyError } from "../../domain/entities/data-entry/ImportSummary";

/** Runs of 3+ digits (ids, dates, values) become "#", so a shared verdict file holds no data values. */
export const mask = (text: string) => text.replace(/\d{3,}/g, "#");

export type ErrorSummary = { error: string; count: number; lines?: number[] };

// With withLines (country issue lists) the text is kept whole and each error lists its file lines. The output then
// names the files' rows: it is for the country lists only, kept in GLASS-knowledge.
export const summarise = (errors: ConsistencyError[], withLines: boolean): ErrorSummary[] =>
    errors.map(e => ({
        error: withLines ? e.error : mask(e.error),
        count: e.lines?.length || e.count,
        ...(withLines ? { lines: e.lines } : {}),
    }));
