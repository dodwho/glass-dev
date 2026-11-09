import { Instance } from "../../data/entities/Instance";

export const PREPROD_URL = "https://portal-uat.who.int/dhis2-indiv";

/**
 * The PREPROD instance for scripts that must never reach PROD. The URL is fixed here and only the PREPROD token is
 * read (never DHIS2_TOKEN_PROD), unlike getEnvVars, which takes the first token it finds and the URL from the .env.
 */
export function getPreprodInstance(env: NodeJS.ProcessEnv): Instance {
    const token = env.DHIS2_TOKEN_PREPROD || env.REACT_APP_DHIS2_TOKEN_PREPROD;
    if (!token) throw new Error("DHIS2_TOKEN_PREPROD is not set in the .env file");
    return new Instance({ url: PREPROD_URL, token });
}
