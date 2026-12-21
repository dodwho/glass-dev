import { command, option, run, string } from "cmd-ts";
import path from "path";
import {
    deletionReasonOption,
    describeAuth,
    getEnvVars,
    getInstance,
    getTokenOwner,
    recordDeletionRequest,
    warmUpSession,
} from "./common";
import { StatusChangedBy } from "../domain/entities/GlassDataSubmission";
import dotenv from "dotenv";
import { DataStoreClient } from "../data/data-store/DataStoreClient";
import { GlassDocumentsDefaultRepository } from "../data/repositories/GlassDocumentsDefaultRepository";
import { Instance } from "../data/entities/Instance";
import { DeleteDocumentInfoByUploadIdUseCase } from "../domain/usecases/DeleteDocumentInfoByUploadIdUseCase";
import { GlassModuleDefaultRepository } from "../data/repositories/GlassModuleDefaultRepository";
import { InstanceDefaultRepository } from "../data/repositories/InstanceDefaultRepository";
import { getGlassDataSubmissionRepository } from "../data/repositories/GlassDataSubmissionSelectedRepository";
import { GlassUploadsProgramRepository } from "../data/repositories/GlassUploadsProgramRepository";
import { getD2APiFromInstance } from "../utils/d2-api";
import { getUploadsFormDataBuilder } from "../utils/getUploadsFormDataBuilder";
import { deleteUploadsIfResolved, readUploadIncludingDeleted } from "./utils/operatorUploadDeleteGuard";
dotenv.config();

let instance: Instance;
let dataStoreClient: DataStoreClient;
let glassDocumentsRepository: GlassDocumentsDefaultRepository;
let glassUploadsRepository: GlassUploadsProgramRepository;
let tokenOwner: StatusChangedBy;
let deleteDocumentInfoByUploadIdUseCase: DeleteDocumentInfoByUploadIdUseCase;

// Initialize the global variables
async function initializeGlobals(envVars: any) {
    instance = getInstance(envVars);
    dataStoreClient = new DataStoreClient(instance);
    glassDocumentsRepository = new GlassDocumentsDefaultRepository(dataStoreClient, instance);
    const api = getD2APiFromInstance(instance);
    await warmUpSession(api);
    tokenOwner = await getTokenOwner(api);
    const runtime: "node" | "browser" = typeof window === "undefined" ? "node" : "browser";
    const uploadsFormDataBuilder = getUploadsFormDataBuilder(runtime);
    glassUploadsRepository = new GlassUploadsProgramRepository(api, uploadsFormDataBuilder);
    deleteDocumentInfoByUploadIdUseCase = new DeleteDocumentInfoByUploadIdUseCase(
        glassDocumentsRepository,
        glassUploadsRepository,
        getGlassDataSubmissionRepository(api, dataStoreClient),
        new GlassModuleDefaultRepository(dataStoreClient),
        new InstanceDefaultRepository(instance, dataStoreClient)
    );
}

function main() {
    const cmd = command({
        name: path.basename(__filename),
        description: "Show DHIS2 instance info",
        args: {
            /* docId: option({
               type: string,
               long: "docId",
               description: "The docId of the document to delete",
           }),*/
            uploadId: option({
                type: string,
                long: "uploadId",
                description: "The uploadId",
            }),
            reason: deletionReasonOption,
            // fileId: option({
            //    type: string,
            //     long: "fileId",
            //    description: "The fileId",
            //}),
        },
        handler: async args => {
            const envVars = getEnvVars();
            console.log(`Target instance: ${envVars.url} (auth: ${describeAuth(envVars)})`);

            //const api = getD2ApiFromArgs(envVars);
            // Call this function once to initialize the variables
            await initializeGlobals(envVars);

            //1. Get Period for which to reset.
            if (!args.uploadId) throw new Error("uploadId is required");
            const uploadId = args.uploadId;

            //2. Get OrgUnit for which to reset.
            //if (!args.fileId) throw new Error("fileId is required");
            // const fileId = args.fileId;
            /*
              //3. Get Batch Id to reset
              if (!args.orgUnitId) throw new Error("OrgUnit is required");
              const batchId = args.batchId;*/

            //4. Set AMR-AGG dataset id.
            // const dataSetId = "CeQPmXgrhHF";

            //1: Get the directory

            try {
                const outcome = await deleteUploadsIfResolved({
                    uploadIds: [uploadId],
                    getUpload: id =>
                        readUploadIncludingDeleted(
                            id => glassUploadsRepository.getByIdIncludingDeleted(id).toPromise(),
                            id
                        ),
                    deleteOne: async (id, upload) => {
                        // A deleted record keeps the request of the run that deleted it, and cannot be written.
                        if (upload.deleted) {
                            console.warn(`upload ${id} is already deleted: deleting the documents it left`);
                        } else {
                            await recordDeletionRequest(glassUploadsRepository, {
                                uploadId: id,
                                tokenOwner: tokenOwner,
                                reason: args.reason,
                            });
                        }
                        return deleteDocumentInfoByUploadIdUseCase.execute(id).toPromise();
                    },
                });
                if ("refusal" in outcome) {
                    console.error(outcome.refusal);
                    process.exitCode = 2;
                    return;
                }
                console.log("deleted the upload and its documents, uploadId: " + uploadId);
                const statusWarning = outcome.results[0]?.statusWarning;
                if (statusWarning) console.error(`STATUS NOT RESET - ${statusWarning}`);
            } catch (error) {
                console.error(`Error thrown while trying to delete Document: ${error}`);
            }
        },
    });

    run(cmd, process.argv.slice(2));
}

main();
