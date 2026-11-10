/* Preload for the batch servers (`node --require`), used by runServerCycle on DEV only.
   - E2E_PROBE_LOG: file that gets one line per request the server sends (time, method, path without query string).
     Bodies and headers are never written.
   - E2E_PROBE_FAIL_FINAL_STATUS=1: once the server has written the COMPLETED progress record of an upload, every write
     that saves the status VALIDATED to the uploads program fails on the network, as if DHIS2 dropped it. This is the
     moment WP2-11 is about: the import has finished, but the upload's final status could not be saved. */
const fs = require("fs");
const http = require("http");
const https = require("https");

const logFile = process.env.E2E_PROBE_LOG;
const failFinalStatus = process.env.E2E_PROBE_FAIL_FINAL_STATUS === "1";
let importCompleted = false;

const log = line => {
    if (logFile) fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
};

function wrap(protocol) {
    const original = protocol.request;
    protocol.request = function (...args) {
        const request = original.apply(this, args);
        const options = typeof args[0] === "string" || args[0] instanceof URL ? args[1] ?? {} : args[0];
        const method = (options.method ?? "GET").toUpperCase();
        const path = String(options.path ?? (args[0] instanceof URL ? args[0].pathname : args[0]));
        const [pathOnly] = path.split("?");
        const realWrite = request.write.bind(request);
        const realEnd = request.end.bind(request);
        const chunks = [];

        // The body is held back until end(), so that a write can still be stopped before anything is sent.
        request.write = (chunk, encoding, callback) => {
            if (chunk) chunks.push(Buffer.from(chunk, typeof encoding === "string" ? encoding : undefined));
            const done = typeof encoding === "function" ? encoding : callback;
            if (done) done();
            return true;
        };
        request.end = (chunk, encoding, callback) => {
            if (chunk && typeof chunk !== "function")
                chunks.push(Buffer.from(chunk, typeof encoding === "string" ? encoding : undefined));
            const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
            const text = method === "GET" || !body ? "" : body.toString("utf8");

            if (
                (method === "PUT" || method === "POST") &&
                pathOnly.includes("glass-async-upload-progress") &&
                text.includes('"state":"COMPLETED"')
            ) {
                importCompleted = true;
                log(`MARK import finished (COMPLETED progress record written)`);
            }

            if (
                failFinalStatus &&
                importCompleted &&
                method === "POST" &&
                /\/tracker$/.test(pathOnly) &&
                text.includes('"VALIDATED"')
            ) {
                log(`FORCED FAILURE ${method} ${pathOnly} (final status VALIDATED)`);
                request.destroy(new Error("Forced failure of the final status save (browser test, WP2-11)"));
                return request;
            }

            log(`${method} ${pathOnly}`);
            if (body) realWrite(body);
            return typeof chunk === "function" ? realEnd(chunk) : realEnd(callback);
        };
        return request;
    };
}

wrap(https);
wrap(http);
