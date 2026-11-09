import "dotenv/config";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import Papa from "papaparse";
import _ from "lodash";
import moment from "moment";
import { getEnvVars, getInstance, warmUpSession } from "./common";
import { getD2APiFromInstance } from "../utils/d2-api";
import { EGASP_PROGRAM_ID } from "../domain/entities/GlassMetadataReferences";
import { TrackerEvent } from "../domain/entities/TrackedEntityInstance";
import { planEgaspBackfill } from "./utils/egaspAlertBackfillPlan";
import { getPreprodInstance } from "./utils/preprodInstance";

// Step 9, stage 1 (READ ONLY): what an upload today would store for every stored EGASP event, compared with what it
// holds (option B, decided 6 Nov 2026). Reads every event of the EGASP program from the instance in .env (GET only),
// runs the upload's own check list (runEgaspChecks: clear entries, then the derived final MIC and alerts) and writes:
//   changes.csv   event,orgUnit,kind,field,dataElement,from,to,country,year: the input of egasp_alert_backfill_write.py
//   blocking.csv  event,orgUnit,country,year,message: stored events today's checks would refuse (for the countries)
//   summary.json  counts by kind, by country-year and by transition
// Nothing is written to DHIS2. The output holds event ids and field values, no patient id; keep it outside the repo.
// With --preprod it reads PREPROD (fixed URL, DHIS2_TOKEN_PREPROD) instead: after a backfill, a plan with no
// changes is the check that the instance holds what the upload computes.
//
// DOTENV_CONFIG_PATH=<.env file> npx ts-node -P src/scripts/tsconfig.json src/scripts/egasp_alert_backfill_plan.ts <out folder> [--preprod]

const PAGE_SIZE = 500;

// eslint-disable-next-line no-console
const log = (text: string) => console.log(text);

async function main() {
    const [outFolder, ...flags] = process.argv.slice(2);
    if (!outFolder || flags.some(flag => flag !== "--preprod"))
        throw new Error("Usage: egasp_alert_backfill_plan.ts <out folder> [--preprod]");

    const instance = flags.includes("--preprod") ? getPreprodInstance(process.env) : getInstance(getEnvVars());
    const api = getD2APiFromInstance(instance);
    log(`[plan] instance ${new URL(instance.url).host}${new URL(instance.url).pathname} (reads only)`);
    await warmUpSession(api);

    const events: TrackerEvent[] = [];
    for (let page = 1; ; page++) {
        const result = await api.tracker.events
            .get({
                program: EGASP_PROGRAM_ID,
                fields: {
                    event: true,
                    program: true,
                    programStage: true,
                    orgUnit: true,
                    occurredAt: true,
                    status: true,
                    dataValues: true,
                },
                pageSize: PAGE_SIZE,
                page,
            })
            .getData();
        events.push(...(result.instances as TrackerEvent[]));
        log(`[plan] read ${events.length} events`);
        if (result.instances.length < PAGE_SIZE) break;
    }
    // A repeated page would count an event twice: fail instead of planning on a wrong set.
    const distinct = new Set(events.map(e => e.event)).size;
    if (distinct !== events.length) throw new Error(`Read ${events.length} events but only ${distinct} are distinct`);

    const { objects: organisationUnits } = await api.models.organisationUnits
        .get({
            fields: { id: true, level: true, code: true, ancestors: { level: true, code: true } },
            filter: { id: { in: _.uniq(events.map(e => e.orgUnit)) } },
            paging: false,
        })
        .getData();
    const countryOf = new Map(
        organisationUnits.map(ou => [
            ou.id,
            (ou.level === 3 ? ou.code : ou.ancestors.find(a => a.level === 3)?.code) ?? "?",
        ])
    );
    const yearOf = new Map(events.map(e => [e.event, e.occurredAt.slice(0, 4)]));
    const where = (row: { event: string; orgUnit: string }) => ({
        country: countryOf.get(row.orgUnit) ?? "?",
        year: yearOf.get(row.event) ?? "?",
    });

    const plan = planEgaspBackfill(events, moment().format("YYYY-MM-DD"));
    const changes = plan.changes.map(change => ({ ...change, ...where(change) }));
    const blocking = plan.blocking.map(({ message, ...row }) => ({ ...row, ...where(row), message }));

    mkdirSync(outFolder, { recursive: true });
    writeFileSync(path.join(outFolder, "changes.csv"), Papa.unparse(changes), "utf8");
    writeFileSync(path.join(outFolder, "blocking.csv"), Papa.unparse(blocking), "utf8");

    const countBy = <T>(rows: T[], key: (row: T) => string) =>
        _(rows)
            .countBy(key)
            .toPairs()
            .orderBy(([, count]) => count, "desc")
            .fromPairs()
            .value();
    const eventsIn = (rows: { event: string }[]) => new Set(rows.map(r => r.event)).size;
    const byCountryYear = _(events)
        .groupBy(e => `${countryOf.get(e.orgUnit) ?? "?"} ${e.occurredAt.slice(0, 4)}`)
        .mapValues((group, key) => {
            const ids = new Set(group.map(e => e.event));
            const inGroup = <R extends { event: string }>(rows: R[]) => rows.filter(r => ids.has(r.event));
            return {
                key,
                events: group.length,
                eventsChanged: eventsIn(inGroup(changes)),
                changesByKind: countBy(inGroup(changes), c => c.kind),
                eventsBlocked: eventsIn(inGroup(blocking)),
            };
        })
        .values()
        .sortBy(row => row.key)
        .value();
    const summary = {
        eventsRead: events.length,
        eventsChanged: eventsIn(changes),
        changes: changes.length,
        changesByKind: countBy(changes, c => c.kind),
        changesByType: countBy(changes, c => (c.from === "" ? "fill" : c.to === "" ? "remove" : "overwrite")),
        eventsBlocked: eventsIn(blocking),
        blockingByMessage: countBy(blocking, b => b.message),
        byCountryYear,
        byTransition: countBy(changes, c => `${c.kind} ${c.field}: "${c.from}" -> "${c.to}"`),
    };
    writeFileSync(path.join(outFolder, "summary.json"), JSON.stringify(summary, null, 2), "utf8");

    log(
        `[plan] events read ${summary.eventsRead}, would change ${summary.eventsChanged}, field changes ` +
            `${summary.changes} ${JSON.stringify(summary.changesByKind)} ${JSON.stringify(summary.changesByType)}`
    );
    log(`[plan] events with a blocking message ${summary.eventsBlocked} (not fixed by the backfill)`);
    byCountryYear.forEach(row =>
        log(
            `  ${row.key}: ${row.events} events, ${row.eventsChanged} change ${JSON.stringify(row.changesByKind)}, ` +
                `${row.eventsBlocked} blocked`
        )
    );
    log(`[plan] full lists: ${path.join(outFolder, "changes.csv")}, ${path.join(outFolder, "blocking.csv")}`);
}

main().catch(error => {
    // eslint-disable-next-line no-console
    console.error(error);
    process.exit(1);
});
