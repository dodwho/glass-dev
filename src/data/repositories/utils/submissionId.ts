import { getUid } from "../../../utils/uid";

/**
 * The tracked-entity uid of the submission with this key (`module|orgUnit|period`). The same key always gives the same
 * uid, so two callers that create it together both ask DHIS2 for one id and the server stores only one. Only the entity
 * uid is derived: enrolment and event uids stay random, and a caller that loses adopts the stored ones.
 */
export function submissionEntityId(key: string): string {
    return getUid(`glass-data-submission|${key}`);
}
