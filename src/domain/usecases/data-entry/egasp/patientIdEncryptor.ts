import { EncryptionData } from "../../../entities/EncryptionData";
import { Future, FutureData } from "../../../entities/Future";

export type PatientIdEncryptor = (patientId: string) => string;

/**
 * libsodium is a large library that only the EGASP import needs, so it is loaded here, the first time an EGASP file
 * is imported, and not with the rest of the app. The returned function is synchronous, so the row mapper stays so.
 */
export function getPatientIdEncryptor(encryptionData: EncryptionData): FutureData<PatientIdEncryptor> {
    return Future.fromPromise(loadSodium()).map(sodium => (patientId: string) => {
        const nonce = sodium.from_string(encryptionData.nonce);
        const key = sodium.from_base64(encryptionData.key);
        const encrypted = sodium.crypto_secretbox_easy(sodium.from_string(patientId), nonce, key);
        return sodium.to_base64(nonce) + ":" + sodium.to_base64(encrypted);
    });
}

async function loadSodium() {
    const { default: sodium } = await import("libsodium-wrappers");
    await sodium.ready;
    return sodium;
}
