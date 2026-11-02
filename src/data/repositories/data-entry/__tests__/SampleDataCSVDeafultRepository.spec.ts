import { TextDecoder } from "node:util";
import { SampleDataCSVDeafultRepository } from "../SampleDataCSVDeafultRepository";

// The jsdom environment has no TextDecoder; browsers and Node do.
Object.assign(global, { TextDecoder });

const HEADER = "COUNTRY,YEAR,SPECIMEN,GENDER,ORIGIN,AGEGROUP,NUMINFECTED,NUMSAMPLEDPATIENTS,BATCHID";

describe("SampleDataCSVDeafultRepository", () => {
    it("gives each row its line in the file, counting the header and the blank lines", async () => {
        const row = (gender: string) => `KOR,2025,BLOOD,${gender},A,25-34,12,400,DS1`;
        // A Node Buffer goes through the same XLSX.read path as the browser's File.arrayBuffer().
        const data = Buffer.from([HEADER, row("F"), "", "", row("M")].join("\n") + "\n") as unknown as ArrayBuffer;

        const rows = await new SampleDataCSVDeafultRepository().getFromArrayBuffer(data).toPromise();

        expect(rows.map(({ GENDER, line }) => [GENDER, line])).toEqual([
            ["F", 2],
            ["M", 5],
        ]);
    });
});
