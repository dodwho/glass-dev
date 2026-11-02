import { RISData } from "../../../../entities/data-entry/amr-external/RISData";
import { GlassModule } from "../../../../entities/GlassModule";
import { CategoryCombo } from "../../../../entities/metadata/CategoryCombo";
import { DataElement, DataSet } from "../../../../entities/metadata/DataSet";
import { AMRAggDataValuesImportHelper } from "../AMRAggDataValuesImportHelper";

class TestHelper extends AMRAggDataValuesImportHelper {
    constructor() {
        super({} as never, {} as never, {} as never);
    }

    setDataElementCategoryCombo(dataElementCC: CategoryCombo) {
        AMRAggDataValuesImportHelper.metadataCache = { dataElement_CC: dataElementCC, module: {} as GlassModule };
    }

    generate(items: RISData[], dataSet: DataSet, attrCombo: CategoryCombo) {
        return this.generateDataValues(items, dataSet, attrCombo, "orgUnit", 10);
    }
}

// A combo with no option combos matches no code: every lookup against it is a blocking error.
const emptyCombo = (name: string, categoryCodes: string[]): CategoryCombo => ({
    id: name,
    name,
    categories: categoryCodes.map(code => ({ id: code, code })),
    categoryOptionCombos: [],
});

function risRow(line: number, pathogen: string): RISData {
    return {
        line,
        COUNTRY: "CPV",
        YEAR: 2024,
        SPECIMEN: "BLOOD",
        PATHOGEN: pathogen,
        GENDER: "M",
        ORIGIN: "COMM",
        AGEGROUP: "0-4",
        ANTIBIOTIC: "AMK",
        RESISTANT: 3,
        INTERMEDIATE: null,
        NONSUSCEPTIBLE: null,
        SUSCEPTIBLE: null,
        UNKNOWN_NO_AST: null,
        UNKNOWN_NO_BREAKPOINTS: null,
        BATCHIDDS: "batch",
        ABCLASS: "",
    } as RISData;
}

describe("AMRAggDataValuesImportHelper.generateDataValues", () => {
    beforeEach(() => jest.spyOn(console, "error").mockImplementation(() => {}));
    afterEach(() => jest.restoreAllMocks());

    it("reports the file line of the row whose attribute or data-element combination is not found", async () => {
        const helper = new TestHelper();
        helper.setDataElementCategoryCombo(emptyCombo("Specimen/Gender/Origin/Age", []));
        const dataSet = {
            dataElements: [{ id: "deResistant", code: "RESISTANT", categoryCombo: { id: "notDefaultCombo" } }],
        } as unknown as DataSet & { dataElements: DataElement[] };

        // The rows sit on lines 2 and 5 (blank lines between them in the file).
        const { values, blockingErrors } = await helper.generate(
            [risRow(2, "ECOLI"), risRow(5, "KPNEUMO")],
            dataSet,
            emptyCombo("Pathogen/Antibiotic", ["PATHOGEN", "ANTIBIOTIC"])
        );

        expect(values).toHaveLength(2);
        expect(blockingErrors.map(({ error, lines }) => ({ error, lines }))).toEqual(
            expect.arrayContaining([
                { error: expect.stringContaining('codes: "ECOLI,AMK"'), lines: [2] },
                { error: expect.stringContaining('codes: "KPNEUMO,AMK"'), lines: [5] },
                { error: expect.stringContaining("BLOOD,M,COMM,0-4"), lines: [2] },
                { error: expect.stringContaining("BLOOD,M,COMM,0-4"), lines: [5] },
            ])
        );
    });
});
