import _ from "lodash";
import i18n from "../../../../locales";
import {
    CustomDataColumns,
    withLines,
} from "../../../entities/data-entry/amr-individual-fungal-external/RISIndividualFungalData";
import { ConsistencyError } from "../../../entities/data-entry/ImportSummary";
import { PATHOGEN_ANTIBIOTIC_MAP } from "../../../entities/GlassModule";

type SpecimenPathogenChekable = {
    line: number;
    SPECIMEN: string;
    PATHOGEN: string;
    ANTIBIOTIC: string;
};

function mapCustomDataColumnsToSpecimenPathogenAntibiotic(
    customDataColumns: CustomDataColumns[],
    lines: number[]
): SpecimenPathogenChekable[] {
    const getValue = (row: CustomDataColumns, key: keyof SpecimenPathogenChekable): string => {
        const element = row.find(el => el.key === key);
        if (element && typeof element.value === "string") {
            return element.value;
        }
        return "";
    };
    return withLines(customDataColumns, lines).map(({ item: row, line }) => ({
        line,
        SPECIMEN: getValue(row, "SPECIMEN"),
        PATHOGEN: getValue(row, "PATHOGEN"),
        ANTIBIOTIC: getValue(row, "ANTIBIOTIC"),
    }));
}

export function checkSpecimenPathogenFromDataColumns(
    dataColumns: CustomDataColumns[],
    specimenPathogenValidations: Record<string, PATHOGEN_ANTIBIOTIC_MAP[]>,
    lines: number[]
): ConsistencyError[] {
    const data = mapCustomDataColumnsToSpecimenPathogenAntibiotic(dataColumns, lines);
    return checkSpecimenPathogen(data, specimenPathogenValidations);
}

/**
 * Specimen -> pathogen -> allowed antibiotics, in Maps so that a file value such as "constructor" or "__proto__"
 * is only ever found when the module's list names it, never on Object.prototype. Built once per call, not per row.
 * Where several lists of a specimen hold the same pathogen, the first one wins.
 */
function indexAllowedAntibiotics(
    specimenPathogenValidations: Record<string, PATHOGEN_ANTIBIOTIC_MAP[]>
): Map<string, Map<string, string[]>> {
    const index = new Map<string, Map<string, string[]>>();
    for (const [specimen, pathogenMaps] of Object.entries(specimenPathogenValidations)) {
        const byPathogen = new Map<string, string[]>();
        for (const pathogenMap of pathogenMaps) {
            for (const [pathogen, antibiotics] of Object.entries(pathogenMap)) {
                if (antibiotics && !byPathogen.has(pathogen)) byPathogen.set(pathogen, antibiotics);
            }
        }
        index.set(specimen, byPathogen);
    }
    return index;
}

export function checkSpecimenPathogen(
    data: SpecimenPathogenChekable[],
    specimenPathogenValidations: Record<string, PATHOGEN_ANTIBIOTIC_MAP[]>
): ConsistencyError[] {
    const allowedAntibiotics = indexAllowedAntibiotics(specimenPathogenValidations);
    const errors = _(
        data.map(item => {
            const pathogenAntibiotics = allowedAntibiotics.get(item.SPECIMEN)?.get(item.PATHOGEN);

            if (!pathogenAntibiotics) {
                return {
                    error: i18n.t(
                        `The specimen, pathogen, antibiotic combination you have provided is not allowed. Specimen ${item.SPECIMEN}, Pathogen ${item.PATHOGEN}, Antibiotic ${item.ANTIBIOTIC}`
                    ),
                    line: item.line,
                };
            } else {
                if (!pathogenAntibiotics.includes(item.ANTIBIOTIC)) {
                    return {
                        error: i18n.t(
                            `The specimen, pathogen, antibiotic combination you have provided is not allowed. Specimen ${item.SPECIMEN}, Pathogen ${item.PATHOGEN}, Antibiotic ${item.ANTIBIOTIC}`
                        ),
                        line: item.line,
                    };
                }
            }
        })
    )
        .omitBy(_.isNil)
        .groupBy(error => error?.error)
        .mapValues(value => value.map(el => el?.line || 0))
        .value();

    return Object.keys(errors).map(error => ({
        error: error,
        count: errors[error]?.length || 0,
        lines: errors[error] || [],
    }));
}
