/*
================================================================
Release preflight — READ ONLY, writes nothing to DHIS2
================================================================
Checks that the DHIS2 instance in REACT_APP_DHIS2_BASE_URL has the metadata this version of the app
depends on, before the app is installed there:

  1. Every data element the app reads or writes on the uploads program stage is in that stage
     (including the audit-trail "deletion requested by / at / reason" ones: without them every
     deletion stops with "Error occurred when recording the deletion request").
  2. Every id in GlassMetadataReferences exists (programs, stages, data elements, data sets,
     category combos, tracked entity types and attributes). The default category combination is checked
     by name, because DHIS2 gives it a different uid on every instance.
  3. Every EGASP field the GLASS checks read is in the EGASP program, and the option codes they compare
     against (retest 1/2/9, specqual 1-4, sti 0/1/9, MIC 9999, alert labels N/A/HA...) are in its option sets.
  4. Every GLASS module id is in the `glass/modules` DataStore key, and prints the upload settings
     of AMR - Individual and AMR - Fungal.
  5. The submissions program (SUB): its ten ids exist, its two stages hold the fields and option codes the
     apps write, and the store switch (`dataSubmissionsStore` in `glass/general`) has a known value. A gap
     only warns while the switch says "datastore"; it fails once the switch says "program".

Exits with code 1 if anything is missing.

Run with:  yarn release-preflight
*/

import dotenv from "dotenv";
import _ from "lodash";

import { D2Api } from "../types/d2-api";
import { getD2APiFromInstance } from "../utils/d2-api";
import { describeAuth, getEnvVars, getInstance, warmUpSession } from "./common";
import * as references from "../domain/entities/GlassMetadataReferences";
import {
    AMR_GLASS_PROE_UPLOADS_PROGRAM_STAGE_ID,
    uploadsDHIS2Ids,
} from "../data/repositories/GlassUploadsProgramRepository";
import { GlassModule } from "../domain/entities/GlassModule";
import { EGASP_FIELDS, getEgaspReliedOptionCodes } from "../domain/usecases/data-entry/egasp/egaspChecks";
import {
    checkApproverMapping,
    collectReferenceIds,
    findMissing,
    findOptionDrift,
    NamedId,
    ProgramDataElement,
    REFERENCE_METADATA_TYPES,
    StageSharing,
    submissionsProgramVerdict,
    submissionsStageReliance,
    toStageSharing,
} from "./utils/releasePreflightChecks";
import { dataSubmissionsProgramIds } from "../data/repositories/utils/dataSubmissionsProgram";

dotenv.config({ path: ".env.local" });
dotenv.config();

async function getUploadStageDataElementIds(api: D2Api): Promise<string[]> {
    const stage = await api
        .get<{ programStageDataElements: { dataElement: { id: string } }[] }>(
            `/programStages/${AMR_GLASS_PROE_UPLOADS_PROGRAM_STAGE_ID}`,
            { fields: "programStageDataElements[dataElement[id]]" }
        )
        .getData();
    return stage.programStageDataElements.map(psde => psde.dataElement.id);
}

async function getExistingMetadataIds(api: D2Api, ids: string[]): Promise<string[]> {
    const responses = await Promise.all(
        REFERENCE_METADATA_TYPES.map(type =>
            api
                .get<Record<string, { id: string }[]>>(`/${type}`, {
                    filter: `id:in:[${ids.join(",")}]`,
                    fields: "id",
                    paging: false,
                })
                .getData()
                .then(response => response[type] ?? [])
        )
    );
    return responses.flat().map(({ id }) => id);
}

function report(title: string, missing: NamedId[]): boolean {
    if (missing.length === 0) {
        console.log(`OK    ${title}`);
        return true;
    }
    console.log(`FAIL  ${title}: ${missing.length} missing`);
    missing.forEach(({ name, id }) => console.log(`        ${id}  ${name}`));
    return false;
}

/** The EGASP checks run in GLASS: their fields must be in the program and the option codes they compare must exist. */
async function checkEgaspDrift(api: D2Api): Promise<boolean> {
    const program = await api
        .get<{ programStages: { programStageDataElements: { dataElement: ProgramDataElement }[] }[] }>(
            `/programs/${references.EGASP_PROGRAM_ID}`,
            { fields: "programStages[programStageDataElements[dataElement[id,optionSet[options[code]]]]]" }
        )
        .getData();
    const programDataElements = program.programStages.flatMap(stage =>
        stage.programStageDataElements.map(({ dataElement }) => dataElement)
    );
    const names = _.invert(EGASP_FIELDS);
    const problems = findOptionDrift(
        programDataElements,
        [
            ...Object.values(EGASP_FIELDS),
            ...Object.values(references.EGASP_MIC_DATAELEMENTS).flatMap(ids => Object.values(ids)),
        ],
        getEgaspReliedOptionCodes(),
        names
    );
    if (problems.length === 0) {
        console.log("OK    EGASP checks: every field and option code they rely on is in the program");
        return true;
    }
    console.log(`FAIL  EGASP checks: ${problems.length} problem(s)`);
    problems.forEach(problem => console.log(`        ${problem}`));
    return false;
}

type ProgramStages = {
    programStages?: { id: string; programStageDataElements: { dataElement: ProgramDataElement }[] }[];
};

