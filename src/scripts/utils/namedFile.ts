import { Future, FutureData } from "../../domain/entities/Future";

/**
 * The downloaded blob as a File with the given name and content type.
 *
 * On the servers d2-api returns node-fetch's own Blob class, not Node's: `new File([blob])` cannot read it and stores the
 * text "[object Blob]" (13 bytes), so every file of an upload looked like a header-only file. The bytes are copied.
 */
export function toNamedFile(blob: Blob, fileName: string): FutureData<File> {
    return Future.fromPromise(blob.arrayBuffer()).map(bytes => new File([bytes], fileName, { type: blob.type }));
}
