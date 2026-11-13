import _ from "lodash";
import { Instance } from "../data/entities/Instance";
import { D2Api, D2ApiOptions } from "../types/d2-api";
import { CancelableResponse } from "@eyeseetea/d2-api/repositories/CancelableResponse";
import { HttpClientRepository, HttpRequest } from "@eyeseetea/d2-api/repositories/HttpClientRepository";

export function getMajorVersion(version: string): number {
    const apiVersion = _.get(version.split("."), 1);
    if (!apiVersion) throw new Error(`Invalid version: ${version}`);
    return Number(apiVersion);
}

export function getD2APiFromInstance(instance: Instance): D2Api {
    const api = new D2Api({ baseUrl: instance.url, auth: getD2ApiAuth(instance), backend: "fetch" });
    const timeoutMs = instance.requestTimeoutMs;
    if (timeoutMs) {
        limitFromSend(api.apiConnection, timeoutMs);
        limitFromSend(api.baseConnection, timeoutMs);
    }
    return api;
}

/**
 * d2-api's own `timeout` starts its timer when a request is built, but the fetch starts only when the
 * response is read. Chunk loops build every request first, so later chunks were cancelled before
 * being sent. Here the timer starts when the request is sent.
 */
function limitFromSend(connection: HttpClientRepository, timeoutMs: number): void {
    const request = connection.request.bind(connection);
    connection.request = <Data>(options: HttpRequest) => {
        const res = request<Data>(options);
        return CancelableResponse.build({
            cancel: res.cancel,
            response: () => {
                const timer = setTimeout(() => res.cancel(), timeoutMs);
                return res.response().finally(() => clearTimeout(timer));
            },
        });
    };
}

/**
 * A personal access token goes through d2-api's own token auth ("ApiToken" header, credentials "omit"),
 * so it is added when the request is sent and never stored in the request options, which d2-api includes
 * in its HttpError and debug output.
 */
export function getD2ApiAuth(instance: Instance): D2ApiOptions["auth"] {
    return instance.token ? { type: "personalToken", token: instance.token } : instance.auth;
}
