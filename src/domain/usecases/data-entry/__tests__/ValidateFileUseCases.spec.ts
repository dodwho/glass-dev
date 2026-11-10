import { Future } from "../../../entities/Future";
import { AMCDataRepository } from "../../../repositories/data-entry/AMCDataRepository";
import { AMCSubstanceDataRepository } from "../../../repositories/data-entry/AMCSubstanceDataRepository";
import { EGASPDataRepository } from "../../../repositories/data-entry/EGASPDataRepository";
import { RISDataRepository } from "../../../repositories/data-entry/RISDataRepository";
import { RISIndividualFungalDataRepository } from "../../../repositories/data-entry/RISIndividualFungalDataRepository";
import { SampleDataRepository } from "../../../repositories/data-entry/SampleDataRepository";
import { GlassModuleRepository } from "../../../repositories/GlassModuleRepository";
import { ValidatePrimaryFileUseCase } from "../ValidatePrimaryFileUseCase";
import { ValidateSampleFileUseCase } from "../ValidateSampleFileUseCase";
import { noDataRowsMessage } from "../utils/requireDataRows";

const file = new File([], "file.csv");
const noModules = {} as GlassModuleRepository;

function primaryUseCase(validation: { isValid: boolean; rows: number }) {
    const risDataRepository = {
        validate: () => Future.success({ ...validation, specimens: [] }),
    } as unknown as RISDataRepository;
    return new ValidatePrimaryFileUseCase(
        risDataRepository,
        {} as RISIndividualFungalDataRepository,
        {} as EGASPDataRepository,
        noModules,
        {} as AMCDataRepository
    );
}

function secondaryUseCase(validation: { isValid: boolean; rows: number }) {
    const sampleDataRepository = { validate: () => Future.success(validation) } as unknown as SampleDataRepository;
    return new ValidateSampleFileUseCase(sampleDataRepository, {} as AMCSubstanceDataRepository, noModules);
}

describe("validating a chosen file", () => {
    it("refuses a primary file whose columns are right but has no data rows", async () => {
        const result = primaryUseCase({ isValid: true, rows: 0 }).execute(file, "AMR").toPromise();

        await expect(result).rejects.toBe(noDataRowsMessage());
    });

    it("refuses a secondary (SAMPLE) file with no data rows", async () => {
        const result = secondaryUseCase({ isValid: true, rows: 0 }).execute(file, "AMR").toPromise();

        await expect(result).rejects.toBe(noDataRowsMessage());
    });

    it("accepts files with data, and leaves a wrong-column file to the format message", async () => {
        expect(await primaryUseCase({ isValid: true, rows: 5 }).execute(file, "AMR").toPromise()).toMatchObject({
            isValid: true,
            rows: 5,
        });
        expect(await secondaryUseCase({ isValid: false, rows: 0 }).execute(file, "AMR").toPromise()).toEqual({
            isValid: false,
            rows: 0,
        });
    });
});
