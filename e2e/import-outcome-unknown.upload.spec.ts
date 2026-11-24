/* B-15 proof L1 (DEV only; run only under Daire's approval of 24 Nov 2026): an AMR - Individual import in the browser
   whose job-status checks are all lost after DHIS2 accepted the import. The page must report the outcome as unknown,
   keep the upload and its id list (Remove file is refused), and the id list must name every record DHIS2 stores,
   including any it writes after the page gave up. Cleanup: Delete in the list of uploads, only after DHIS2 reports
   the job completed. Read-back is counts, statuses and ids only. */
import fs from "fs";
import { expect, Page, test } from "@playwright/test";
import { attachFiles, continueButton, deleteTestUploads, waitForIdle } from "./support/app";
import { get, getDocument, getUploads, isTestUpload, recordIds } from "./support/dhis2";
import { risIndividualFungalFile } from "./support/fixtures";
import { expectEmpty, startFromEmpty } from "./support/flows";
import { runServerCycle } from "./support/servers";

const module = "AMR_INDIVIDUAL";
const maxRows = 150;
const jobWaitMs = 30 * 60_000;
const OUTCOME_UNKNOWN = "We could not confirm whether this import finished";
const REMOVE_REFUSED = "An import of this file was started, so the file cannot be removed here";

type Notification = { completed?: boolean; time?: string };

const log = (line: string) => console.log(`[L1] ${new Date().toISOString()} ${line}`);

/** Every DHIS2 answer with status 4xx/5xx seen by the page (a stop condition of the approved run). */
function watchHttpErrors(page: Page): string[] {
    const errors: string[] = [];
    page.on("response", response => {
        if (response.status() >= 400)
            errors.push(`${response.request().method()} ${new URL(response.url()).pathname} ${response.status()}`);
    });
    return errors;
}

async function theTestUpload() {
    const uploads = (await getUploads(module)).filter(isTestUpload);
    expect(uploads, "test uploads").toHaveLength(1);
    const [upload] = uploads;
    if (!upload) throw new Error("No test upload");
    return upload;
}

/** How many listed ids DHIS2 holds, and how many records it holds for the test country and year in all. */
async function countListed(listId: string) {
    const listed = JSON.parse((await getDocument(listId)).text) as string[];
    const stored = new Set(await recordIds(module));
    return { listed: listed.length, present: listed.filter(id => stored.has(id)).length, stored: stored.size };
}

const jobNotifications = (jobId: string) => get<Notification[]>(`system/tasks/TRACKER_IMPORT_JOB/${jobId}`);

let jobId: string | undefined;
let uploadId: string | undefined;

