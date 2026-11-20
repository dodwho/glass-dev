import _ from "lodash";
import { Future, FutureData } from "../../../entities/Future";
import { ConsistencyError } from "../../../entities/data-entry/ImportSummary";
import { ValidationResult } from "../../../entities/program-rules/EventEffectTypes";
import {
    ATCChangesData,
    GlassAtcVersionData,
    LAST_ATC_CODE_LEVEL,
    getATCChanges,
    getAtcCodeByLevel,
    getNewAtcCodeRecursively,
} from "../../../entities/GlassAtcVersionData";
import { AMCProductDataRepository } from "../../../repositories/data-entry/AMCProductDataRepository";
import { Country } from "../../../entities/Country";
import { GlassATCRepository } from "../../../repositories/GlassATCRepository";
import i18n from "../../../../locales";
import { TrackerTrackedEntity } from "../../../entities/TrackedEntityInstance";
import {
    AMR_GLASS_AMC_TEA_ATC,
    AMR_GLASS_AMC_TEA_COMBINATION,
    AMR_GLASS_AMC_TEA_MANUFACTURER_COUNTRY,
    AMR_GLASS_AMC_TEA_PRODUCT_ID,
    AMR_GLASS_AMC_TEA_ROUTE_ADMIN,
    AMR_GLASS_AMC_TEA_SALT,
} from "../../../entities/data-entry/amc/amcProgramIds";

/*const atcLevel4WithOralROA1 = "A07AA";
const atcLevel4WithOralOrRectalROA2 = "P01AB";
const atcLevel4WithParenteralROA3 = "J01XD";
const atcLevel4WithParenteralROA4 = "J01XA";
const atcCodeWithSaltHippAndMand = "J01XX05";
const atcCodeWithRoaOAndSaltDefault = "J01FA01";*/
const CODE_PRODUCT_NOT_HAVE_ATC = "Z99ZZ99";
const COMB_CODE_PRODUCT_NOT_HAVE_ATC = "Z99ZZ99_99";

/** A product's line in the file: validateTEIsAndEvents gives each TEI its line as a temporary id. */
const fileLine = (tei: TrackerTrackedEntity) => (tei.trackedEntity ? parseInt(tei.trackedEntity) : -1);

export class CustomValidationsAMCProductData {
    constructor(private atcRepository: GlassATCRepository, private amcProductRepository: AMCProductDataRepository) {}
    public getValidatedEvents(
        teis: TrackerTrackedEntity[],
        orgUnitId: string,
        orgUnitName: string,
        period: string,
        allCountries: Country[]
    ): FutureData<ValidationResult> {
        return this.atcRepository.getCurrentAtcVersion().flatMap(atcVersion => {
            return this.amcProductRepository
                .getTrackedEntityProductIdsByOUAndPeriod(orgUnitId, period)
                .flatMap(existingProductIds => {
                    const duplicateProductIdsErrors = this.checkUniqueProductIds(teis, existingProductIds);
                    const attributeLevelErrors = this.checkTEIAttributeValidations(
                        teis,
                        orgUnitId,
                        orgUnitName,
                        period,
                        atcVersion,
                        allCountries
                    );

                    const dateErrors = this.checkSameEnrollmentDate(teis);
                    const results: ValidationResult = {
                        teis: teis,
                        blockingErrors: [...duplicateProductIdsErrors, ...attributeLevelErrors, ...dateErrors],
                        nonBlockingErrors: [],
                    };

                    return Future.success(results);
                });
        });
    }

    /**
     * AMC product rows are unique by Product ID within the country and year of the upload (rule added in 8f0075ee;
     * the recalculation also finds a product's events by this id).
     *
     * Comparison: leading and trailing spaces are ignored; case is NOT folded ("P1" and "p1" stay distinct products),
     * because nothing in the AMC rules says they are the same.
     * Output is deterministic: all "twice in the file" errors first, then all "already stored" errors, each ordered
     * by the first file line of the id; `lines` are ascending file lines. A stored id that is not in the file is not
     * reported, and neither are duplicates among the stored records themselves.
     * Any error refuses the whole file: nothing of it is imported (ImportAMCProductLevelData).
     *
     * Limit: `existingProductIds` is read before the import and the import is a separate call, and DHIS2 offers no
     * unique constraint or lock across the two. Two uploads that validate at the same time can both pass and both be
     * imported. This check lowers the risk; it does not make uniqueness atomic. The upload-level rule (one upload per
     * country and year) has the same limit.
     */
    private checkUniqueProductIds(teis: TrackerTrackedEntity[], existingProductIds: string[]): ConsistencyError[] {
        const key = (productId: string | undefined) => (productId ?? "").trim();

        //1. Product ids of tracked entities in file, with their file line.
        const fileRows = _(teis)
            .map(tei => {
                const productId = tei.attributes?.find(attr => attr.attribute === AMR_GLASS_AMC_TEA_PRODUCT_ID);
                return productId ? { line: fileLine(tei), productId: key(productId.value) } : undefined;
            })
            .compact()
            .sortBy("line")
            .value();
        const rowsById = _(fileRows)
            .groupBy("productId")
            .values()
            .sortBy(rows => rows[0]?.line)
            .value();

        //2. Product ids already stored for this country and year.
        const stored = new Set(existingProductIds.map(key));

        const repeatedInFile = rowsById
            .filter(rows => rows.length > 1)
            .map(rows => ({
                error: i18n.t(`Product ID "${rows[0]?.productId}" appears more than once in the file`, {
                    nsSeparator: false,
                }),
                lines: rows.map(row => row.line),
                count: rows.length,
            }));

        const alreadyStored = rowsById
            .filter(rows => stored.has(rows[0]?.productId ?? ""))
            .map(rows => ({
                error: i18n.t(
                    `Product ID "${rows[0]?.productId}" is already stored for this country and year. Delete the earlier upload first, or remove these rows from the file`,
                    { nsSeparator: false }
                ),
                lines: rows.map(row => row.line),
                count: rows.length,
            }));

        return [...repeatedInFile, ...alreadyStored];
    }

