import React from "react";
import { palette } from "../../pages/app/themes/dhis2.theme";
import { UploadStatusTone } from "./uploadStatusTone";

const toneColours: Record<UploadStatusTone, string> = {
    info: palette.primary.main,
    positive: palette.status.positive,
    warning: palette.status.warning,
    negative: palette.error.main,
    neutral: palette.text.secondary,
};

export interface UploadStatusChipProps {
    tone: UploadStatusTone;
    title?: string;
    children: React.ReactNode;
}

/**
 * Colour is added around the status words, never in place of them: the text stays in the theme's text colour on a pale
 * tint of the tone, so its contrast does not depend on the tone.
 */
export const UploadStatusChip: React.FC<UploadStatusChipProps> = ({ tone, title, children }) => (
    <span
        title={title}
        data-tone={tone}
        style={{
            display: "inline-block",
            padding: "1px 8px",
            borderRadius: 12,
            border: `1px solid ${toneColours[tone]}`,
            backgroundColor: `${toneColours[tone]}26`,
            color: palette.text.primary,
        }}
    >
        {children}
    </span>
);
