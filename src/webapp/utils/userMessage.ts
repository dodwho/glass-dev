/**
 * What a user may be shown of an error. Plain sentences pass through (DHIS2 import-report messages, "DHIS2 could not
 * be reached", the app's own instructions). Text that only a developer can use does not: HTTP status text, JavaScript
 * error names and stack lines, web addresses, HTML, serialised objects. That text goes to the console instead.
 */
const INTERNAL_TEXT: RegExp[] = [
    /status code \d{3}/i,
    /\bHTTP\s*(error\s*)?\d{3}\b/i,
    /\b[45]\d{2}\s+(Bad Request|Unauthorized|Forbidden|Not Found|Conflict|Internal Server Error|Bad Gateway|Service Unavailable|Gateway Time-?out)\b/i,
    /Failed to fetch|NetworkError|Network request failed|Load failed/,
    /\b(Type|Reference|Syntax|Range|Eval|URI|Aggregate)Error\b/,
    /Cannot read propert|is not a function|is not defined|is not iterable|is not a constructor/,
    /^\s*at\s.+\S:\d+(:\d+)?\)?\s*$/m,
    /\.(ts|tsx|js|jsx|mjs):\d+/,
    /webpack|node_modules/,
    /https?:\/\/\S+/i,
    /<\s*(!doctype|html|body|head|pre)\b/i,
    /\[object \w+\]/,
];

/** An Error is read as its name and message; any other object cannot be turned into a sentence. */
function toText(error: unknown): string {
    if (typeof error === "string") return error;
    if (error instanceof Error) return `${error.name}: ${error.message}`;
    return "";
}

/** Text that parses as a JSON object or list is a serialised value; "[Row 3] bad value" is a message. */
function isSerialisedValue(text: string): boolean {
    if (!/^\s*[[{]/.test(text)) return false;
    try {
        JSON.parse(text);
        return true;
    } catch {
        return false;
    }
}

function isInternal(text: string): boolean {
    return INTERNAL_TEXT.some(pattern => pattern.test(text)) || isSerialisedValue(text);
}

/**
 * The part of an error a user may read, or undefined when it has none. A trailing "(raw text)" is cut off and the
 * sentence before it kept. Whatever is held back is written to the console, so the evidence is not lost.
 */
export function userSafeDetail(error: unknown): string | undefined {
    const text = toText(error).trim();
    const safe = safePart(text);
    if (safe !== text || !safe) console.error(`Error text not shown to the user: ${text || String(error)}`);
    return safe || undefined;
}

function safePart(text: string): string {
    if (!text || !isInternal(text)) return text;
    const withSuffix = /^([\s\S]*?)\s*\(([^()]*)\)$/.exec(text);
    return withSuffix && !isInternal(withSuffix[1] ?? "") ? safePart(withSuffix[1] ?? "") : "";
}

/** The sentence to show for an error, or the fallback when nothing of it is fit to show. */
export function toUserMessage(error: unknown, fallback: string): string {
    return userSafeDetail(error) ?? fallback;
}

/** "message: reason" when the error has a reason a user may read; just the message when it has not. */
export function withUserReason(message: string, error: unknown): string {
    const detail = userSafeDetail(error);
    return detail ? `${message}: ${detail}` : message;
}