test.describe.serial("B-15 L1: AMR - Individual import whose status checks are lost (DEV)", () => {
    test("starts from an empty test country and year", async ({ page }, testInfo) => {
        await startFromEmpty(page, module, testInfo);
    });

    test("keeps the upload and its id list when the outcome is unknown, and the list covers DHIS2's late writes", async ({
        page,
    }) => {
        // Up to 10 min for the page to give up plus up to 30 min for the job: longer than the 30 min test default.
        test.setTimeout(45 * 60_000);
        const httpErrors = watchHttpErrors(page);
        let abortedChecks = 0;

        // The import's answer reaches the page only after its job id is recorded here, so no status check of that
        // job can slip through before the aborts apply. Every other request passes unchanged.
        await page.route(/\/api\/tracker(\?|$)/, async route => {
            const request = route.request();
            if (request.method() !== "POST" || jobId) return route.continue();
            const response = await route.fetch();
            const body = await response.text();
            const isRecordImport =
                /[?&]async=true/.test(request.url()) && /"trackedEntities"/.test(request.postData() ?? "");
            const id = isRecordImport ? (JSON.parse(body) as { response?: { id?: string } }).response?.id : undefined;
            if (id) {
                jobId = id;
                log(`import accepted by DHIS2: job ${id}`);
            }
            return route.fulfill({ response, body });
        });
        await page.route(/\/api\/system\/tasks\//, route => {
            if (jobId && route.request().url().includes(jobId)) {
                abortedChecks++;
                return route.abort("connectionreset");
            }
            return route.continue();
        });

        const file = risIndividualFungalFile(module, "RIS_outcome_unknown", 140);
        const dataRows = fs.readFileSync(file, "utf8").trim().split(/\r?\n/).length - 1;
        log(`fixture rows: ${dataRows}`);
        expect(dataRows, "fixture rows within the approved cap").toBeLessThanOrEqual(maxRows);

        await attachFiles(page, module, { primary: file, fileType: "RIS Individual" });
        await continueButton(page).click();
        await expect(page.getByText(OUTCOME_UNKNOWN).first()).toBeVisible({ timeout: 10 * 60_000 });
        const gaveUpAt = new Date().toISOString();
        await waitForIdle(page);
        expect(jobId, "job id of the import").toBeTruthy();
        if (!jobId) return;
        log(`page reported the outcome as unknown at ${gaveUpAt}; status checks aborted: ${abortedChecks}`);

        const upload = await theTestUpload();
        uploadId = upload.id;
        const listId = upload.values.eventList ?? "";
        log(`upload ${upload.id}: status ${upload.values.status}, id list ${listId || "MISSING"}`);
        expect(upload.values.status, "status after an unknown outcome").toEqual("UPLOADED");
        expect(listId, "id list saved before the post").not.toEqual("");

        const atGiveUp = await countListed(listId);
        const completedAtGiveUp = (await jobNotifications(jobId)).some(n => n.completed);
        log(
            `at give-up: listed ${atGiveUp.listed}, present ${atGiveUp.present}, stored ${atGiveUp.stored}; job completed by then: ${completedAtGiveUp}`
        );

        // Cancel upload returns to the files; Remove file (X) must refuse and keep the upload and its list.
        await page.getByRole("button", { name: "Cancel upload" }).click();
        await page.getByRole("button", { name: "Remove file" }).first().click();
        await page.getByRole("dialog").getByRole("button", { name: "Remove" }).click();
        await expect(page.getByText(REMOVE_REFUSED).first()).toBeVisible({ timeout: 120_000 });
        await waitForIdle(page);
        const afterX = await theTestUpload();
        log(
            `after Remove file: upload ${afterX.id} status ${afterX.values.status}, id list ${afterX.values.eventList}`
        );
        expect(afterX.id, "upload kept").toEqual(upload.id);
        expect(afterX.values.eventList, "id list kept").toEqual(listId);

        // Only a completed notification for this job ends the wait; an empty read or elapsed time proves nothing.
        await expect
            .poll(async () => (await jobNotifications(jobId ?? "")).some(n => n.completed), {
                message: `completed notification for job ${jobId} within 30 min`,
                timeout: jobWaitMs,
                intervals: [5_000],
            })
            .toBe(true);
        const completedNote = (await jobNotifications(jobId)).find(n => n.completed);
        const after = await countListed(listId);
        log(
            `job ${jobId} completed (notification time ${completedNote?.time ?? "?"}); listed ${
                after.listed
            }, present ${after.present}, stored ${after.stored}`
        );
        log(
            completedAtGiveUp
                ? "late write NOT OBSERVED: the job had completed before the page gave up"
                : after.present > atGiveUp.present
                ? `late write OBSERVED: ${
                      after.present - atGiveUp.present
                  } listed records stored after the page gave up`
                : "late write NOT OBSERVED: no listed record arrived after the page gave up"
        );

        // A delete finds what the list names: every stored record must be on the list.
        expect(after.present, "stored records named by the id list").toEqual(after.stored);
        log(`HTTP 4xx/5xx seen by the page: ${httpErrors.length ? httpErrors.join("; ") : "none"}`);
        expect(httpErrors, "DHIS2 errors other than the injected aborts").toEqual([]);
    });

    test("Delete in the list of uploads removes the upload and every record", async ({ page }, testInfo) => {
        const httpErrors = watchHttpErrors(page);
        await deleteTestUploads(page, module);
        const queued = await get<{ uploadId: string }[]>("dataStore/glass/async-deletions");
        const wasQueued = queued.some(item => item.uploadId === uploadId);
        log(
            `delete of upload ${uploadId}: ${
                wasQueued ? "queued, running one deletions server cycle" : "done in the browser"
            }`
        );
        if (wasQueued) await runServerCycle("deletions", testInfo);
        await expectEmpty(module);
        log(
            `after delete: test country and year empty; HTTP 4xx/5xx: ${
                httpErrors.length ? httpErrors.join("; ") : "none"
            }`
        );
        expect(httpErrors, "DHIS2 errors during the delete").toEqual([]);
    });
});
