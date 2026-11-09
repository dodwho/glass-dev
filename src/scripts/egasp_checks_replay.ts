import "dotenv/config";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import Papa from "papaparse";
import sodium from "libsodium-wrappers";
import { getEnvVars, getInstance, warmUpSession } from "./common";
import { getD2APiFromInstance } from "../utils/d2-api";
import { setupConsoleLogger } from "../utils/logger";
import { DataStoreClient } from "../data/data-store/DataStoreClient";
import { ExcelPopulateDefaultRepository } from "../data/repositories/ExcelPopulateDefaultRepository";
import { InstanceDefaultRepository } from "../data/repositories/InstanceDefaultRepository";
import { MetadataDefaultRepository } from "../data/repositories/MetadataDefaultRepository";
import { ProgramRulesMetadataDefaultRepository } from "../data/repositories/program-rule/ProgramRulesMetadataDefaultRepository";
import { GlassATCDefaultRepository } from "../data/repositories/GlassATCDefaultRepository";
import { CountryDefaultRepository } from "../data/repositories/CountryDefaultRepository";
import { ImportBLTemplateEventProgram } from "../domain/usecases/data-entry/ImportBLTemplateEventProgram";
import { Dhis2EventsDefaultRepository } from "../data/repositories/Dhis2EventsDefaultRepository";
import { getPreprodInstance } from "./utils/preprodInstance";
import { ErrorSummary, mask, summarise } from "./utils/egaspReplaySummary";
import { EGASP_PROGRAM_ID } from "../domain/entities/GlassMetadataReferences";
import { Future } from "../domain/entities/Future";
import { ImportStrategy } from "../domain/entities/data-entry/ImportSummary";
import { EventsRepository } from "../domain/repositories/EventsRepository";
import { GlassDocumentsRepository } from "../domain/repositories/GlassDocumentsRepository";
import { GlassUploadsRepository } from "../domain/repositories/GlassUploadsRepository";
import { TrackerEventsPostRequest } from "../domain/entities/TrackedEntityInstance";

// Replays saved EGASP upload files through the GLASS upload path (read, checks, values against metadata, country,
// period and in-file duplicate checks) and writes one verdict per file. Nothing is posted: the event import is a stub
// that only counts the events, and the document/upload repositories throw if anything tries to save.
// Reads only (GET) from the instance in .env: program metadata, countries, clinics. The duplicate check against
// events already stored is skipped (it would flag every file that was later imported) unless --with-duplicate-check.
// The files hold patient data: keep them, and the output, outside the repo. Error messages are written with runs of
// 3+ digits masked; no data values are written.
//
// With --validate-on-preprod (step 7) the files that pass our checks are also sent to PREPROD (fixed URL,
// DHIS2_TOKEN_PREPROD only) with the same request the app sends plus importMode=VALIDATE: the server checks every row
// and stores nothing. Saving the upload record and the event-id file are no-ops. Patient ids are encrypted with a
// throwaway key.
//
// npx ts-node -P src/scripts/tsconfig.json src/scripts/egasp_checks_replay.ts <manifest.csv> <files folder> <out.json> [--validate-on-preprod] [--with-duplicate-check] [--with-lines]
// manifest columns used: event, country, period, status, uploadDate, localFile (and fileName with --with-lines).

type ManifestRow = Record<"event" | "country" | "period" | "status" | "uploadDate" | "localFile", string> & {
    fileName?: string;
};

type FileVerdict = Omit<ManifestRow, "localFile"> & {
    verdict: "would post" | "server accepted" | "server refused" | "blocked" | "read error" | "file missing";
    eventsPosted: number;
    fileName?: string;
    blocking: ErrorSummary[];
    warnings: ErrorSummary[];
    message?: string;
};

// eslint-disable-next-line no-console
const log = (text: string) => console.log(text);

