import "dotenv/config";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import Papa from "papaparse";
import _ from "lodash";
import { getEnvVars, getInstance, warmUpSession } from "./common";
import { getD2APiFromInstance } from "../utils/d2-api";
import { EGASP_PROGRAM_ID } from "../domain/entities/GlassMetadataReferences";
import { AlertChange, planEgaspAlertBackfill } from "./utils/egaspAlertBackfillPlan";

// Step 9, stage 1 (READ ONLY): which stored EGASP events would get a different final MIC or alert label if the upload
// computed them today. Reads every event of the EGASP program from the instance in .env (GET only), runs the same
// function the upload uses, and writes the differences. Nothing is written to DHIS2.
// The output holds event ids and MIC/alert values, no patient id; keep it outside the repo anyway.
//
// DOTENV_CONFIG_PATH=<.env file> npx ts-node -P src/scripts/tsconfig.json src/scripts/egasp_alert_backfill_plan.ts <out folder>

const PAGE_SIZE = 500;

// eslint-disable-next-line no-console
const log = (text: string) => console.log(text);

async function main() {
    const [outFolder] = process.argv.slice(2);
    if (!outFolder) throw new Error("Usage: egasp_alert_backfill_plan.ts <out folder>");

    const instance = getInstance(getEnvVars());
    const api = getD2APiFromInstance(instance);
    log(`[plan] instance ${new URL(instance.url).host}${new URL(instance.url).pathname} (reads only)`);
    await warmUpSession(api);

    const events: { event: string; orgUnit: string; dataValues: { dataElement: string; value: string }[] }[] = [];
    for (let page = 1; ; page++) {
        const result = await api.tracker.events
            .get({
                program: EGASP_PROGRAM_ID,
                fields: { event: true, orgUnit: true, dataValues: true },
                pageSize: PAGE_SIZE,
                page,
            })
            .getData();
        events.push(...result.instances);
        log(`[plan] read ${events.length} events`);
        if (result.instances.length < PAGE_SIZE) break;
    }
    // A repeated page would count an event twice: fail instead of planning on a wrong set.
    const distinct = new Set(events.map(e => e.event)).size;
    if (distinct !== events.length) throw new Error(`Read ${events.length} events but only ${distinct} are distinct`);

    const changes = planEgaspAlertBackfill(events);
    mkdirSync(outFolder, { recursive: true });
    writeFileSync(path.join(outFolder, "changes.csv"), Papa.unparse(changes), "utf8");

    const changedEvents = new Set(changes.map(c => c.event)).size;
    const byTransition = _(changes)
        .groupBy((c: AlertChange) => `${c.field}: "${c.from}" -> "${c.to}"`)
        .mapValues(rows => rows.length)
        .toPairs()
        .orderBy(([, count]) => count, "desc")
        .value();
    writeFileSync(
        path.join(outFolder, "summary.json"),
        JSON.stringify(
            { eventsRead: events.length, eventsChanged: changedEvents, changes: changes.length, byTransition },
            null,
            2
        ),
        "utf8"
    );

    log(
        `[plan] events read ${events.length}, events that would change ${changedEvents}, field changes ${changes.length}`
    );
    byTransition.slice(0, 20).forEach(([transition, count]) => log(`  ${count}  ${transition}`));
    log(`[plan] full list: ${path.join(outFolder, "changes.csv")}`);
}

main().catch(error => {
    // eslint-disable-next-line no-console
    console.error(error);
    process.exit(1);
});
