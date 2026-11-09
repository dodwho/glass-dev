import { FutureData } from "../entities/Future";

export interface GlassDocumentsRepository {
    save(file: File, module: string): FutureData<string>;
    download(id: string): FutureData<Blob>;
    deleteDocumentApi(id: string): FutureData<void>;
    saveBuffer(fileBuffer: Buffer, fileName: string, module: string): FutureData<string>;
}