/** The submissions program the cutover switches to: its ids, what its stages hold, and the switch itself. */
async function checkSubmissionsProgram(api: D2Api): Promise<boolean> {
    const ids = dataSubmissionsProgramIds;
    const names: Record<string, string> = _.invert(ids);
    const { metadataIds } = collectReferenceIds({ SUBMISSIONS: ids });
    const existing = await getExistingMetadataIds(
        api,
        metadataIds.map(({ id }) => id)
    );
    const missingIds = findMissing(metadataIds, existing).map(({ name, id }) => `${id}  ${name} does not exist`);

    const program = await api
        .get<ProgramStages>(`/programs/${ids.program}`, {
            fields: "programStages[id,programStageDataElements[dataElement[id,optionSet[options[code]]]]]",
        })
        .getData()
        .then(
            stages => ({ stages }),
            error => ({ error: `program could not be read (HTTP ${error?.response?.status ?? "?"})` })
        );
    const stageProblems =
        "error" in program
            ? [program.error]
            : submissionsStageReliance().flatMap(({ stage, name, dataElements, codes }) => {
                  const found = program.stages.programStages?.find(programStage => programStage.id === stage);
                  if (!found) return [`stage ${name} (${stage}) is not in the program`];
                  const elements = found.programStageDataElements.map(({ dataElement }) => dataElement);
                  return findOptionDrift(elements, dataElements, codes, names).map(
                      problem => `stage ${name}: ${problem}`
                  );
              });

    const {
        writers,
        mapping: approverProblems,
        info,
    } = await checkApproverMapping(
        () => api.dataStore("glass").get<GlassModule[]>("modules").getData(),
        stage => readStageSharing(api, stage)
    );
    if (info) console.log(`INFO  ${info}`);
    // Who can write a WHO decision is a security fact, not a readiness gap: it fails whatever the switch says, so a country
    // group with write is never a WARN that a green preflight hides before the cutover.
    writers.forEach(problem => console.log(`FAIL  WHO stage writers: ${problem}`));

    const general = await api.get<{ dataSubmissionsStore?: unknown }>("/dataStore/glass/general").getData();
    const { ok, lines } = submissionsProgramVerdict(general?.dataSubmissionsStore, [
        ...missingIds,
        ...stageProblems,
        ...approverProblems,
    ]);
    lines.forEach(line => console.log(line));
    return ok && writers.length === 0;
}

/** The sharing of one stage as DHIS2 returns it, in either shape; an unreadable stage is `undefined`, which is reported. */
async function readStageSharing(api: D2Api, stage: string): Promise<StageSharing | undefined> {
    const raw = await api
        .get<unknown>(`/programStages/${stage}`, {
            fields: "publicAccess,userGroupAccesses[id,access],userAccesses[id,access],sharing",
        })
        .getData()
        .catch(() => undefined);
    return toStageSharing(raw);
}

async function main(): Promise<void> {
    const envVars = getEnvVars();
    const api = getD2APiFromInstance(getInstance(envVars));
    console.log(`[auth] ${envVars.url} using ${describeAuth(envVars)}`);
    await warmUpSession(api);

    const { version } = await api.get<{ version: string }>("/system/info", { fields: "version" }).getData();
    console.log(`DHIS2 version ${version}\n`);

    const uploadDataElements = Object.entries(uploadsDHIS2Ids).map(([name, id]) => ({ name, id }));
    const uploadsOk = report(
        `Uploads program stage ${AMR_GLASS_PROE_UPLOADS_PROGRAM_STAGE_ID} has every upload data element`,
        findMissing(uploadDataElements, await getUploadStageDataElementIds(api))
    );

    const { metadataIds, moduleIds, instanceSpecificIds } = collectReferenceIds(references);
    const metadataOk = report(
        `All ${metadataIds.length} ids in GlassMetadataReferences exist`,
        findMissing(
            metadataIds,
            await getExistingMetadataIds(
                api,
                metadataIds.map(({ id }) => id)
            )
        )
    );

    // The default category combination has a different uid on every instance: check it by name instead.
    const { categoryCombos: defaultCombos } = await api
        .get<{ categoryCombos: { id: string }[] }>("/categoryCombos", { filter: "name:eq:default", fields: "id" })
        .getData();
    const defaultComboOk = report(
        `The instance has a "default" category combination (the app's ${instanceSpecificIds
            .map(({ id }) => id)
            .join(", ")} is instance-specific and is not compared by id)`,
        defaultCombos.length === 1 ? [] : [{ name: `found ${defaultCombos.length}`, id: "default" }]
    );

    const egaspOk = await checkEgaspDrift(api);
    const submissionsOk = await checkSubmissionsProgram(api);

    const modules = await api.get<GlassModule[]>("/dataStore/glass/modules").getData();
    const modulesOk = report(
        "glass/modules has every GLASS module",
        findMissing(
            moduleIds,
            modules.map(module => module.id)
        )
    );

    console.log("\nUpload settings in glass/modules (blank = code default):");
    modules
        .filter(module => module.name === "AMR - Individual" || module.name === "AMR - Fungal")
        .forEach(module =>
            console.log(
                `  ${module.name}: maxNumberOfRowsToSyncUploads=${
                    module.maxNumberOfRowsToSyncUploads ?? ""
                }, asyncUploadMaxConcurrency=${module.asyncUploadMaxConcurrency ?? ""}`
            )
        );

    if (!(uploadsOk && metadataOk && defaultComboOk && egaspOk && submissionsOk && modulesOk)) {
        console.log("\nNOT READY: import the missing metadata before installing this version.");
        process.exitCode = 1;
    } else {
        console.log("\nREADY: this instance has the metadata the app needs.");
    }
}

main().catch(error => {
    // Never print the error object: it carries the request headers, including the access token.
    const status = error?.response?.status ? ` (HTTP ${error.response.status})` : "";
    console.error(`Preflight failed${status}: ${error?.response?.data?.message ?? error?.message ?? error}`);
    process.exitCode = 1;
});
