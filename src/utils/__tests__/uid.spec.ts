import _ from "lodash";
import { getUid, isValidUid } from "../uid";

// Expected values come from an independent reference (Python hashlib, UTF-8 MD5, byte i -> alphabet[byte % size]).
const vectors: [string, string][] = [
    ["glass-data-submission|AMR|ou1|2024", "lrH0K0SJcEi"],
    ["glass-data-submission|AMC|ZzXx1234567|2025", "aLsaVGZKEqF"],
    ["", "eDqFta2eVej"],
    ["é|漢", "NsQSdCGJEii"],
];

const corpus = _.range(0, 20000).map(i => `glass-data-submission|AMR|ou${i % 197}|${2000 + (i % 40)}|${i}`);

describe("getUid", () => {
    it.each(vectors)("derives the pinned uid for %j", (seed, expected) => {
        expect(getUid(seed)).toBe(expected);
    });

    it("gives the same uid for the same seed, every time", () => {
        expect(corpus.slice(0, 500).map(getUid)).toEqual(corpus.slice(0, 500).map(getUid));
    });

    it("always gives a valid DHIS2 uid", () => {
        const invalid = corpus.filter(seed => !isValidUid(getUid(seed)));
        expect(invalid).toEqual([]);
    });

    it("gives a different uid to every seed in a 20,000 seed corpus", () => {
        expect(_.uniq(corpus.map(getUid))).toHaveLength(corpus.length);
    });

    it("uses the whole alphabet for the first character, so the hash is not cut to a double (2^53)", () => {
        // A 68-bit hash held in a JS Number has its low bits zeroed, which leaves only 13 of the 52 letters possible.
        const firstLetters = _.uniq(corpus.map(seed => getUid(seed)[0]));
        expect(firstLetters).toHaveLength(52);
    });

    it("uses every character of the alphabet in the other positions", () => {
        const lastChars = _.uniq(corpus.map(seed => getUid(seed)[10]));
        expect(lastChars).toHaveLength(62);
    });

    it("does not depend on locale, time or random numbers", () => {
        const realNow = Date.now;
        const realRandom = Math.random;
        const realLocale = String.prototype.localeCompare;
        try {
            Date.now = () => 0;
            Math.random = () => {
                throw new Error("getUid must not use Math.random");
            };
            String.prototype.localeCompare = () => {
                throw new Error("getUid must not use the locale");
            };
            const [seed, expected] = vectors[0] ?? ["", ""];
            expect(getUid(seed)).toBe(expected);
        } finally {
            Date.now = realNow;
            Math.random = realRandom;
            String.prototype.localeCompare = realLocale;
        }
    });
});