    private checkTEIAttributeValidations(
        teis: TrackerTrackedEntity[],
        countryId: string,
        countryName: string,
        period: string,
        atcVersion: GlassAtcVersionData,
        allCountries: Country[]
    ): ConsistencyError[] {
        const errors = _(
            teis.map(tei => {
                const curErrors = [];
                // enrolledAt string format is "2023-01-01T00:00"
                // A blank date is an error: it used to count as today, so it passed for the current year.
                const enrolledAt = tei.enrollments?.[0]?.enrolledAt;
                const eventYear = enrolledAt ? new Date(enrolledAt).getFullYear().toString() : "";

                const atcCode = tei.attributes?.find(attr => attr.attribute === AMR_GLASS_AMC_TEA_ATC)?.value;
                const combinationCode = tei.attributes?.find(
                    attr => attr.attribute === AMR_GLASS_AMC_TEA_COMBINATION
                )?.value;
                const roa = tei.attributes?.find(attr => attr.attribute === AMR_GLASS_AMC_TEA_ROUTE_ADMIN)?.value;
                const salt = tei.attributes?.find(attr => attr.attribute === AMR_GLASS_AMC_TEA_SALT)?.value;
                const manufacturerCountryId = tei.attributes?.find(
                    attr => attr.attribute === AMR_GLASS_AMC_TEA_MANUFACTURER_COUNTRY
                )?.value;

                if (tei.orgUnit !== countryId) {
                    curErrors.push({
                        error: i18n.t(
                            `Selected Country is incorrect: Selected country : ${countryName}, country in file: ${tei.orgUnit}`
                        ),
                        line: fileLine(tei),
                    });
                }
                if (eventYear !== period) {
                    curErrors.push({
                        error: i18n.t(
                            `Event date is incorrect: Selected period : ${period}, date in file: ${
                                tei.enrollments?.[0]?.enrolledAt.split("T")[0]
                            }`
                        ),
                        line: fileLine(tei),
                    });
                }
                if (atcCode) {
                    const atcData = atcVersion.atcs;
                    const validATCCode =
                        atcCode === CODE_PRODUCT_NOT_HAVE_ATC
                            ? atcCode
                            : atcData.find(data => data.CODE === atcCode && data.LEVEL === LAST_ATC_CODE_LEVEL)?.CODE;

                    if (!validATCCode) {
                        const atcChanges: ATCChangesData[] = getATCChanges(atcVersion.changes);
                        const maybeNewATCCode = getNewAtcCodeRecursively({
                            oldAtcCode: atcCode,
                            atcChanges: atcChanges,
                            currentAtcs: atcData,
                        });

                        if (!maybeNewATCCode) {
                            curErrors.push({
                                error: i18n.t(
                                    `ATC code specified in the file is not a valid level 5 ATC code : ${atcCode}`
                                ),
                                line: fileLine(tei),
                            });
                        }
                    } else {
                        const atcCodeByLevel = getAtcCodeByLevel(atcData, atcCode);
                        // ATC route/salt validation is intentionally disabled for this import flow.
                        // Keeping this branch empty prevents J01XA/J01XD-based ROA errors from being emitted.
                    }
                }
                const combinationData = atcVersion.combinations;
                const validCombinationCode = combinationData.find(data => data.COMB_CODE === combinationCode);

                if (combinationCode) {
                    if (!validCombinationCode && combinationCode !== COMB_CODE_PRODUCT_NOT_HAVE_ATC) {
                        curErrors.push({
                            error: i18n.t(
                                `Combination code specified in the file is not a valid combination code : ${combinationCode}`
                            ),
                            line: fileLine(tei),
                        });
                    }
                }

                if (roa && validCombinationCode && combinationCode !== COMB_CODE_PRODUCT_NOT_HAVE_ATC) {
                    if (roa !== validCombinationCode.ROA) {
                        curErrors.push({
                            error: i18n.t(
                                `Route of Administration specified in the file : ${roa} is not valid for given combination code : ${combinationCode}. 
                                \n It should be ${validCombinationCode.ROA}`
                            ),
                            line: fileLine(tei),
                        });
                    }
                }

                /* const productManufacturerCountry = allCountries.find(country => country.id === manufacturerCountryId);

                if (manufacturerCountryId && !productManufacturerCountry) {
                    curErrors.push({
                        error: i18n.t(`Manufacturer country code is incorrect: ${manufacturerCountryId}`),
                        line: fileLine(tei),
                    });
                }*/

                return curErrors;
            })
        )
            .flatMap()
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

    private checkSameEnrollmentDate(teis: TrackerTrackedEntity[]): ConsistencyError[] {
        const dateGroups = _(teis).groupBy("enrollments[0].enrolledAt").keys().value();
        if (dateGroups.length > 1) {
            return [
                {
                    error: "All TEI instances in the file should have the same enrollment date ",
                    count: teis.length,
                },
            ];
        } else return [];
    }
}
