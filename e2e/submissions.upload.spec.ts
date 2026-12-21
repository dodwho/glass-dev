/* The data submission flow with the submissions store switch on "program", through the real screens, as a country
   user (AMC_Test_France, served on countryPort) and the WHO admin in the Submission report (reportsPort): submit,
   reject, resubmit, approve, request an update, accept it. Checks what only a real DHIS2 shows: the tracked entity
   and its two stages, the stored status values against their option sets, the stage each user may write, reload,
   and that the country user cannot reach another country's submission. No DHIS2 message is sent: the servers and
   the browser contexts answer message writes themselves, and the spec checks both before its first write.
   Clean-up runs whatever happens: uploads, approved copies, the tracked entity, and glass/general as it was. */
import { Browser, BrowserContext, expect, Page, test } from "@playwright/test";
import {
    attachFiles,
    continueButton,
    deleteTestUploads,
    downloadTemplate,
    openSubmission,
    waitForIdle,
} from "./support/app";
import {
    countryDhis2Url,
    countryPort,
    france,
    modules,
    otherCountry,
    port,
    reportsPort,
    submissionsProgram,
    testYear,
} from "./support/config";
import { get, getUploads, isTestUpload, takeSnapshot } from "./support/dhis2";
import { amcSubstanceFile } from "./support/fixtures";
import { importInBrowser, waitForCalculation } from "./support/flows";
import {
    approvedCopies,
    dataStoreSubmissions,
    deleteApprovedCopies,
    deleteEntities,
    documentSharing,
    expectMessagesIntercepted,
    expectOneMessageSent,
    expectRouteIntercepts,
    history,
    openReportRow,
    readGeneral,
    RecordedMessage,
    recordMessages,
    removeDataStoreSubmissions,
    reportAction,
    restoreGeneral,
    send,
    statusOptionCodes,
    submissionEntities,
    submissionKey,
    switchToProgram,
} from "./support/submissions";

const fileType = "Substance Level Data";
const editStatuses = ["NOT_COMPLETED", "COMPLETE", "REJECTED", "UPDATE_REQUEST_ACCEPTED"];

/* The stored history, change by change. The app creates the entity with NOT_COMPLETED, and deleting the last
   completed upload of a rejected submission sets it back to NOT_COMPLETED (DeleteDocumentInfoByUploadIdUseCase). */
const C = (status: string) => ({ stage: "COUNTRY", status });
const W = (status: string) => ({ stage: "WHO", status });
const firstSubmission = [C("NOT_COMPLETED"), C("COMPLETE"), C("PENDING_APPROVAL")];
const fullHistory = [
    ...firstSubmission,
    W("REJECTED"),
    C("NOT_COMPLETED"),
    C("COMPLETE"),
    C("PENDING_APPROVAL"),
    W("APPROVED"),
    C("PENDING_UPDATE_APPROVAL"),
    W("UPDATE_REQUEST_ACCEPTED"),
];

type User = { context: BrowserContext; page: Page; messages: RecordedMessage[] };

async function openUser(browser: Browser, baseURL: string): Promise<User> {
    const context = await browser.newContext({ baseURL, acceptDownloads: true });
    const messages = await recordMessages(context);
    const page = await context.newPage();
    await page.goto(baseURL);
    await expectRouteIntercepts(page, messages);
    return { context, page, messages };
}

/** The one submission entity of the test, with the history as stored. */
async function theSubmission() {
    const entities = await submissionEntities(france);
    expect(entities, `submission entities for ${submissionKey(france)}`).toHaveLength(1);
    const [entity] = entities;
    if (!entity) throw new Error("no submission entity");
    return { entity, history: history(entity) };
}

async function expectGlassStatus(page: Page, title: string) {
    await openSubmission(page, "AMC", france);
    await expect(page.getByText(title, { exact: true }).first(), `GLASS shows ${title}`).toBeVisible();
}

/** Imports the substance file as the country user and clicks the summary's final Continue (sets COMPLETE). */
async function uploadAndComplete(user: User, file: string) {
    await attachFiles(user.page, "AMC", { fileType, secondary: file }, france);
    expect(await importInBrowser(user.page), "blocking errors").toEqual([]);
    await waitForCalculation(france);
    const since = user.messages.length;
    await continueButton(user.page).click();
    await waitForIdle(user.page);
    await expect.poll(async () => (await theSubmission()).history.at(-1)?.status).toBe("COMPLETE");
    expectOneMessageSent(user.messages, since, "dataset completed");
}

