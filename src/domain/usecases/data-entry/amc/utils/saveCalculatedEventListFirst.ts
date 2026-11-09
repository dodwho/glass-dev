import { FutureData } from "../../../../entities/Future";
import { Id, generateId } from "../../../../entities/Ref";
import { GlassDocumentsRepository } from "../../../../repositories/GlassDocumentsRepository";
import { GlassUploadsRepository } from "../../../../repositories/GlassUploadsRepository";

/**
 * Gives every calculated row its event id and saves the list of those ids on the upload BEFORE any calculated event is
 * posted. From then on the upload counts as calculated (hasCalculatedData), so a second calculation, whether a repeat
 * Continue while the first still runs or a retry after a chunk failed, is refused instead of storing the rows twice.
 * Deleting the upload skips listed ids that were never created.
 */
export function saveCalculatedEventListFirst<Row extends { eventId?: Id }>(params: {
    uploadId: Id;
    rows: Row[];
    moduleName: string;
    glassDocumentsRepository: GlassDocumentsRepository;
    glassUploadsRepository: GlassUploadsRepository;
}): FutureData<(Row & { eventId: Id })[]> {
    const { uploadId, rows, moduleName, glassDocumentsRepository, glassUploadsRepository } = params;
    const rowsWithIds = rows.map(row => ({ ...row, eventId: row.eventId ?? generateId() }));
    const eventListBlob = new Blob([JSON.stringify(rowsWithIds.map(({ eventId }) => eventId))], { type: "text/plain" });
    const calculatedEventListFile = new File([eventListBlob], `${uploadId}_calculatedEventListFileId`);

    return glassDocumentsRepository
        .save(calculatedEventListFile, moduleName)
        .flatMap(fileId => glassUploadsRepository.setCalculatedEventListFileId(uploadId, fileId))
        .map(() => rowsWithIds);
}
