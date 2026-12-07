import _ from "lodash";
// @ts-ignore
import MD5 from "md5.js";

// DHIS2 UID :: /^[a-zA-Z][a-zA-Z0-9]{10}$/
const asciiLetters = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
const asciiNumbers = "0123456789";
const asciiLettersAndNumbers = asciiLetters + asciiNumbers;
const uidSize = 10;
const range = Array.from(new Array(uidSize).keys());
const uidStructure = [asciiLetters, ...range.map(() => asciiLettersAndNumbers)];

/**
 * Stable UID from a seed string, the same in the browser and on the servers: byte i of the MD5 digest of the UTF-8 seed
 * picks character i (first from the letters, the rest from letters and digits). Only bytes (0-255) are used, so no
 * number above 2^53 is ever built; the first 11 of the 16 digest bytes are kept. The result is never random, never reads
 * the clock or the locale, and changing it changes every UID derived from it: do not change it.
 */
export function getUid(seed: string): string {
    const md5hash: string = new MD5().update(seed).digest("hex");
    return uidStructure
        .map((chars, index) => chars[parseInt(md5hash.slice(index * 2, index * 2 + 2), 16) % chars.length])
        .join("");
}

function randomWithMax(max: number) {
    return Math.floor(Math.random() * max);
}

export function generateUid(): string {
    // First char should be a letter
    let randomChars = asciiLetters.charAt(randomWithMax(asciiLetters.length));

    for (let i = 1; i <= uidSize; i += 1) {
        randomChars += asciiLettersAndNumbers.charAt(randomWithMax(asciiLettersAndNumbers.length));
    }

    return randomChars;
}

const fullUidRegex = /^[a-zA-Z]{1}[a-zA-Z0-9]{10}$/;
const uidRegex = /[a-zA-Z]{1}[a-zA-Z0-9]{10}/g;

export function isValidUid(code: string | undefined | null): boolean {
    return !!code && fullUidRegex.test(code);
}

export function extractUids(code: string | undefined | null): string[] {
    const matches = code?.matchAll(uidRegex);
    return _.compact(Array.from(matches ?? []).map(([string]) => string));
}
