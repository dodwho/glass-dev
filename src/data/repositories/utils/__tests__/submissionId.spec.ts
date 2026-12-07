import _ from "lodash";
import { isValidUid } from "../../../../utils/uid";
import { submissionEntityId } from "../submissionId";

describe("submissionEntityId", () => {
    it("is the pinned uid for a key (reference value computed independently, seed 'glass-data-submission|' + key)", () => {
        expect(submissionEntityId("AMR|ou1|2024")).toBe("lrH0K0SJcEi");
        expect(submissionEntityId("AMC|ZzXx1234567|2025")).toBe("aLsaVGZKEqF");
    });

    it("is a valid DHIS2 uid and the same for the same key", () => {
        const key = "AMR|ou1|2024";

        expect(isValidUid(submissionEntityId(key))).toBe(true);
        expect(submissionEntityId(key)).toBe(submissionEntityId(key));
    });

    it("differs for each of 5,000 different keys", () => {
        const keys = _.range(0, 5000).map(i => `AMR|ou${i % 100}|${2000 + (i % 50)}${i}`);

        expect(_.uniq(keys.map(submissionEntityId))).toHaveLength(keys.length);
    });
});
