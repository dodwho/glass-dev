import { Dispatch, SetStateAction, useCallback, useState } from "react";
import { useAppContext } from "../../contexts/app-context";
import { EffectFn, useCallbackEffect } from "../../hooks/use-callback-effect";
import { useCurrentModuleContext } from "../../contexts/current-module-context";
import { useCurrentOrgUnitContext } from "../../contexts/current-orgUnit-context";
import { useCurrentPeriodContext } from "../../contexts/current-period-context";
import { useCurrentDataSubmissionId } from "../../hooks/useCurrentDataSubmissionId";
import { Maybe } from "../../../utils/ts-utils";
import { Id } from "../../../domain/entities/Ref";
import { Future, FutureData } from "../../../domain/entities/Future";
import {
    REMOVE_REFUSED_UPLOAD_NOT_READ,
    refuseRemovalOfStartedImport,
} from "../../../domain/usecases/data-entry/utils/saveIdListBeforeImport";

const REMOVED_DURING_UPLOAD_REASON = "Removed by the uploader during upload";

export type UploadContentState = {
    errorMessage: string;
    isLoadingPrimary: boolean;
    setIsLoadingSecondary: Dispatch<SetStateAction<boolean>>;
    isLoadingSecondary: boolean;
    setIsLoadingPrimary: Dispatch<SetStateAction<boolean>>;
    primaryFile: File | null;
    setPrimaryFile: Dispatch<SetStateAction<File | null>>;
    secondaryFile: File | null;
    setSecondaryFile: (maybeFile: File | null) => void;
    hasSecondaryFile: boolean;
    setHasSecondaryFile: Dispatch<SetStateAction<boolean>>;
    removePrimaryFile: EffectFn<[event: React.MouseEvent<HTMLButtonElement, MouseEvent>]>;
    removeSecondaryFile: EffectFn<[event: React.MouseEvent<HTMLButtonElement, MouseEvent>]>;
    dataSubmissionId: string | undefined;
    isRunningCalculation: boolean;
    setIsRunningCalculation: Dispatch<SetStateAction<boolean>>;
    setPrimaryFileTotalRows: React.Dispatch<React.SetStateAction<Maybe<number>>>;
    primaryFileTotalRows: Maybe<number>;
    setSecondaryFileTotalRows: React.Dispatch<React.SetStateAction<Maybe<number>>>;
    secondaryFileTotalRows: Maybe<number>;
    primaryUploadId: Maybe<Id>;
    setPrimaryUploadId: (uploadId: Maybe<Id>) => void;
    secondaryUploadId: Maybe<Id>;
    setSecondaryUploadId: (uploadId: Maybe<Id>) => void;
};

/** The ids of the files this page stored, and the country, module and period they were stored for. */
type PageUploadIds = { key: string; primary?: Id; secondary?: Id };

