import { FileRows } from "../../../entities/data-entry/amr-individual-fungal-external/RISIndividualFungalData";
import { ConsistencyError, mergeConsistencyErrors } from "../../../entities/data-entry/ImportSummary";
import { FutureData } from "../../../entities/Future";
import { PATHOGEN_ANTIBIOTIC_MAP } from "../../../entities/GlassModule";
import { Id } from "../../../entities/Ref";
import { Maybe } from "../../../../utils/ts-utils";
import { checkFieldCount } from "../utils/checkFieldCount";
import { checkSpecimenPathogenFromDataColumns } from "../utils/checkSpecimenPathogen";
import { checkFungalPathogenAntifungal } from "./checkFungalPathogenAntifungal";
import { checkValuesAgainstProgramMetadata, ProgramFieldMetadata } from "./checkValuesAgainstProgramMetadata";
import { runCustomValidations } from "./common";
import { AMR_FUNGAL_PROGRAM_STAGE_ID } from "../../../entities/GlassMetadataReferences";

export { AMR_FUNGAL_PROGRAM_STAGE_ID };

export type RISIndividualFungalValidationContext = {
    countryCode: string;
    period: string;
    programStageId: Id;
    programMetadata: { programAttributes: ProgramFieldMetadata[]; programStageDataElements: ProgramFieldMetadata[] };
    specimenPathogen: Maybe<Record<string, PATHOGEN_ANTIBIOTIC_MAP[]>>;
};

/**
 * Every check a RIS individual/fungal file must pass before any of it is sent to DHIS2. Used by both the
 * in-browser upload and the async upload server so a file gets the same result whichever way it is imported.
 * Each row is checked on its own, so a file can be validated in chunks; `lines[i]` is the file line of `rows[i]`.
 */
export function validateRISIndividualFungalRows(
    { rows, lines, malformedLines }: FileRows,
    context: RISIndividualFungalValidationContext
): FutureData<ConsistencyError[]> {
    const { countryCode, period, programStageId, programMetadata, specimenPathogen } = context;

    return runCustomValidations(rows, countryCode, period, lines).map(customValidation =>
        mergeConsistencyErrors(
            checkFieldCount(malformedLines),
            customValidation.blockingErrors,
            checkValuesAgainstProgramMetadata(
                rows,
                [...programMetadata.programAttributes, ...programMetadata.programStageDataElements],
                lines
            ),
            specimenPathogen ? checkSpecimenPathogenFromDataColumns(rows, specimenPathogen, lines) : [],
            programStageId === AMR_FUNGAL_PROGRAM_STAGE_ID ? checkFungalPathogenAntifungal(rows, lines) : []
        )
    );
}
