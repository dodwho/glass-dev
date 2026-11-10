// @vitest-environment node
import sodium from "libsodium-wrappers";
import { getPatientIdEncryptor } from "../patientIdEncryptor";

/*
 * libsodium is loaded on demand by the EGASP import. The stored value must stay "<nonce>:<encrypted patient id>" in
 * base64, whatever way the library is loaded, or patient ids already stored could no longer be matched.
 */

describe("getPatientIdEncryptor", () => {
    it("encrypts a patient id so that the stored value decrypts with the same key", async () => {
        await sodium.ready;
        const encryptionData = { key: sodium.to_base64(sodium.randombytes_buf(32)), nonce: "a-nonce-of-24-characters" };

        const encrypt = await getPatientIdEncryptor(encryptionData).toPromise();
        const stored = encrypt("PATIENT-001");

        const [nonce = "", encrypted = ""] = stored.split(":");
        expect(sodium.from_base64(nonce)).toEqual(sodium.from_string(encryptionData.nonce));
        const decrypted = sodium.crypto_secretbox_open_easy(
            sodium.from_base64(encrypted),
            sodium.from_string(encryptionData.nonce),
            sodium.from_base64(encryptionData.key)
        );
        expect(sodium.to_string(decrypted)).toBe("PATIENT-001");
    });

    it("gives the same value for the same patient id, and another for another id", async () => {
        await sodium.ready;
        const encrypt = await getPatientIdEncryptor({
            key: sodium.to_base64(sodium.randombytes_buf(32)),
            nonce: "a-nonce-of-24-characters",
        }).toPromise();

        expect(encrypt("A")).toBe(encrypt("A"));
        expect(encrypt("A")).not.toBe(encrypt("B"));
    });
});
