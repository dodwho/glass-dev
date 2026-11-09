import { expect, test } from "@playwright/test";
import { attachFiles, deleteTestUploads, downloadTemplate, openUploadPage } from "./support/app";
import { getUploads, isTestUpload } from "./support/dhis2";
import { amcProductFile, amcSubstanceFile } from "./support/fixtures";
import { expectEmpty, importInBrowser, startFromEmpty, waitForCalculation } from "./support/flows";

// AMC takes one file per country and year. Once an upload exists the page hides "Add New Datasets", so the only way
// to a second file is a page opened before the first upload (another tab, or one left open): the app must refuse it.

const refusal = /Only one file can be uploaded per country and year for AMC/;
const testUploads = async () => (await getUploads("AMC")).filter(isTestUpload);

test.describe.serial("AMC: one file per country and year", () => {
    test("starts from an empty test country and year", async ({ page }, testInfo) => {
        await startFromEmpty(page, "AMC", testInfo);
    });

    test("a page opened before the first upload cannot add a second file", async ({ context, page }) => {
        const substanceType = "Substance Level Data";
        const productType = "Product Level Data";
        const substanceTemplate = await downloadTemplate(page, "AMC", substanceType);
        const productTemplate = await downloadTemplate(page, "AMC", productType);
        const substanceFile = await amcSubstanceFile(substanceTemplate);
        const productFile = await amcProductFile(productTemplate);

        // Two upload forms (one per file type) opened while the test country and year are still empty.
        const staleSubstance = await context.newPage();
        await openUploadPage(staleSubstance, "AMC", substanceType);
        const staleProduct = await context.newPage();
        await openUploadPage(staleProduct, "AMC", productType);

        // The first upload, in this page.
        await attachFiles(page, "AMC", { fileType: substanceType, secondary: substanceFile });
        expect(await importInBrowser(page), "blocking errors").toEqual([]);
        await waitForCalculation();
        expect(await testUploads()).toHaveLength(1);

        // The stale substance form (secondary file input) and the stale product form (primary file input).
        await staleSubstance.locator('input[type="file"]').nth(0).setInputFiles(substanceFile);
        await expect(staleSubstance.getByText(refusal).first()).toBeVisible();
        await staleProduct.locator('input[type="file"]').nth(0).setInputFiles(productFile);
        await expect(staleProduct.getByText(refusal).first()).toBeVisible();
        expect(await testUploads(), "uploads after the refused files").toHaveLength(1);
    });

    test("deletes the test upload and its calculated consumption", async ({ page }) => {
        await deleteTestUploads(page, "AMC");
        await expectEmpty("AMC");
    });
});
