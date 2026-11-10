/**
 * Copies .env, .env.local, ... into process.env for the development server's proxy (config/dhis2-proxy.js) and
 * the build. Shell variables win, as with dotenv. Only VITE_* variables can reach the browser bundle (none are
 * used), so the DHIS2 credentials read by the proxy never do.
 *
 * Not in test mode: the unit tests are offline, so the live tokens of .env.local must not enter the test process.
 * `readEnv` is Vite's `loadEnv` (passed in because the app's tsconfig cannot resolve Vite's types); it is not
 * called in test mode, so the files are not even read.
 */
export function loadEnvIntoProcess(mode: string, readEnv: () => Record<string, string>): void {
    if (mode === "test") return;
    for (const [name, value] of Object.entries(readEnv())) process.env[name] ??= value;
}
