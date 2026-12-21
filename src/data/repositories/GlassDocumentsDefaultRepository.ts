import { D2Api, MetadataResponse } from "@eyeseetea/d2-api/2.41";
import FormData from "form-data";
import { Future, FutureData } from "../../domain/entities/Future";
import { GlassModule } from "../../domain/entities/GlassModule";
import { GlassDocumentsRepository } from "../../domain/repositories/GlassDocumentsRepository";
import { getD2APiFromInstance } from "../../utils/d2-api";
import { DataStoreClient } from "../data-store/DataStoreClient";
import { DataStoreKeys } from "../data-store/DataStoreKeys";
import { Instance } from "../entities/Instance";
import { apiToFuture } from "../../utils/futures";
import { FileUploadResult } from "@eyeseetea/d2-api/api/files";
import { generateUid } from "../../utils/uid";
import { Id } from "../../domain/entities/Ref";
import { HttpResponse } from "@eyeseetea/d2-api/api/common";
import { retryAsync } from "../../utils/promises";
import { Maybe } from "../../utils/ts-utils";

type PartialSaveFileResourceResponse = {
    response?: {
        fileResource?: {
            id?: string;
        };
    };
};

type UserGroupAccess = { id: Id; name: string; access: string };

const DOCUMENT_DELETE_ATTEMPTS = 3;
const DOCUMENT_DELETE_RETRY_DELAY_MS = 1000;

/**
 * A delete answered with HTTP 404: the document is already gone, so the delete is done. Only the status counts, never the
 * message text; every other failure (403, 500, a timeout with no response) is thrown again unchanged, so its message
 * and retryability are what they were.
 */
export function treatNotFoundAsDeleted<T>(getData: () => Promise<T>): () => Promise<T | undefined> {
    return () =>
        getData().catch((error: unknown) => {
            if ((error as { response?: { status?: unknown } } | undefined)?.response?.status === 404) return undefined;
            throw error;
        });
}

export class GlassDocumentsDefaultRepository implements GlassDocumentsRepository {
    private api: D2Api;
    private downloadApi: D2Api;
    private dataStoreClient: DataStoreClient;
    /** `downloadInstance` serves download() only (the upload server's time limit); every other request uses `instance`. */
    constructor(dataStoreClient: DataStoreClient, instance: Instance, downloadInstance: Instance = instance) {
        this.api = getD2APiFromInstance(instance);
        this.downloadApi = downloadInstance === instance ? this.api : getD2APiFromInstance(downloadInstance);
        this.dataStoreClient = dataStoreClient;
    }

    save(file: File, module: string): FutureData<string> {
        // In Node, d2-api's files.upload relies on the `form-data` package, which cannot consume a
        // web File/Blob (it expects a stream/Buffer/string and calls source.on(...)). Convert the
        // File to a Buffer and use the buffer-based upload path instead. The browser keeps using the
        // native files.upload (native File + native FormData).
        if (typeof window === "undefined") {
            return Future.fromPromise(file.arrayBuffer()).flatMap(arrayBuffer =>
                this.saveBuffer(Buffer.from(arrayBuffer), file.name, module)
            );
        }
        return this.getUserGroupAccesses(module).flatMap(userGroupAccesses =>
            apiToFuture(
                this.api.files.upload({
                    name: file?.name as string,
                    data: file as Blob,
                })
            )
                .flatMapError((error: unknown) => {
                    return Future.error(typeof error === "string" ? error : "Error while saving file");
                })
                .flatMap((fileUploadResult: FileUploadResult) =>
                    this.shareDocument(fileUploadResult.id, userGroupAccesses)
                )
        );
    }

    saveBuffer(fileBuffer: Buffer, fileName: string, module: string): FutureData<string> {
        return this.getUserGroupAccesses(module).flatMap(userGroupAccesses =>
            this.uploadFileBuffer(fileBuffer, fileName).flatMap(documentId =>
                this.shareDocument(documentId, userGroupAccesses)
            )
        );
    }

