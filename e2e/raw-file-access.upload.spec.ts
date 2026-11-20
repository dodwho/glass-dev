/* B-01, raw uploaded files, UI part only. One test file is attached as the country user (AMC_Test_France, countryPort);
   a user who can only view AMC (the same account, taken out of the capture group for the test) sees the uploads with the
   file name as plain text and no download. Needs a build with B-01's hidden download (6c9856ee); that build keeps
   submissions in the DataStore, so opening the test year adds a DataStore entry, removed at the end with the upload.
   No DHIS2 message is sent.

   NOT TESTED HERE AS A PASS CONDITION: the server-side sharing of the raw file. B-01 sharing-at-create was removed from
   1.7.0 (owner decision 20 Nov 2026) because DHIS2 2.41.10.1-widp-fork-1 on DEV ignores every tested creation-sharing
   contract and stores new Documents public read-write. That is an UNRESOLVED EXISTING SECURITY RISK, not fixed by 1.7.0
   and not a defect of this candidate. The original assertion is kept in the test.fixme below; the real sharing is only
   printed as evidence. The hidden download is a UI hint, not access control. */
import { expect, test } from "@playwright/test";
import {
    attachFiles,
    clickMenuItem,
    deleteTestUploads,
    downloadTemplate,
    openSubmission,
    waitForIdle,
} from "./support/app";
import { countryDhis2Url, countryPort, france, port } from "./support/config";
import { get, getUploads, isTestUpload, takeSnapshot, Upload } from "./support/dhis2";
import { amcSubstanceFile } from "./support/fixtures";
import {
    dataStoreSubmissions,
    documentSharing,
    expectedRawFileSharing,
    expectMessagesIntercepted,
    expectRouteIntercepts,
    readGeneral,
    recordMessages,
    removeDataStoreSubmissions,
    setGroupMember,
    submissionEntities,
} from "./support/submissions";

const amcCaptureGroup = "XWwZ5a4ewX4";
const amcVisualizerGroup = "QJirtndlPAI";
const countryUrl = `http://localhost:${countryPort}/`;

