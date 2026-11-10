import i18n from "../../../locales";

const UTF8_CHECK_SLICE_BYTES = 1024 * 1024;

/** A file that could not be read, named in the message; `cause` is the reason shown in brackets. */
export function unreadableFileError(fileName: string | undefined, cause: unknown): Error {
    const reason = cause instanceof Error ? cause.message : String(cause);
    const name = fileName ?? "(unnamed)";
    return new Error(i18n.t("The file {{fileName}} could not be read ({{reason}})", { fileName: name, reason }), {
        cause,
    });
}

// ENCODING_REFUSAL_NOTE: GLASS reads text files as UTF-8 only. A file saved in another encoding (a Windows-1252 CSV
// with "µ" as the single byte B5) used to be read as Latin-1 in the browser and with replacement characters on the
// server, so the same file was stored differently depending on where it was read. It is refused instead, on both paths.
function notUtf8Error(fileName: string | undefined): Error {
    return unreadableFileError(
        fileName,
        new Error(
            i18n.t(
                "it is not valid UTF-8 text, so letters such as é or µ would be stored wrongly. Save the file as CSV UTF-8 and upload it again"
            )
        )
    );
}

/** The text of a file's bytes, or an error naming the file when they are not valid UTF-8 (ENCODING_REFUSAL_NOTE). */
export function decodeUtf8Strict(bytes: Uint8Array, fileName?: string): string {
    try {
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
        throw notUtf8Error(fileName);
    }
}

/**
 * Fails with an error naming the file unless all of it is valid UTF-8 (ENCODING_REFUSAL_NOTE). Reads it in slices, so a
 * file of any size is checked without loading it whole; a character cut by a slice edge is not mistaken for bad bytes.
 */
export async function assertValidUtf8(fileOrBlob: Blob): Promise<void> {
    const fileName = "name" in fileOrBlob ? String(fileOrBlob.name) : undefined;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (let start = 0; start < fileOrBlob.size; start += UTF8_CHECK_SLICE_BYTES) {
        const slice = await fileOrBlob.slice(start, start + UTF8_CHECK_SLICE_BYTES).arrayBuffer();
        try {
            decoder.decode(slice, { stream: true });
        } catch {
            throw notUtf8Error(fileName);
        }
    }
    try {
        decoder.decode();
    } catch {
        throw notUtf8Error(fileName);
    }
}
