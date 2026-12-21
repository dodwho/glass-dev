/* Shared steps of the submissions specs (submissions and raw-file access): proof that no DHIS2 message is sent, the
   submissions store switch, the submission's tracked entity, the Submission report, and the clean-up writes. Writes go
   through the admin browser-test server, which only allows them on DEV; each is to something these specs created and
   found absent before they started, or to a setting they restore exactly. */
import fs from "fs";
import path from "path";
import { BrowserContext, expect, Page } from "@playwright/test";
import { Country, dhis2Url, modules, reportsPort, submissionsProgram, testYear } from "./config";
import { get } from "./dhis2";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { writesAllowed } = require("../env");

const amc = modules.AMC;

/** Sends a write to DHIS2 through a browser-test server (the admin one by default); fails on any HTTP error. */
export async function send<T>(method: "POST" | "PUT" | "DELETE", apiPath: string, body?: unknown, base = dhis2Url) {
    if (!writesAllowed()) throw new Error("This step writes to DHIS2: run with E2E_ALLOW_WRITES=1 against DEV");
    const response = await fetch(`${base}/api/${apiPath}`, {
        method,
        headers: { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${apiPath.split("?")[0]}: ${response.status} ${text.slice(0, 500)}`);
    return (text ? JSON.parse(text) : undefined) as T;
}

/* ---------- Messages ---------- */

/**
 * First line of defence, checked before any action: every browser-test server answers a message write itself
 * (header x-e2e-message-intercepted) instead of passing it to DHIS2. Stops the spec if one does not.
 */
export async function expectMessagesIntercepted(ports: number[]) {
    for (const port of ports) {
        for (const apiPath of ["messageConversations", "41/messageConversations"]) {
            const response = await fetch(`http://localhost:${port}/dhis2/api/${apiPath}`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: "{}",
            });
            expect(response.headers.get("x-e2e-message-intercepted"), `port ${port}: ${apiPath} intercepted`).toBe("1");
        }
    }
}

export type RecordedMessage = { method: string; recipients: number; subject: string };

/**
 * Second line of defence, and the record of what would have been sent: in this browser context every write to
 * messageConversations is answered in the browser, so it never reaches the test server either. Also answers the
 * report's save of the admin's column choice (userDataStore), which is not part of the test.
 */
export async function recordMessages(context: BrowserContext): Promise<RecordedMessage[]> {
    const messages: RecordedMessage[] = [];
    await context.route(/\/api\/(\d+\/)?messageConversations/, async route => {
        const request = route.request();
        if (request.method() === "GET") return route.continue();
        const body = (request.postDataJSON() ?? {}) as Record<string, unknown>;
        const count = (name: string) => (Array.isArray(body[name]) ? (body[name] as unknown[]).length : 0);
        messages.push({
            method: request.method(),
            recipients: count("users") + count("userGroups") + count("organisationUnits"),
            subject: String(body.subject ?? ""),
        });
        await route.fulfill({ status: 200, contentType: "application/json", body: '{"status":"OK"}' });
    });
    await context.route(/\/api\/(\d+\/)?userDataStore\//, route =>
        route.request().method() === "GET" ? route.continue() : route.fulfill({ status: 200, body: "{}" })
    );
    return messages;
}

/** Proves the context's route catches a message write made from the page, then forgets that test message. */
export async function expectRouteIntercepts(page: Page, messages: RecordedMessage[]) {
    const before = messages.length;
    const status = await page.evaluate(async () => {
        const response = await fetch("/dhis2/api/messageConversations", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ subject: "route check", users: [] }),
        });
        return response.status;
    });
    expect(status, "page message write answered").toBe(200);
    expect(messages.length, "page message write caught by the route").toBe(before + 1);
    messages.splice(before, 1);
}

/** The status change sent one message, to at least one recipient, and the browser never sent it on. */
export function expectOneMessageSent(messages: RecordedMessage[], since: number, what: string) {
    const sent = messages.slice(since).filter(message => message.method === "POST");
    expect(sent.length, `${what}: messages that would have been sent`).toBeGreaterThanOrEqual(1);
    sent.forEach(message =>
        expect(message.recipients, `${what}: recipients of "${message.subject}"`).toBeGreaterThan(0)
    );
}

