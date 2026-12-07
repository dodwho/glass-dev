import { describe, expect, it } from "vitest";
import { validStoredValues } from "../../../../domain/usecases/data-entry/amr/preflightSampleDelete";
import { DataValuesDefaultRepository } from "../DataValuesDefaultRepository";

// GLASS-170-SAMPLE-DELETE-PAIR-ORDER: what the SAMPLE delete's read (getStored) hands to the preflight for the answers
// DHIS2 might give. What DHIS2 really sends for a data set with no values is NOT RUN (no DHIS2 call is made): an answer
// with no dataValues list must keep refusing the delete until a read-only check shows it is a valid empty result.

function repositoryAnswering(answer: unknown) {
    const api = { dataValues: { getSet: () => ({ getData: async () => answer, cancel: () => {} }) } };
    return Object.assign(Object.create(DataValuesDefaultRepository.prototype), { api }) as DataValuesDefaultRepository;
}

const readStored = (answer: unknown) => repositoryAnswering(answer).getStored("ds", "ou", "2025").toPromise();

describe("DataValuesDefaultRepository.getStored, as the SAMPLE delete preflight reads it", () => {
    it("gives no list for an answer without dataValues ({}), which the preflight refuses", async () => {
        const stored = await readStored({});

        expect(stored).toBeUndefined();
        expect(validStoredValues(stored)).toBeUndefined();
    });

    it("gives an empty list for {dataValues: []}, which the preflight takes as a valid empty result", async () => {
        const stored = await readStored({ dataValues: [] });

        expect(stored).toEqual([]);
        expect(validStoredValues(stored)).toEqual([]);
    });
});
