import { describe, expect, it } from "vitest";
import { toNamedFile } from "../namedFile";

const csv = "COUNTRY,YEAR\nKOR,2025\nKOR,2025\n";

/** Like the Blob d2-api returns on the servers (node-fetch's): it reads like a Blob but is not Node's own class. */
function foreignBlob(text: string, type: string): Blob {
    const bytes = new TextEncoder().encode(text);
    const foreign = {
        type,
        size: bytes.length,
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        [Symbol.toStringTag]: "Blob",
    };
    return foreign as unknown as Blob;
}

describe("toNamedFile", () => {
    it("keeps the content of a Blob that is not Node's own class", async () => {
        const blob = foreignBlob(csv, "text/csv;charset=utf-8");
        // The premise: handing such a Blob straight to File loses the content.
        expect(await new File([blob], "x.csv").text()).not.toBe(csv);

        const file = await toNamedFile(blob, "upload.csv").toPromise();

        expect(file.name).toBe("upload.csv");
        expect(file.type).toBe("text/csv;charset=utf-8");
        expect(await file.text()).toBe(csv);
    });

    it("keeps the content of a native Blob", async () => {
        const file = await toNamedFile(new Blob([csv], { type: "text/csv" }), "upload.csv").toPromise();

        expect(file.size).toBe(csv.length);
        expect(await file.text()).toBe(csv);
    });
});