/* ---------- glass/general and the store switch ---------- */

type General = Record<string, unknown> & { dataSubmissionsStore?: string };
const savedGeneralFile = path.join(__dirname, "..", ".fixtures", "glass-general-before-submissions-e2e.json");

export const readGeneral = () => get<General>("dataStore/glass/general");

/**
 * Turns the submissions store switch to "program", after saving glass/general as read to a local file. A switch
 * already on is accepted only if it is this spec's own, left by an interrupted run: the saved copy then equals the
 * setting without the switch, and it is restored first. Anything else stops the spec.
 */
export async function switchToProgram(): Promise<General> {
    let general = await readGeneral();
    if (general.dataSubmissionsStore !== undefined) {
        const saved = fs.existsSync(savedGeneralFile)
            ? (JSON.parse(fs.readFileSync(savedGeneralFile, "utf8")) as General)
            : undefined;
        const { dataSubmissionsStore: _switch, ...rest } = general;
        if (!saved || saved.dataSubmissionsStore !== undefined || JSON.stringify(saved) !== JSON.stringify(rest))
            throw new Error(
                `glass/general already has dataSubmissionsStore "${general.dataSubmissionsStore}": not ours`
            );
        await restoreGeneral(saved);
        general = saved;
    }
    fs.mkdirSync(path.dirname(savedGeneralFile), { recursive: true });
    fs.writeFileSync(savedGeneralFile, JSON.stringify(general));
    await send("PUT", "dataStore/glass/general", { ...general, dataSubmissionsStore: "program" });
    expect((await readGeneral()).dataSubmissionsStore, "switch now").toBe("program");
    return general;
}

/** Puts glass/general back exactly as read, then checks it and forgets the saved copy. */
export async function restoreGeneral(original: General) {
    await send("PUT", "dataStore/glass/general", original);
    expect(JSON.stringify(await readGeneral()), "glass/general as it was before the spec").toBe(
        JSON.stringify(original)
    );
    if (fs.existsSync(savedGeneralFile)) fs.unlinkSync(savedGeneralFile);
}

/* ---------- The submission in the program and in the DataStore list ---------- */

type StoredEvent = {
    event: string;
    programStage: string;
    occurredAt: string;
    dataValues: { dataElement: string; value: string }[];
};
export type SubmissionEntity = {
    trackedEntity: string;
    orgUnit: string;
    enrollments: { enrollment: string; events: StoredEvent[] }[];
};

export const submissionKey = (country: Country) => `${amc.id}|${country.id}|${testYear}`;

/** The AMC test-year submissions of the country in the program, as the admin (or `base`) reads them. */
export async function submissionEntities(country: Country, base = dhis2Url, includeDeleted = false) {
    const response = await get<{ trackedEntities?: SubmissionEntity[] }>(
        `tracker/trackedEntities?program=${submissionsProgram.id}&orgUnits=${country.id}` +
            `&filter=${submissionsProgram.keyAttribute}:eq:${encodeURIComponent(submissionKey(country))}` +
            `&fields=trackedEntity,orgUnit,enrollments[enrollment,events[event,programStage,occurredAt,dataValues[dataElement,value]]]` +
            `&includeDeleted=${includeDeleted}&paging=false`,
        base
    );
    return response.trackedEntities ?? [];
}

const whoStageIds = [submissionsProgram.legacyWhoStage, ...Object.values(submissionsProgram.whoStages)];

export type HistoryItem = { stage: "COUNTRY" | "WHO"; status: string };

/** The stored status changes in time order: the country stage holds GLASS's, the WHO stage the report's decisions. */
export function history(entity: SubmissionEntity): HistoryItem[] {
    const events = entity.enrollments.flatMap(enrollment => enrollment.events);
    return [...events]
        .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))
        .map(event => {
            const isWho = (whoStageIds as readonly string[]).includes(event.programStage);
            const element = isWho ? submissionsProgram.whoDecision : submissionsProgram.countryStatus;
            const value = event.dataValues.find(dv => dv.dataElement === element)?.value ?? "(none)";
            return { stage: isWho ? "WHO" : "COUNTRY", status: value };
        });
}

