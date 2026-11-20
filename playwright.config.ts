import { defineConfig } from "@playwright/test";
import { countryPort, port, reportsPort } from "./e2e/support/config";

/* Browser tests (e2e/), run against a built app (E2E_BUILD_DIR, default build/) served with the DHIS2 instance
   in .env.local. `yarn e2e` only reads; `yarn e2e:dev` also uploads and deletes test files, on DEV only. */
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { writesAllowed } = require("./e2e/env");

const buildDir = process.env.E2E_BUILD_DIR ?? "build";
/* The submissions tests also need the Submission report (a d2-reports build, served with the same login) and the GLASS
   build served with a country account's login (E2E_COUNTRY_AUTH, user:password). Each is served only when set. */
const reportsBuildDir = process.env.E2E_REPORTS_BUILD_DIR;
const countryAuth = process.env.E2E_COUNTRY_AUTH;
const submissionSpecs = ["submissions.upload.spec.ts", "raw-file-access.upload.spec.ts"];

const server = (dir: string, serverPort: number, env: Record<string, string> = {}) => ({
    command: `"${process.execPath}" e2e/server.js "${dir}" ${serverPort}`,
    url: `http://localhost:${serverPort}/manifest.webapp`,
    reuseExistingServer: false,
    stdout: "pipe" as const,
    env: { ...(process.env as Record<string, string>), ...env },
});

export default defineConfig({
    testDir: "e2e",
    outputDir: "e2e/.results",
    snapshotPathTemplate: "e2e/.snapshots/{arg}{ext}",
    // One DHIS2 user and one test country: tests run one at a time, in file order.
    workers: 1,
    fullyParallel: false,
    timeout: 30 * 60_000,
    expect: { timeout: 60_000 },
    reporter: [["list"], ["html", { outputFolder: "e2e/.report", open: "never" }]],
    use: {
        baseURL: `http://localhost:${port}/`,
        channel: process.env.E2E_BROWSER_CHANNEL ?? "msedge",
        viewport: { width: 1440, height: 1000 },
        locale: "en-GB",
        // GLASS users work in every time zone; dates are the part most sensitive to it.
        timezoneId: process.env.E2E_TIMEZONE ?? "Europe/Zurich",
        acceptDownloads: true,
        // Clicks and typing wait at most 2 minutes, so a missing button fails fast instead of at the test time-out.
        actionTimeout: 120_000,
        // A trace records every step with screenshots and network calls: `npx playwright show-trace <zip>`.
        trace: "retain-on-failure",
        screenshot: "only-on-failure",
    },
    webServer: [
        server(buildDir, port),
        ...(reportsBuildDir ? [server(reportsBuildDir, reportsPort)] : []),
        // The proxy prefers a token to DHIS2_AUTH: every token is blanked so the country login is the one used.
        ...(countryAuth
            ? [
                  server(buildDir, countryPort, {
                      DHIS2_AUTH: countryAuth,
                      REACT_APP_DHIS2_AUTH: "",
                      DHIS2_TOKEN: "",
                      REACT_APP_DHIS2_TOKEN: "",
                  }),
              ]
            : []),
    ],
    projects: [
        { name: "pages", testMatch: "pages.spec.ts" },
        ...(writesAllowed() ? [{ name: "uploads", testMatch: "*.upload.spec.ts", testIgnore: submissionSpecs }] : []),
        ...(writesAllowed() && countryAuth ? [{ name: "submissions", testMatch: submissionSpecs }] : []),
    ],
});