async function main() {
    const [manifestPath, filesFolder, outPath, ...flags] = process.argv.slice(2);
    const validateOnPreprod = flags.includes("--validate-on-preprod");
    const withDuplicateCheck = flags.includes("--with-duplicate-check");
    const withLines = flags.includes("--with-lines");
    if (
        !manifestPath ||
        !filesFolder ||
        !outPath ||
        flags.some(flag => !["--validate-on-preprod", "--with-duplicate-check", "--with-lines"].includes(flag))
    ) {
        throw new Error(
            "Usage: egasp_checks_replay.ts <manifest.csv> <files folder> <out.json> [--validate-on-preprod] [--with-duplicate-check] [--with-lines]"
        );
    }

    const instance = validateOnPreprod ? getPreprodInstance(process.env) : getInstance(getEnvVars());
    const api = getD2APiFromInstance(instance);
    log(
        `[replay] instance ${new URL(instance.url).host}${new URL(instance.url).pathname} ` +
            (validateOnPreprod ? "(reads, and posts with importMode=VALIDATE: nothing is stored)" : "(reads only)")
    );
    await warmUpSession(api);
    await setupConsoleLogger({ isDebug: false });
    await sodium.ready;

    const dataStoreClient = new DataStoreClient(instance);
    const postedCounts: number[] = [];
    // The only two event calls the EGASP path makes: the stored-duplicate lookup and the final post.
    const realEvents = validateOnPreprod || withDuplicateCheck ? new Dhis2EventsDefaultRepository(instance) : undefined;
    const eventsStub = {
        // Reads only. Skipped unless asked: on PROD it would flag every file that was later imported.
        getEGASPEventsByOrgUnit: (orgUnit: string) =>
            withDuplicateCheck && realEvents ? realEvents.getEGASPEventsByOrgUnit(orgUnit) : Future.success([]),
        import: (request: TrackerEventsPostRequest, action: ImportStrategy, options?: { skipRuleEngine?: boolean }) => {
            postedCounts.push(request.events.length);
            // validateOnly is forced here: this script can never store events.
            if (validateOnPreprod && realEvents) {
                return realEvents.import(request, action, { ...options, validateOnly: true });
            }
            return Future.success({
                status: "OK",
                message: "replay: not posted",
                stats: { created: 0, updated: 0, deleted: 0, ignored: 0, total: 0 },
                validationReport: { errorReports: [], warningReports: [] },
            });
        },
    } as unknown as EventsRepository;
    // Plain replay: any save is a bug. Validate mode: the server may list event ids of the validated rows, so saves
    // are accepted and dropped.
    const noSave = new Proxy(
        {},
        {
            get: (_target, name) => () => {
                if (validateOnPreprod) return Future.success(undefined);
                throw new Error(`replay: unexpected save call ${String(name)}`);
            },
        }
    );

    const useCase = new ImportBLTemplateEventProgram(
        new ExcelPopulateDefaultRepository(),
        new InstanceDefaultRepository(instance, dataStoreClient),
        noSave as GlassDocumentsRepository,
        noSave as GlassUploadsRepository,
        eventsStub,
        new MetadataDefaultRepository(undefined, api),
        new ProgramRulesMetadataDefaultRepository(instance),
        new GlassATCDefaultRepository(dataStoreClient)
    );

    const countries = await new CountryDefaultRepository(api).getAll().toPromise();
    const countryByCode = new Map(countries.map(c => [c.code, c]));
    // Any key and nonce will do: the patient id is encrypted on the posted rows, and nothing is posted.
    const encryptionData = {
        key: sodium.to_base64(sodium.randombytes_buf(32)),
        nonce: sodium.to_hex(sodium.randombytes_buf(12)),
    };

    const rows = Papa.parse<ManifestRow>(readFileSync(manifestPath, "utf8"), {
        header: true,
        skipEmptyLines: true,
    }).data;
    const verdicts: FileVerdict[] = [];
    const startedAt = Date.now();
    for (const [index, row] of rows.entries()) {
        const { localFile, event, country: code, period, status, uploadDate } = row;
        const filePath = path.join(filesFolder, localFile);
        const base = {
            event,
            country: code,
            period,
            status,
            uploadDate,
            ...(withLines ? { fileName: row.fileName } : {}),
            eventsPosted: 0,
            blocking: [],
            warnings: [],
        };
        const fileStartedAt = Date.now();
        const country = countryByCode.get(row.country);

        if (!localFile || !existsSync(filePath)) {
            verdicts.push({ ...base, verdict: "file missing" });
        } else if (!country) {
            verdicts.push({ ...base, verdict: "read error", message: `country ${row.country} not found` });
        } else {
            const buffer = readFileSync(filePath);
            const arrayBuffer = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
            postedCounts.length = 0;
            try {
                const summary = await useCase
                    .importAsBuffer(
                        arrayBuffer,
                        "CREATE_AND_UPDATE",
                        undefined,
                        "EGASP",
                        country.id,
                        country.name,
                        row.period,
                        EGASP_PROGRAM_ID,
                        "replay",
                        undefined,
                        encryptionData
                    )
                    .toPromise();
                const posted = postedCounts[0] ?? 0;
                const postedVerdict = !validateOnPreprod
                    ? "would post"
                    : summary.status === "ERROR"
                    ? "server refused"
                    : "server accepted";
                verdicts.push({
                    ...base,
                    verdict: posted > 0 ? postedVerdict : "blocked",
                    eventsPosted: posted,
                    blocking: summarise(summary.blockingErrors, withLines),
                    warnings: summarise(summary.nonBlockingErrors, withLines),
                });
            } catch (error) {
                verdicts.push({ ...base, verdict: "read error", message: mask(String(error)).slice(0, 300) });
            }
        }
        const last = verdicts[verdicts.length - 1];
        const minutesLeft = (((Date.now() - startedAt) / (index + 1)) * (rows.length - index - 1)) / 60000;
        log(
            `done ${index + 1} of ${rows.length}, about ${Math.ceil(minutesLeft)} min left: ${code} ${period} ` +
                `${status} -> ${last?.verdict} (${Math.round((Date.now() - fileStartedAt) / 1000)} s)`
        );
    }

    writeFileSync(outPath, JSON.stringify(verdicts, null, 2), "utf8");
    const counts = verdicts.reduce<Record<string, number>>(
        (acc, v) => ({ ...acc, [v.verdict]: (acc[v.verdict] ?? 0) + 1 }),
        {}
    );
    log(`[replay] saved ${outPath}: ${JSON.stringify(counts)}`);
}

main().catch(error => {
    console.error(error);
    process.exit(1);
});