/** The option codes allowed for the country status and the WHO decision. */
export async function statusOptionCodes(): Promise<{ country: string[]; who: string[] }> {
    const codes = async (dataElement: string) =>
        (
            await get<{ optionSet?: { options: { code: string }[] } }>(
                `dataElements/${dataElement}?fields=optionSet[options[code]]`
            )
        ).optionSet?.options.map(option => option.code) ?? [];
    return { country: await codes(submissionsProgram.countryStatus), who: await codes(submissionsProgram.whoDecision) };
}

type DataStoreSubmission = { id: string; module: string; orgUnit: string; period: string | number; status: string };

const isTestSubmission = (country: Country) => (submission: DataStoreSubmission) =>
    submission.module === amc.id && submission.orgUnit === country.id && String(submission.period) === testYear;

/** The DataStore list's AMC test-year entries for the country. */
export async function dataStoreSubmissions(country: Country) {
    return (await get<DataStoreSubmission[]>("dataStore/glass/data-submissions")).filter(isTestSubmission(country));
}

/**
 * Removes from the DataStore list the AMC test-year entries of the country whose ids are given (ones the spec found
 * absent before it started). The list is one DataStore value, so it is read and written back whole, at once.
 */
export async function removeDataStoreSubmissions(country: Country, ids: string[]) {
    if (ids.length === 0) return;
    const list = await get<DataStoreSubmission[]>("dataStore/glass/data-submissions");
    const kept = list.filter(submission => !(isTestSubmission(country)(submission) && ids.includes(submission.id)));
    expect(list.length - kept.length, "DataStore entries removed").toBe(ids.length);
    await send("PUT", "dataStore/glass/data-submissions", kept);
}

/** Deletes the given tracked entities of the submissions program (with their enrolment and events). */
export async function deleteEntities(ids: string[]) {
    if (ids.length === 0) return;
    const report = await send<{ status: string }>("POST", "tracker?async=false&importStrategy=DELETE", {
        trackedEntities: ids.map(trackedEntity => ({ trackedEntity })),
    });
    expect(report.status, "submission entities deleted").toBe("OK");
}

/* ---------- AMC approved copies ---------- */

/** Programs approval copies AMC data into (DEV ids): calculated, raw substance, questionnaire; then product register. */
const approvedEventPrograms = ["s6WqZFyx88P", "x6AC7eEnOHS", "U8dnlgFUDBt"];
const approvedProductRegister = "zMD4VltVy3v";

/**
 * Approved copies of the country's AMC data: events, and product register entities. With `since` (an ISO time), those
 * changed since then in any year, which is how the clean-up finds this run's copies; without it, those of the test year
 * (the check before the spec starts).
 */
export async function approvedCopies(country: Country, since?: string) {
    const window = (after: string, before: string) =>
        since ? `updatedAfter=${since}` : `${after}=${testYear}-01-01&${before}=${testYear}-12-31`;
    const events = await Promise.all(
        approvedEventPrograms.map(async program => {
            const response = await get<{ events?: { event: string; occurredAt: string }[] }>(
                `tracker/events?program=${program}&orgUnit=${country.id}&${window("occurredAfter", "occurredBefore")}` +
                    `&fields=event,occurredAt&paging=false`
            );
            return (response.events ?? []).map(event => ({ program, ...event }));
        })
    );
    const register = await get<{ trackedEntities?: { trackedEntity: string }[] }>(
        `tracker/trackedEntities?program=${approvedProductRegister}&orgUnits=${country.id}` +
            `&${window("enrollmentEnrolledAfter", "enrollmentEnrolledBefore")}&fields=trackedEntity&paging=false`
    );
    return { events: events.flat(), entities: (register.trackedEntities ?? []).map(te => te.trackedEntity) };
}

export async function deleteApprovedCopies(country: Country, since: string) {
    const { events, entities } = await approvedCopies(country, since);
    if (events.length > 0) {
        const report = await send<{ status: string }>("POST", "tracker?async=false&importStrategy=DELETE", {
            events: events.map(({ event }) => ({ event })),
        });
        expect(report.status, "approved copies deleted").toBe("OK");
    }
    await deleteEntities(entities);
    const left = await approvedCopies(country, since);
    expect(left.events.length + left.entities.length, "approved copies left").toBe(0);
}