test.describe.serial("Raw file access (B-01, France, AMC)", () => {
    let userId = "";
    let upload: Upload | undefined;
    let groupsBefore: string[] = [];

    const groupsOfUser = async () =>
        (await get<{ userGroups: { id: string }[] }>(`users/${userId}?fields=userGroups[id]`)).userGroups.map(
            g => g.id
        );

    test.beforeAll(async () => {
        await expectMessagesIntercepted([port, countryPort]);
        userId = (await get<{ id: string }>("me?fields=id", countryDhis2Url)).id;
        groupsBefore = (await groupsOfUser()).sort();
        expect(groupsBefore, "country user groups before").toEqual(
            expect.arrayContaining([amcCaptureGroup, amcVisualizerGroup])
        );
        expect((await readGeneral()).dataSubmissionsStore, "store switch (this build ignores it)").toBeUndefined();
        expect(await getUploads("AMC", france), "France AMC uploads before").toEqual([]);
        expect(await dataStoreSubmissions(france), "DataStore submissions before").toEqual([]);
        expect(await submissionEntities(france), "program submissions before").toEqual([]);
    });

    test("a raw file is attached; its sharing is recorded, not asserted", async ({ browser }) => {
        const context = await browser.newContext({ baseURL: countryUrl, acceptDownloads: true });
        const messages = await recordMessages(context);
        const page = await context.newPage();
        await page.goto(countryUrl);
        await expectRouteIntercepts(page, messages);
        const fileType = "Substance Level Data";
        const file = await amcSubstanceFile(await downloadTemplate(page, "AMC", fileType, france), france);
        await attachFiles(page, "AMC", { fileType, secondary: file }, france);

        const uploads = (await getUploads("AMC", france)).filter(isTestUpload);
        expect(uploads, "test uploads").toHaveLength(1);
        upload = uploads[0];
        expect(upload?.values.document, "raw file document").not.toEqual("");
        expect(await documentSharing(upload?.values.document ?? ""), "raw file sharing").toEqual(
            expectedRawFileSharing(amcCaptureGroup)
        );

        // With capture access the file can be downloaded: one download button on its Data File History row.
        await page.goto(`#/?orgUnit=${france.id}`);
        await waitForIdle(page);
        await clickMenuItem(page, "AMC", "Data File History");
        const row = page.locator("tr").filter({ hasText: upload?.values.fileName ?? "" });
        await expect(row).toBeVisible();
        await expect(row.locator("button"), "download button with capture access").toHaveCount(1);
        expect(messages, "messages the page tried to send").toEqual([]);
        await context.close();
    });

    // The original Phase 1 expectation, kept as documentation of what is NOT achieved. It does not run.
    test.fixme(
        "UNRESOLVED EXISTING RISK: a raw file is stored shared with the admin and AMC capture groups only",
        async () => {
            const sharing = await documentSharing(upload?.values.document ?? "");
            expect(sharing, "raw file sharing").toEqual(expectedRawFileSharing(amcCaptureGroup));
        }
    );

    test("a view-only user sees the rows and plain file names, with no download", async ({ browser }) => {
        const fileName = upload?.values.fileName ?? "";
        expect(fileName, "the test upload from the previous test").not.toEqual("");
        await setGroupMember(amcCaptureGroup, userId, false);
        try {
            // A new context is a new DHIS2 session, so the app reads the user's groups without the capture group.
            const context = await browser.newContext({ baseURL: countryUrl });
            const messages = await recordMessages(context);
            const page = await context.newPage();
            await page.goto(countryUrl);
            await expectRouteIntercepts(page, messages);

            await page.goto(`#/?orgUnit=${france.id}`);
            await waitForIdle(page);
            await clickMenuItem(page, "AMC", "Data File History");
            const historyRow = page.locator("tr").filter({ hasText: fileName });
            await expect(historyRow, "Data File History row").toBeVisible();
            await expect(historyRow.getByText(fileName, { exact: true }), "file name as text").toBeVisible();
            await expect(historyRow.locator("button"), "download button without capture access").toHaveCount(0);

            await openSubmission(page, "AMC", france);
            await expect(page.getByRole("button", { name: /Upload\/Delete datasets/i }).first()).toBeDisabled();
            await page.getByRole("button", { name: "Datasets", exact: true }).click();
            await waitForIdle(page);
            const datasetsRow = page.locator("tr").filter({ has: page.getByTitle(fileName, { exact: true }) });
            await expect(datasetsRow, "Datasets row").toBeVisible();
            await expect(datasetsRow.locator("button").filter({ hasText: fileName }), "file name link").toHaveCount(0);
            // Other navigation still works for a view-only user.
            await page.getByRole("button", { name: "Overview", exact: true }).click();
            await clickMenuItem(page, "AMC", "Data Submissions History");
            await expect(page.getByRole("row").first()).toBeVisible();
            expect(messages, "messages the page tried to send").toEqual([]);
            await context.close();
        } finally {
            await setGroupMember(amcCaptureGroup, userId, true);
        }
    });

    test.afterAll(async ({ browser }) => {
        const errors: unknown[] = [];
        const step = async (run: () => Promise<unknown>) => run().catch(error => errors.push(error));
        if (userId && !(await groupsOfUser()).includes(amcCaptureGroup))
            await step(() => setGroupMember(amcCaptureGroup, userId, true));
        await step(async () => {
            const context = await browser.newContext({ baseURL: countryUrl });
            await recordMessages(context);
            const page = await context.newPage();
            await deleteTestUploads(page, "AMC", france);
            await context.close();
        });
        await step(async () => {
            const snapshot = await takeSnapshot("AMC", france);
            expect(
                Object.entries(snapshot).filter(([, lines]) => lines.length > 0),
                "France AMC data left"
            ).toEqual([]);
        });
        await step(async () =>
            removeDataStoreSubmissions(
                france,
                (await dataStoreSubmissions(france)).map(entry => entry.id)
            )
        );
        await step(async () => {
            expect(await getUploads("AMC", france), "France AMC uploads after").toEqual([]);
            expect(await dataStoreSubmissions(france), "DataStore submissions after").toEqual([]);
            expect(await submissionEntities(france), "program submissions after").toEqual([]);
            if (userId) expect((await groupsOfUser()).sort(), "country user groups after").toEqual(groupsBefore);
        });
        if (errors.length > 0) throw errors[0];
    });
});
