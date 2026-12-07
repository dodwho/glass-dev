import { vi } from "vitest";
import { Future, FutureData } from "../../../../entities/Future";
import { ImportSummary } from "../../../../entities/data-entry/ImportSummary";
import { deleteAmrPairSampleFirst, deletePrimaryAndSecondaryFiles } from "../deleteAmrPairSampleFirst";

// GLASS-170-SAMPLE-DELETE-PAIR-ORDER: the SAMPLE delete of an AMR pair checks before it deletes and may refuse. The RIS
// delete must not start before it has answered, and never if it refused.

const summary = (status: ImportSummary["status"]): ImportSummary => ({
    status,
    importCount: { imported: 0, updated: 0, ignored: 0, deleted: status === "ERROR" ? 0 : 5, total: 0 },
    nonBlockingErrors: [],
    blockingErrors: [],
});

/** A delete whose work happens when the Future runs (as a request does), recorded in `order`. */
function recorded(name: string, order: string[], result: () => ImportSummary | undefined | "fails") {
    return vi.fn(
        (): FutureData<ImportSummary | undefined> =>
            Future.fromComputation((resolve, reject) => {
                order.push(name);
                const outcome = result();
                if (outcome === "fails") reject(`${name} failed`);
                else resolve(outcome);
                return () => {};
            })
    );
}

const run = <T>(future: FutureData<T>) => future.toPromise();

describe("deleteAmrPairSampleFirst", () => {
    it("never starts the RIS delete when the SAMPLE delete refuses, and returns the refusal", async () => {
        const order: string[] = [];
        const refused = summary("ERROR");
        const deleteSample = recorded("SAMPLE", order, () => refused);
        const deleteRis = recorded("RIS", order, () => summary("SUCCESS"));

        const result = await run(deleteAmrPairSampleFirst(deleteSample, deleteRis));

        expect(deleteRis).not.toHaveBeenCalled();
        expect(order).toEqual(["SAMPLE"]);
        expect(result).toEqual({ deletePrimaryFileSummary: undefined, deleteSecondaryFileSummary: refused });
    });

    it("deletes the RIS values once, after the SAMPLE delete, when it succeeded", async () => {
        const order: string[] = [];
        const sample = summary("SUCCESS");
        const ris = summary("SUCCESS");
        const deleteSample = recorded("SAMPLE", order, () => sample);
        const deleteRis = recorded("RIS", order, () => ris);

        const result = await run(deleteAmrPairSampleFirst(deleteSample, deleteRis));

        expect(order).toEqual(["SAMPLE", "RIS"]);
        expect(deleteRis).toHaveBeenCalledTimes(1);
        expect(result).toEqual({ deletePrimaryFileSummary: ris, deleteSecondaryFileSummary: sample });
    });

    it("deletes the RIS values when there is no SAMPLE delete to run", async () => {
        const order: string[] = [];
        const ris = summary("SUCCESS");

        const result = await run(
            deleteAmrPairSampleFirst(
                () => Future.success(undefined),
                recorded("RIS", order, () => ris)
            )
        );

        expect(order).toEqual(["RIS"]);
        expect(result).toEqual({ deletePrimaryFileSummary: ris, deleteSecondaryFileSummary: undefined });
    });

    it("treats a SAMPLE delete that warns as done, and goes on to the RIS values", async () => {
        const order: string[] = [];
        const deleteRis = recorded("RIS", order, () => summary("SUCCESS"));

        await run(
            deleteAmrPairSampleFirst(
                recorded("SAMPLE", order, () => summary("WARNING")),
                deleteRis
            )
        );

        expect(order).toEqual(["SAMPLE", "RIS"]);
    });

    // Current behaviour, not a rollback: the SAMPLE values stay deleted, the caller sees the RIS error and keeps both
    // records. A retry finds the SAMPLE cells gone and goes on to the RIS values.
    it("returns both summaries when the RIS delete reports an ERROR after the SAMPLE values were deleted", async () => {
        const order: string[] = [];
        const sample = summary("SUCCESS");
        const risError = summary("ERROR");

        const result = await run(
            deleteAmrPairSampleFirst(
                recorded("SAMPLE", order, () => sample),
                recorded("RIS", order, () => risError)
            )
        );

        expect(order).toEqual(["SAMPLE", "RIS"]);
        expect(result).toEqual({ deletePrimaryFileSummary: risError, deleteSecondaryFileSummary: sample });
    });

    it("fails, without starting the RIS delete, when the SAMPLE delete itself fails", async () => {
        const order: string[] = [];
        const deleteRis = recorded("RIS", order, () => summary("SUCCESS"));

        await expect(
            run(
                deleteAmrPairSampleFirst(
                    recorded("SAMPLE", order, () => "fails"),
                    deleteRis
                )
            )
        ).rejects.toBe("SAMPLE failed");
        expect(deleteRis).not.toHaveBeenCalled();
    });

    it("does not build the RIS delete before the SAMPLE result is known", async () => {
        const deleteRis = vi.fn(() => Future.success<ImportSummary | undefined, string>(summary("SUCCESS")));

        deleteAmrPairSampleFirst(() => Future.success(summary("ERROR")), deleteRis);

        expect(deleteRis).not.toHaveBeenCalled();
    });
});

describe("deletePrimaryAndSecondaryFiles (the cron server's call)", () => {
    it("for an AMR pair, does not start the RIS delete when the SAMPLE delete refuses", async () => {
        const order: string[] = [];
        const deleteRis = recorded("RIS", order, () => summary("SUCCESS"));

        const result = await run(
            deletePrimaryAndSecondaryFiles(
                true,
                recorded("SAMPLE", order, () => summary("ERROR")),
                deleteRis
            )
        );

        expect(deleteRis).not.toHaveBeenCalled();
        expect(result.deleteSecondaryFileSummary?.status).toBe("ERROR");
        expect(result.deletePrimaryFileSummary).toBeUndefined();
    });

    it("for any other module, runs both deletes as before", async () => {
        const order: string[] = [];

        const result = await run(
            deletePrimaryAndSecondaryFiles(
                false,
                recorded("SECONDARY", order, () => summary("ERROR")),
                recorded("PRIMARY", order, () => summary("SUCCESS"))
            )
        );

        expect(order.sort()).toEqual(["PRIMARY", "SECONDARY"]);
        expect(result.deletePrimaryFileSummary?.status).toBe("SUCCESS");
        expect(result.deleteSecondaryFileSummary?.status).toBe("ERROR");
    });
});