/* ---------- Group membership (visualizer test) ---------- */

export async function setGroupMember(groupId: string, userId: string, member: boolean) {
    await send(member ? "POST" : "DELETE", `userGroups/${groupId}/users/${userId}`);
    const { users } = await get<{ users: { id: string }[] }>(`userGroups/${groupId}?fields=users[id]`);
    expect(
        users.some(user => user.id === userId),
        `user in group ${groupId}`
    ).toBe(member);
}

/* ---------- Documents (B-01) ---------- */

export type Sharing = {
    publicAccess: string;
    externalAccess: boolean;
    users: { id: string; access: string }[];
    userGroups: { id: string; access: string }[];
};

/** A stored document's sharing, as the admin reads it. */
export async function documentSharing(id: string): Promise<Sharing> {
    const { object } = await get<{
        object: {
            publicAccess: string;
            externalAccess: boolean;
            userAccesses?: { id: string; access: string }[];
            userGroupAccesses?: { id: string; access: string }[];
        };
    }>(`sharing?type=document&id=${id}`);
    const byId = (items: { id: string; access: string }[] = []) =>
        items.map(({ id, access }) => ({ id, access })).sort((a, b) => a.id.localeCompare(b.id));
    return {
        publicAccess: object.publicAccess,
        externalAccess: object.externalAccess,
        users: byId(object.userAccesses),
        userGroups: byId(object.userGroupAccesses),
    };
}

/** B-01: raw files are shared with the GLASS admin group and the module's capture group only, read and write. */
export const expectedRawFileSharing = (captureGroup: string): Sharing => ({
    publicAccess: "--------",
    externalAccess: false,
    users: [],
    userGroups: [
        { id: "sVbZXz6W0oQ", access: "rw------" },
        { id: captureGroup, access: "rw------" },
    ].sort((a, b) => a.id.localeCompare(b.id)),
});

/* ---------- The Submission report (d2-reports) ---------- */

export const reportUrl = `http://localhost:${reportsPort}/`;

/** Opens the report filtered on AMC, the test year and one status, and returns the country's row. */
export async function openReportRow(page: Page, countryName: string, status: string) {
    await page.goto(reportUrl);
    await expect(page.getByRole("button", { name: "Apply filters" })).toBeVisible({ timeout: 120_000 });
    const dropdown = (label: string) => page.locator(`label:has-text('${label}')`).first().locator("..");
    await dropdown("Module").click();
    await page.getByRole("option", { name: amc.name, exact: true }).click();
    await dropdown("Years").click();
    await page.getByRole("option", { name: testYear, exact: true }).click();
    await page.keyboard.press("Escape");
    await dropdown("Status").click();
    await page.getByRole("option", { name: status, exact: true }).click();
    await page.getByRole("button", { name: "Apply filters" }).click();
    const row = page.getByRole("checkbox", { name: new RegExp(`^${countryName} ${testYear}\\b`) });
    await expect(row, `${countryName} row in the report with status ${status}`).toBeVisible({ timeout: 120_000 });
    await expect(row).toContainText(status);
    return row;
}

/** Runs a report action from the row's menu (right click) and waits for the report's success message. */
export async function reportAction(page: Page, row: ReturnType<Page["getByRole"]>, action: string, reason?: string) {
    await row.click({ button: "right" });
    await page.getByRole("menuitem", { name: action, exact: true }).click();
    if (reason !== undefined) {
        const dialog = page.getByRole("dialog");
        await dialog.locator("textarea").fill(reason);
        await dialog.getByRole("button", { name: "Reject", exact: true }).click();
    }
    // The report's message says how it went; Approve waits for the approved copies (B-04), which can take minutes.
    const outcome = page
        .getByText(/successfully/i)
        .or(page.getByRole("alert"))
        .first();
    await expect(outcome).toBeVisible({ timeout: 10 * 60_000 });
    await expect(outcome, `${action}: the report's message`).toContainText(/successfully/i);
}
