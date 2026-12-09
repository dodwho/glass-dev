import { Future } from "../../domain/entities/Future";
import { GlassDocumentsRepository } from "../../domain/repositories/GlassDocumentsRepository";
import { GlassUploadsRepository } from "../../domain/repositories/GlassUploadsRepository";

/**
 * Stand-ins for the documents and uploads repositories of a replay that stores nothing. The import saves its id list
 * before posting (saveIdListBeforeImport), so these answer like an upload with no list and keep nothing. Any call other
 * than the three the import makes throws, so an unexpected write cannot pass unnoticed.
 */
export function createReplayRecordStubs(): {
    documentsStub: GlassDocumentsRepository;
    uploadsStub: GlassUploadsRepository;
} {
    const withAnswers = <Answers extends object>(repository: string, answers: Answers): Answers =>
        new Proxy(answers, {
            get: (target, name) =>
                name in target
                    ? target[name as keyof Answers]
                    : () => {
                          throw new Error(`replay: unexpected ${repository} call ${String(name)}`);
                      },
        });
    const documentsStub = withAnswers("documents", {
        save: () => Future.success("replay-document"),
    });
    const uploadsStub = withAnswers("uploads", {
        getById: (id: string) => Future.success({ id }),
        setEventListFileId: () => Future.success(undefined),
    });
    return {
        documentsStub: documentsStub as unknown as GlassDocumentsRepository,
        uploadsStub: uploadsStub as unknown as GlassUploadsRepository,
    };
}