    // Files are shared with the groups the module is configured with (glass/modules), resolved before the file is
    // uploaded so a module without groups never leaves an unshared file behind. A group in both lists gets write access.
    private getUserGroupAccesses(moduleName: string): FutureData<UserGroupAccess[]> {
        return this.dataStoreClient
            .getObjectCollectionByProp<GlassModule>(DataStoreKeys.MODULES, "name", moduleName)
            .flatMapError(error => Future.error(`Cannot find module ${moduleName} to share its files: ${error}`))
            .flatMap(glassModule => {
                const { readAccess = [], captureAccess = [] } = glassModule.userGroups ?? {};
                const accesses = new Map<Id, UserGroupAccess>();
                readAccess.forEach(group => accesses.set(group.id, { ...group, access: "r-------" }));
                captureAccess.forEach(group => accesses.set(group.id, { ...group, access: "rw------" }));

                return accesses.size === 0
                    ? Future.error(`No user groups are configured for module ${moduleName} to share its files with`)
                    : Future.success([...accesses.values()]);
            });
    }

    private uploadFileBuffer(fileBuffer: Buffer, fileName: string): FutureData<Id> {
        const formData = new FormData();
        formData.append("file", fileBuffer, fileName);
        formData.append("domain", "DOCUMENT");

        const bodyPayload = formData.getBuffer();
        const headers = formData.getHeaders();

        return apiToFuture(
            this.api.post<PartialSaveFileResourceResponse>("/fileResources", undefined, bodyPayload, {
                requestBodyType: "raw",
                headers: headers,
            })
        ).flatMap(fileUploadResult => {
            const fileResourceId = fileUploadResult.response?.fileResource?.id;

            if (!fileResourceId) {
                return Future.error("Error when saving file resource");
            }

            const document = { id: generateUid(), name: fileName, url: fileResourceId };

            return apiToFuture(
                this.api.post<MetadataResponse | HttpResponse<MetadataResponse>>(
                    "/metadata",
                    {},
                    { documents: [document] }
                )
            ).flatMap(() => {
                return Future.success(document.id);
            });
        });
    }

    download(id: string): FutureData<Blob> {
        try {
            return apiToFuture(this.downloadApi.files.get(id));
        } catch (error) {
            if (error instanceof Error) {
                console.error("Error downloading file with id:", id, error);
                if (error.message.includes("fetch failed")) {
                    throw new Error(
                        `Network error: Failed to download file with id ${id}. Please check your internet connection and try again.`
                    );
                } else {
                    throw new Error(`Failed to download file with id ${id}: ${error.message}`);
                }
            } else {
                console.error("Unknown error downloading file with id:", id, error);
                throw new Error(`Failed to download file with id ${id}: Unknown error`);
            }
        }
    }
    // A network error, 5xx or 429 sends a new request (each attempt is its own request): the delete is safe to repeat,
    // because a document already gone answers 404, which counts as deleted.
    deleteDocumentApi(id: string): FutureData<void> {
        let request: Maybe<ReturnType<D2Api["files"]["delete"]>>;
        const send = () => {
            request = this.api.files.delete(id);
            return request.getData();
        };
        const response = {
            cancel: () => request?.cancel(),
            getData: treatNotFoundAsDeleted(() =>
                retryAsync(send, {
                    attempts: DOCUMENT_DELETE_ATTEMPTS,
                    baseDelayMs: DOCUMENT_DELETE_RETRY_DELAY_MS,
                })
            ),
        };
        return apiToFuture(response).flatMap((result): FutureData<void> => {
            // Undefined: the server said 404, the document is already gone.
            if (!result || result.httpStatus === "OK") return Future.success(undefined);
            else return Future.error("Error when deleting document");
        });
    }

    private shareDocument(id: Id, userGroupAccesses: UserGroupAccess[]): FutureData<string> {
        return apiToFuture(
            this.api.sharing.post(
                { id: id, type: "document" },
                { externalAccess: false, publicAccess: "--------", userGroupAccesses }
            )
        ).map(() => id);
    }
}
