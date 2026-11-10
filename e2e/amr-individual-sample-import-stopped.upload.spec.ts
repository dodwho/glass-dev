import { expect, test } from "@playwright/test";
import { continueButton, deleteTestUploads, openUploadPage, waitForIdle } from "./support/app";
import { modules } from "./support/config";
import { dataValues, getUploads, isTestUpload } from "./support/dhis2";
import { amrAggregateFiles } from "./support/fixtures";
import { expectEmpty, startFromEmpty } from "./support/flows";

/* An AMR - Individual "SAMPLE File" on its own, whose real import stops part-way (WP2-03, the 3A-04 finding): the
   values are stored in the AMR aggregate SAMPLE data set, and the upload must say IMPORTED, so that the app's delete
   removes them. The app is cut off by failing its checks on the import job's progress (`system/tasks`) only after
   the dry run, and its own clean-up is cut off too, so the stored values are left for the delete to remove. */

const batch = { label: "Dataset 1", id: "DS1" };
const sampleDataSet = "OcAB7oaC072";
const tenMinutes = { timeout: 10 * 60_000 };
const stoppedMessage = /The import stopped and some data may have been saved/;

const sampleValues = () => dataValues(sampleDataSet, modules.AMR_INDIVIDUAL.country.id);

const testUploads = async () =>
    (await getUploads("AMR_INDIVIDUAL"))
        .filter(isTestUpload)
        .map(upload => `${upload.values.fileType} ${upload.values.status}`);

test.describe.serial("AMR - Individual: a SAMPLE File import that stops part-way", () => {
    test.beforeEach(({ page }) => {
        page.on("console", message => {
            if (message.type() === "error") console.warn(`[browser] ${message.text()}`);
        });
    });

    test("starts from an empty test country and year", async ({ page }, testInfo) => {
        await startFromEmpty(page, "AMR_INDIVIDUAL", testInfo);
        // The Individual snapshot has no SAMPLE values: the shared SAMPLE data set is checked here
        expect(await sampleValues(), "SAMPLE values already stored for the test country and year").toEqual([]);
    });

    test("marks the upload IMPORTED, and its delete removes the values left behind", async ({ page }, testInfo) => {
        const { sample } = amrAggregateFiles(batch.id);
        await openUploadPage(page, "AMR_INDIVIDUAL", "SAMPLE File");
        // The file type drop-down is the first one on the page, the dataset (batch) drop-down the second
        await page.locator('[aria-haspopup="listbox"]:not(header [aria-haspopup="listbox"])').nth(1).click();
        await page.getByRole("option", { name: batch.label, exact: true }).click();
        await page.locator('input[type="file"]').first().setInputFiles(sample);
        await waitForIdle(page, tenMinutes.timeout);

        // The dry run: passes and stops on the consistency checks with Continue enabled
        await continueButton(page).click();
        await expect(
            page.getByText("These Consistency Checks ensure that incorrect data is not imported.")
        ).toBeVisible(tenMinutes);
        await waitForIdle(page, tenMinutes.timeout);
        await expect(continueButton(page)).toBeEnabled();
        expect(await testUploads(), "after the dry run").toEqual(["SAMPLE File VALIDATED"]);

        // The real import reaches DHIS2, but the app hears nothing more of it and cannot clean up
        await page.route("**/system/tasks/**", route => route.abort());
        await page.route(/dataValueSets.*importStrategy=DELETE/, route => route.abort());
        await continueButton(page).click();

        await expect(page.getByText(stoppedMessage)).toBeVisible(tenMinutes);
        await expect.poll(testUploads, tenMinutes).toEqual(["SAMPLE File IMPORTED"]);
        // DHIS2 goes on with the job after the app stops waiting: wait until some values are stored
        await expect.poll(async () => (await sampleValues()).length, tenMinutes).toBeGreaterThan(0);
        testInfo.annotations.push({
            type: "left behind",
            description: `${(await sampleValues()).length} SAMPLE values stored before the delete`,
        });

        await page.unroute("**/system/tasks/**");
        await page.unroute(/dataValueSets.*importStrategy=DELETE/);
        await deleteTestUploads(page, "AMR_INDIVIDUAL");
        await expectEmpty("AMR_INDIVIDUAL");
        expect(await sampleValues(), "SAMPLE values left after the upload was deleted").toEqual([]);
    });
});
