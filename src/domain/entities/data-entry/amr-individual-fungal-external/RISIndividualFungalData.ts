export interface CustomDataElementString {
    key: string;
    type: "string";
    value?: string;
}
export interface CustomDataElementNumber {
    key: string;
    type: "number";
    value?: number;
}

export type CustomDataColumns = (CustomDataElementString | CustomDataElementNumber)[];

/**
 * Rows of a file with the file line each one was read from (line 1 is the header): lines[i] belongs to rows[i].
 * `malformedLines` (CSV only) are the lines among them with more or fewer values than the header row.
 */
export type FileRows = { rows: CustomDataColumns[]; lines: number[]; malformedLines?: number[] };

/**
 * Pairs each item with its file line. A missing line becomes 0 instead of throwing: callers run inside Future
 * chains, where a throw ends the whole server process. Rows and lines always come from one array, so a mismatch is a bug.
 */
export function withLines<T>(items: T[], lines: number[]): { item: T; line: number }[] {
    return items.map((item, index) => ({ item, line: lines[index] ?? 0 }));
}