export function useUploadContent(): UploadContentState {
    const { compositionRoot, currentUser } = useAppContext();
    const {
        currentModuleAccess: { moduleId, moduleName },
    } = useCurrentModuleContext();
    const {
        currentOrgUnitAccess: { orgUnitId },
    } = useCurrentOrgUnitContext();

    const { currentPeriod } = useCurrentPeriodContext();
    const dataSubmissionId = useCurrentDataSubmissionId(moduleId, moduleName, orgUnitId, currentPeriod);

    const [primaryFile, setPrimaryFile] = useState<File | null>(null);
    const [secondaryFile, setSecondaryFile] = useState<File | null>(null);
    const [hasSecondaryFile, setHasSecondaryFile] = useState<boolean>(false);
    const [errorMessage, setErrorMessage] = useState<string>("");
    const [isLoadingPrimary, setIsLoadingPrimary] = useState<boolean>(false);
    const [isLoadingSecondary, setIsLoadingSecondary] = useState<boolean>(false);
    const [isRunningCalculation, setIsRunningCalculation] = useState<boolean>(false);
    const [primaryFileTotalRows, setPrimaryFileTotalRows] = useState<number | undefined>(undefined);
    const [secondaryFileTotalRows, setSecondaryFileTotalRows] = useState<number | undefined>(undefined);

    // The upload ids live in this page, never in browser storage: every tab shares that storage, so an id read from it
    // may be another tab's upload. They are kept with the country, module and period they were stored for, so a
    // switch on the same page never acts on the earlier selection's upload.
    const uploadIdsKey = [orgUnitId, moduleId, currentPeriod].join("|");
    const [uploadIds, setUploadIds] = useState<PageUploadIds>({ key: uploadIdsKey });
    const pageUploadIds = uploadIds.key === uploadIdsKey ? uploadIds : undefined;
    const primaryUploadId = pageUploadIds?.primary;
    const secondaryUploadId = pageUploadIds?.secondary;

    const setUploadId = useCallback(
        (role: "primary" | "secondary", uploadId: Maybe<Id>) =>
            setUploadIds(previous => ({
                ...(previous.key === uploadIdsKey ? previous : { key: uploadIdsKey }),
                [role]: uploadId,
            })),
        [uploadIdsKey]
    );
    const setPrimaryUploadId = useCallback((uploadId: Maybe<Id>) => setUploadId("primary", uploadId), [setUploadId]);
    const setSecondaryUploadId = useCallback(
        (uploadId: Maybe<Id>) => setUploadId("secondary", uploadId),
        [setUploadId]
    );

    const onSetSecondaryFile = useCallback((maybeFile: File | null) => {
        setSecondaryFile(maybeFile);
        setHasSecondaryFile(maybeFile ? true : false);
    }, []);

    // Removing a file deletes its upload event and documents but no data, so an upload whose import was started (it
    // has an id list) is kept: the list is what a later delete in the list of uploads needs to find that data. The
    // upload is read first; if it cannot be read, nothing is deleted. Resolves with the refusal, or undefined once
    // removed. The audit trail is written before the deletion, as for any other deletion.
    const deleteUpload = useCallback(
        (uploadId: Id): FutureData<Maybe<string>> =>
            compositionRoot.glassUploads
                .getById(uploadId)
                .map(upload => refuseRemovalOfStartedImport(upload))
                .flatMapError(error =>
                    Future.success<Maybe<string>, string>(`${REMOVE_REFUSED_UPLOAD_NOT_READ} (${error})`)
                )
                .flatMap(refusal => {
                    if (refusal) return Future.success<Maybe<string>, string>(refusal);
                    return compositionRoot.glassUploads
                        .requestDeletion({
                            uploadIds: [uploadId],
                            requestedBy: currentUser.username,
                            reason: REMOVED_DURING_UPLOAD_REASON,
                        })
                        .flatMap(() => compositionRoot.glassDocuments.deleteByUploadId(uploadId))
                        .map((): Maybe<string> => undefined);
                }),
        [compositionRoot.glassDocuments, compositionRoot.glassUploads, currentUser.username]
    );

    const onRemovePrimaryFile = useCallback(
        (event: React.MouseEvent<HTMLButtonElement, MouseEvent>) => {
            event.preventDefault();
            // Cleared so the same refusal shows again on a second click (the message is shown when it changes).
            setErrorMessage("");
            setIsLoadingPrimary(true);
            if (primaryUploadId) {
                return deleteUpload(primaryUploadId).run(
                    refusal => {
                        setIsLoadingPrimary(false);
                        // Refused: the file, its upload and its id list stay as they are.
                        if (refusal) {
                            setErrorMessage(refusal);
                        } else {
                            setPrimaryUploadId(undefined);
                            setPrimaryFile(null);
                        }
                    },
                    errorMessage => {
                        setErrorMessage(errorMessage);
                        setPrimaryFile(null);
                        setIsLoadingPrimary(false);
                    }
                );
            } else {
                setPrimaryFile(null);
                setIsLoadingPrimary(false);
            }
        },
        [deleteUpload, primaryUploadId, setPrimaryUploadId]
    );

    const onRemoveSecondaryFile = useCallback(
        (event: React.MouseEvent<HTMLButtonElement, MouseEvent>) => {
            event.preventDefault();
            setErrorMessage("");
            setIsLoadingSecondary(true);
            if (secondaryUploadId) {
                return deleteUpload(secondaryUploadId).run(
                    refusal => {
                        setIsLoadingSecondary(false);
                        if (refusal) {
                            setErrorMessage(refusal);
                        } else {
                            setSecondaryUploadId(undefined);
                            onSetSecondaryFile(null);
                        }
                    },
                    errorMessage => {
                        setErrorMessage(errorMessage);
                        onSetSecondaryFile(null);
                        setIsLoadingSecondary(false);
                    }
                );
            } else {
                onSetSecondaryFile(null);
                setIsLoadingSecondary(false);
            }
        },
        [deleteUpload, onSetSecondaryFile, secondaryUploadId, setSecondaryUploadId]
    );

    const removePrimaryFile = useCallbackEffect(onRemovePrimaryFile);
    const removeSecondaryFile = useCallbackEffect(onRemoveSecondaryFile);

    return {
        errorMessage,
        isLoadingPrimary,
        setIsLoadingPrimary,
        isLoadingSecondary,
        setIsLoadingSecondary,
        primaryFile,
        setPrimaryFile,
        removePrimaryFile,
        secondaryFile,
        setSecondaryFile: onSetSecondaryFile,
        removeSecondaryFile,
        hasSecondaryFile,
        setHasSecondaryFile,
        dataSubmissionId,
        isRunningCalculation,
        setIsRunningCalculation,
        setPrimaryFileTotalRows,
        primaryFileTotalRows,
        setSecondaryFileTotalRows,
        secondaryFileTotalRows,
        primaryUploadId,
        setPrimaryUploadId,
        secondaryUploadId,
        setSecondaryUploadId,
    };
}
