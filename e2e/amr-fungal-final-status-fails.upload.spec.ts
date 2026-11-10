/* WP2-11: an import that has finished must never be marked failed. The server imports the file, then the save of the
   upload's final status VALIDATED fails (the probe drops it on the network) while the upload has already used all its
   attempts but one. It must not be marked as failed and must stay queued; the next run must find the import done,
   save the status, and leave the data exactly as written, once. */
import { expect, test } from "@playwright/test";
import { expectRecordsMatchFile } from "./support/accuracy";
import { attachFiles, deleteTestUploads } from "./support/app";
import { get, getUploads, isTestUpload } from "./support/dhis2";
import { risIndividualFungalFile } from "./support/fixtures";
import { expectEmpty, queueForServer, startFromEmpty } from "./support/flows";
import { getQueue, QueueItem, runServerCycle, setUploadsQueue } from "./support/servers";

const module = "AMR_FUNGAL";

test.describe.serial("AMR - Fungal: the final status cannot be saved after a finished import", () => {
    const file = risIndividualFungalFile(module, "RIS_final_status", 5100);
    let uploadId = "";
    let maxAttempts = 0;

    const testUpload = async () => {
        const upload = (await getUploads(module)).find(isTestUpload);
        if (!upload) throw new Error("The test upload is missing");
        return upload;
    };

    test("starts from an empty test country and year", async ({ page }, testInfo) => {
        await startFromEmpty(page, module, testInfo);
    });

    test("queues a file whose upload has used all its attempts but one", async ({ page }) => {
        await attachFiles(page, module, { primary: file });
        await queueForServer(page);
        const queue = await getQueue("async-uploads");
        expect(queue, "only the test upload is queued").toHaveLength(1);
        const queued = queue[0] as QueueItem;
        uploadId = queued.uploadId;

        const general = await get<{ maxAttemptsForAsyncUploads?: number }>("dataStore/glass/general");
        maxAttempts = general.maxAttemptsForAsyncUploads ?? 3;
        await setUploadsQueue([{ ...queued, attempts: maxAttempts - 1 }]);
    });

    // eslint-disable-next-line no-empty-pattern -- Playwright needs the destructuring pattern, and this test uses no fixture
    test("the import finishes, the final status is not saved: the upload is not marked failed", async ({}, testInfo) => {
        await runServerCycle("uploads", testInfo, {
            failFinalStatus: true,
            expectedExitCode: 1,
            expectQueueEmptied: false,
        });

        const queue = await getQueue("async-uploads");
        expect(
            queue.map(item => [item.uploadId, item.attempts]),
            "still queued, with its attempts used up"
        ).toEqual([[uploadId, maxAttempts]]);
        const upload = await testUpload();
        expect(upload.values.errorAsyncUploading, "marked as failed").not.toBe("true");
        expect(upload.values.status, "status was not saved").not.toBe("VALIDATED");
        await expectRecordsMatchFile(module, file);
    });

    // eslint-disable-next-line no-empty-pattern -- Playwright needs the destructuring pattern, and this test uses no fixture
    test("the next run finds the import done, saves the status and leaves the data once", async ({}, testInfo) => {
        await runServerCycle("uploads", testInfo);

        const upload = await testUpload();
        expect(upload.values.status).toBe("VALIDATED");
        expect(upload.values.errorAsyncUploading, "marked as failed").not.toBe("true");
        await expectRecordsMatchFile(module, file);
    });

    test("deletes the file on the async-deletions server and leaves no data", async ({ page }, testInfo) => {
        await deleteTestUploads(page, module);
        await runServerCycle("deletions", testInfo);
        await expectEmpty(module);
    });
});
