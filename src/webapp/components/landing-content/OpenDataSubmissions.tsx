import React from "react";
import { Grid } from "@material-ui/core";
import { Alert } from "@material-ui/lab";
import i18n from "@eyeseetea/d2-ui-components/locales";
import { BLOCKED_SUBMISSION_TEXT } from "../../../domain/entities/GlassDataSubmission";
import { ModuleCard } from "../module-card/ModuleCard";
import { useOpenDataSubmissionsByOrgUnit } from "../../hooks/useOpenDataSubmissionsByOrgUnit";
import { ContentLoader } from "../content-loader/ContentLoader";

export const OpenDataSubmissions: React.FC = () => {
    const openDataSubmissions = useOpenDataSubmissionsByOrgUnit();

    return (
        <ContentLoader content={openDataSubmissions}>
            {openDataSubmissions.kind === "loaded" && (
                <>
                    {openDataSubmissions.data.blocked.map(blocked => (
                        <Grid item xs={12} key={blocked.id}>
                            <Alert severity="warning">
                                {`${blocked.moduleName} ${blocked.period}: ${BLOCKED_SUBMISSION_TEXT}. ${i18n.t(
                                    "Please contact the GLASS team and quote reference"
                                )} ${blocked.id}.`}
                            </Alert>
                        </Grid>
                    ))}
                    {openDataSubmissions.data.open.map(data => {
                        return (
                            data.dataSubmission &&
                            data.module && (
                                <Grid item xs={6} key={data.dataSubmission.id}>
                                    {data.module && (
                                        <ModuleCard period={data.dataSubmission.period} module={data.module} />
                                    )}
                                </Grid>
                            )
                        );
                    })}
                </>
            )}
        </ContentLoader>
    );
};
