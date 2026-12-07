import { FutureData } from "../../domain/entities/Future";
import { GlassUploads } from "../../domain/entities/GlassUploads";

/** The one upload read the readiness run uses: a fake in a spec, `GlassUploadsProgramRepository` in the command. */
export interface GlassUploadsRepositoryReader {
    getAllUploads(): FutureData<GlassUploads[]>;
}