async function sendSubmission(user: User) {
    await expectGlassStatus(user.page, "DATA TO BE APPROVED BY COUNTRY");
    await user.page.getByRole("button", { name: /Go to submission/i }).click();
    const since = user.messages.length;
    await user.page.getByRole("button", { name: "Send Submission" }).click();
    await user.page.getByRole("dialog").getByRole("button", { name: "Ok" }).click();
    await expect.poll(async () => (await theSubmission()).history.at(-1)?.status).toBe("PENDING_APPROVAL");
    expectOneMessageSent(user.messages, since, "submission sent");
    await expectGlassStatus(user.page, "WAITING WHO APPROVAL");
}

test.describe.serial("Data submissions in the program (France, AMC)", () => {
    const startedAt = new Date().toISOString();
    let general: Awaited<ReturnType<typeof readGeneral>> | undefined;
    let country: User;
    let admin: User;
    let substanceFile = "";

    test.beforeAll(async ({ browser }) => {
        await expectMessagesIntercepted([port, reportsPort, countryPort]);
        // Only this spec's own data may exist for France, AMC, the test year: otherwise stop before any write.
        expect(await submissionEntities(france), "program submissions before").toEqual([]);
        expect(await dataStoreSubmissions(france), "DataStore submissions before").toEqual([]);
        expect(await getUploads("AMC", france), "France AMC uploads before").toEqual([]);
        const copies = await approvedCopies(france);
        expect(copies.events.length + copies.entities.length, "approved copies before").toBe(0);
        general = await switchToProgram();
        country = await openUser(browser, `http://localhost:${countryPort}/`);
        admin = await openUser(browser, `http://localhost:${reportsPort}/`);
    });

    test("country completes and sends a submission, stored in the program only", async () => {
        substanceFile = await amcSubstanceFile(await downloadTemplate(country.page, "AMC", fileType, france), france);
        await uploadAndComplete(country, substanceFile);
        await sendSubmission(country);

        const { entity, history: stored } = await theSubmission();
        expect(stored, "status history").toEqual(firstSubmission);
        expect(await dataStoreSubmissions(france), "nothing written to the DataStore list").toEqual([]);
        const [upload] = (await getUploads("AMC", france)).filter(isTestUpload);
        expect(upload?.values.dataSubmission, "upload linked to the submission entity").toBe(entity.trackedEntity);
        // B-01 sharing-at-create is not in 1.7.0: DEV stores new raw files public read-write. Printed as evidence of an
        // UNRESOLVED EXISTING RISK, never asserted here (the original assertion is the test.fixme in raw-file-access).
        console.warn(
            `[B-01] UNRESOLVED EXISTING RISK, not asserted: document ${
                upload?.values.document
            } sharing ${JSON.stringify(await documentSharing(upload?.values.document ?? ""))}`
        );
        // Reload: a new page load reads the status back from the program.
        await country.page.reload();
        await expectGlassStatus(country.page, "WAITING WHO APPROVAL");
    });

    test("the country may write the country stage, never the WHO stage (validation only)", async () => {
        const { entity } = await theSubmission();
        const enrollment = entity.enrollments[0]?.enrollment ?? "";
        const event = (programStage: string, dataElement: string, value: string) => ({
            events: [
                {
                    program: "tYrldPT7GdM",
                    programStage,
                    enrollment,
                    trackedEntity: entity.trackedEntity,
                    orgUnit: france.id,
                    occurredAt: new Date().toISOString().replace(/Z$/, ""),
                    status: "COMPLETED",
                    dataValues: [{ dataElement, value }],
                },
            ],
        });
        const validate = async (body: unknown) => {
            const response = await fetch(`${countryDhis2Url}/api/tracker?async=false&importMode=VALIDATE`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body),
            });
            return { http: response.status, report: (await response.json()) as { status?: string } };
        };
        const countryStage = await validate(event("cwfWfm0n6I3", "VBr63uPhVGs", "COMPLETE"));
        expect(countryStage.report.status, "country stage, as the country").toBe("OK");
        for (const [moduleName, stage] of Object.entries({
            LEGACY: submissionsProgram.legacyWhoStage,
            ...submissionsProgram.whoStages,
        })) {
            // A stage that does not exist is refused too, which would pass this test for the wrong reason: it must be there.
            const stageRead = await get<{ id: string }>(`programStages/${stage}?fields=id`);
            expect(stageRead.id, `WHO stage ${moduleName} exists on this instance`).toBe(stage);
            const whoStage = await validate(event(stage, "YFEuB08kqGD", "APPROVED"));
            expect(whoStage.report.status, `WHO stage ${moduleName}, as the country`).toBe("ERROR");
        }
        expect((await theSubmission()).history, "validation stored nothing").toEqual(firstSubmission);
    });

    test("WHO rejects in the report; GLASS and the WHO stage show it", async () => {
        const row = await openReportRow(admin.page, "France", "Waiting WHO Approval");
        const since = admin.messages.length;
        await reportAction(admin.page, row, "Reject", "Automated browser test: rejected on purpose");
        expectOneMessageSent(admin.messages, since, "rejection");
        await openReportRow(admin.page, "France", "Rejected By WHO");
        expect((await theSubmission()).history.at(-1), "last change").toEqual({ stage: "WHO", status: "REJECTED" });
        await expectGlassStatus(country.page, "REJECTED BY WHO");
    });

    test("country deletes the rejected upload, uploads again and resubmits", async () => {
        await deleteTestUploads(country.page, "AMC", france);
        expect((await getUploads("AMC", france)).filter(isTestUpload), "test uploads after delete").toEqual([]);
        await uploadAndComplete(country, substanceFile);
        await sendSubmission(country);
    });

    test("WHO approves; the approved copies exist and GLASS shows APPROVED", async () => {
        const row = await openReportRow(admin.page, "France", "Waiting WHO Approval");
        const since = admin.messages.length;
        await reportAction(admin.page, row, "Approve");
        expectOneMessageSent(admin.messages, since, "approval");
        await openReportRow(admin.page, "France", "Approved");
        expect((await theSubmission()).history.at(-1), "last change").toEqual({ stage: "WHO", status: "APPROVED" });
        const copies = await approvedCopies(france, startedAt);
        expect(copies.events.length, "approved copies of the AMC data").toBeGreaterThan(0);
        await expectGlassStatus(country.page, "APPROVED");
    });

    test("country requests a data update; WHO accepts it", async () => {
        await openSubmission(country.page, "AMC", france);
        await country.page.getByRole("button", { name: /Request data update/i }).click();
        const since = country.messages.length;
        await country.page.getByRole("button", { name: "Request Dataset update" }).click();
        await expect.poll(async () => (await theSubmission()).history.at(-1)?.status).toBe("PENDING_UPDATE_APPROVAL");
        expectOneMessageSent(country.messages, since, "update request");
        await expectGlassStatus(country.page, "WAITING for WHO TO ACCEPT THE DATA UPDATE REQUEST");

        const row = await openReportRow(admin.page, "France", "Waiting for WHO to approve your update request");
        const sinceAdmin = admin.messages.length;
        await reportAction(admin.page, row, "Accept");
        expectOneMessageSent(admin.messages, sinceAdmin, "update accepted");
        await expectGlassStatus(country.page, "DATA UPDATE REQUEST ACCEPTED");

        const { history: stored } = await theSubmission();
        expect(stored, "full status history").toEqual(fullHistory);
        const options = await statusOptionCodes();
        stored.forEach(item =>
            expect(item.stage === "WHO" ? options.who : options.country, `option set holds ${item.status}`).toContain(
                item.status
            )
        );
    });

    test("the country user cannot reach another country's submission", async () => {
        const otherKey = `${modules.AMC.id}|${otherCountry.id}|${testYear}`;
        const asAdmin = await get<{ trackedEntities?: unknown[] }>(
            `tracker/trackedEntities?program=tYrldPT7GdM&orgUnits=${otherCountry.id}&fields=trackedEntity&paging=false`
        );
        expect(asAdmin.trackedEntities?.length ?? 0, "the other country has submissions (admin view)").toBeGreaterThan(
            0
        );

        const byOrgUnit = await fetch(
            `${countryDhis2Url}/api/tracker/trackedEntities?program=tYrldPT7GdM&orgUnits=${otherCountry.id}&fields=trackedEntity&paging=false`
        );
        const seenByOrgUnit = byOrgUnit.ok
            ? ((await byOrgUnit.json()) as { trackedEntities?: unknown[] }).trackedEntities?.length ?? 0
            : 0;
        expect(seenByOrgUnit, `other country's submissions, as the country (HTTP ${byOrgUnit.status})`).toBe(0);
        const byKey = await fetch(
            `${countryDhis2Url}/api/tracker/trackedEntities?program=tYrldPT7GdM&ouMode=ACCESSIBLE` +
                `&filter=BnPCDGNd65z:eq:${encodeURIComponent(otherKey)}&fields=trackedEntity&paging=false`
        );
        const seenByKey = byKey.ok
            ? ((await byKey.json()) as { trackedEntities?: unknown[] }).trackedEntities?.length ?? 0
            : 0;
        expect(seenByKey, `other country's AMC submission by key, as the country (HTTP ${byKey.status})`).toBe(0);

        const { page } = country;
        await page.goto("#/");
        await waitForIdle(page);
        await page.locator('header [aria-haspopup="listbox"]').click();
        const options = await page.getByRole("listbox").getByRole("option").allTextContents();
        expect(options.map(text => text.trim()).filter(Boolean), "countries the user can pick").toEqual(["France"]);
        await page.keyboard.press("Escape");
        await page.goto(`#/?orgUnit=${otherCountry.id}`);
        await waitForIdle(page);
        await expect(page.locator("header")).toContainText("France");
        await expect(page.getByText("Republic of Korea")).toHaveCount(0);
    });

    test.afterAll(async () => {
        // Each step runs even when an earlier one fails; the first error is reported at the end.
        const errors: unknown[] = [];
        const step = async (run: () => Promise<unknown>) => run().catch(error => errors.push(error));
        await step(() => deleteApprovedCopies(france, startedAt));
        // The app deletes uploads only in an edit status: a submission stopped in another one is removed first,
        // and the app then starts a new one (NOT_COMPLETED), which is removed with it below.
        await step(async () => {
            const entities = await submissionEntities(france);
            const stuck = entities.filter(entity => !editStatuses.includes(history(entity).at(-1)?.status ?? ""));
            await deleteEntities(stuck.map(entity => entity.trackedEntity));
        });
        if (country) await step(() => deleteTestUploads(country.page, "AMC", france));
        await step(async () => {
            const snapshot = await takeSnapshot("AMC", france);
            const left = Object.entries(snapshot).filter(([, lines]) => lines.length > 0);
            expect(left, "France AMC data left").toEqual([]);
        });
        await step(async () => deleteEntities((await submissionEntities(france)).map(entity => entity.trackedEntity)));
        await step(async () => {
            // Not expected (the switch was on), but an entry made by this run must not stay.
            await removeDataStoreSubmissions(
                france,
                (await dataStoreSubmissions(france)).map(s => s.id)
            );
        });
        if (general) await step(() => restoreGeneral(general as NonNullable<typeof general>));
        await step(async () => {
            expect(await submissionEntities(france), "program submissions after").toEqual([]);
            expect(await dataStoreSubmissions(france), "DataStore submissions after").toEqual([]);
            expect(await getUploads("AMC", france), "France AMC uploads after").toEqual([]);
            const copies = await approvedCopies(france, startedAt);
            expect(copies.events.length + copies.entities.length, "approved copies after").toBe(0);
            expect((await readGeneral()).dataSubmissionsStore, "switch after").toBeUndefined();
        });
        // A deleted entity keeps its key: would the next run's new entity be refused (unique attribute)?
        await step(async () => {
            const deleted = await submissionEntities(france, undefined, true);
            const probe = await send<{ status: string; validationReport?: { errorReports?: { errorCode: string }[] } }>(
                "POST",
                "tracker?async=false&importMode=VALIDATE",
                {
                    trackedEntities: [
                        {
                            trackedEntityType: "Z9UxMI2luNS",
                            orgUnit: france.id,
                            attributes: [{ attribute: "BnPCDGNd65z", value: submissionKey(france) }],
                        },
                    ],
                }
            ).catch(error => ({ status: `refused: ${String(error).slice(0, 300)}` }));
            // eslint-disable-next-line no-console -- recorded in the run log for the implementation log
            console.log(
                `Deleted entities kept for the key: ${deleted.length}; new entity with the key: ${JSON.stringify(
                    probe
                ).slice(0, 400)}`
            );
        });
        await country?.context.close();
        await admin?.context.close();
        if (errors.length > 0) throw errors[0];
    });
});
