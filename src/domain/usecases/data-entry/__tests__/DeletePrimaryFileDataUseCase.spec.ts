import { vi } from "vitest";
import { Future } from "../../../entities/Future";
import { GlassModule, GlassModuleName } from "../../../entities/GlassModule";
import { GlassUploads } from "../../../entities/GlassUploads";
import { DeletePrimaryFileDataUseCase, primaryDeleteReadsFile } from "../DeletePrimaryFileDataUseCase";

/*
 * The deletion server used to download every primary file first, so a file that could not be fetched failed (and,
 * after three attempts, gave up on) the deletion of an Individual, Fungal or AMC upload that never reads it.
 */

const mocks = vi.hoisted(() => ({
    deleteIndividualFungal: vi.fn(),
    deleteAmcProduct: vi.fn(),
    deleteRis: vi.fn(),
    deleteEgasp: vi.fn(),
}));

vi.mock("../amr-individual-fungal/DeleteRISIndividualFungalFile", () => ({
    DeleteRISIndividualFungalFile: class {
        delete = mocks.deleteIndividualFungal;
    },
}));
vi.mock("../amc/DeleteAMCProductLevelData", () => ({
    DeleteAMCProductLevelData: class {
        delete = mocks.deleteAmcProduct;
    },
}));
vi.mock("../amr/DeleteRISDataset", () => ({
    DeleteRISDataset: class {
        delete = mocks.deleteRis;
    },
}));
vi.mock("../egasp/DeleteEGASPDataset", () => ({
    DeleteEGASPDataset: class {
        delete = mocks.deleteEgasp;
    },
}));

const summary = { status: "SUCCESS" };
const upload = { id: "up1" } as GlassUploads;

const execute = (name: GlassModuleName, arrayBuffer: ArrayBuffer | undefined) =>
    new DeletePrimaryFileDataUseCase({} as never)
        .execute({ name, programs: [{ id: "prog1" }] } as unknown as GlassModule, upload, arrayBuffer, true)
        .toPromise();

describe("DeletePrimaryFileDataUseCase without the file", () => {
    beforeEach(() => {
        Object.values(mocks).forEach(mock => mock.mockReset().mockReturnValue(Future.success(summary)));
    });

    it("says which modules read the file", () => {
        expect(primaryDeleteReadsFile("AMR")).toBe(true);
        expect(primaryDeleteReadsFile("EGASP")).toBe(true);
        expect(primaryDeleteReadsFile("AMR - Individual")).toBe(false);
        expect(primaryDeleteReadsFile("AMR - Fungal")).toBe(false);
        expect(primaryDeleteReadsFile("AMC")).toBe(false);
    });

    it.each<GlassModuleName>(["AMR - Individual", "AMR - Fungal"])("deletes %s data with no file", async name => {
        await expect(execute(name, undefined)).resolves.toBe(summary);

        expect(mocks.deleteIndividualFungal).toHaveBeenCalledTimes(1);
    });

    it("deletes AMC product data with no file", async () => {
        await expect(execute("AMC", undefined)).resolves.toBe(summary);

        expect(mocks.deleteAmcProduct).toHaveBeenCalledTimes(1);
    });

    it.each<GlassModuleName>(["AMR", "EGASP"])("fails %s with no file instead of deleting from nothing", async name => {
        await expect(execute(name, undefined)).rejects.toMatch(/file of upload up1 is needed/);

        expect(mocks.deleteRis).not.toHaveBeenCalled();
        expect(mocks.deleteEgasp).not.toHaveBeenCalled();
    });

    it("still passes the file to AMR and EGASP", async () => {
        const file = new ArrayBuffer(8);

        await execute("AMR", file);
        await execute("EGASP", file);

        expect(mocks.deleteRis).toHaveBeenCalledWith(upload, file, undefined);
        expect(mocks.deleteEgasp).toHaveBeenCalledWith(file, upload, undefined);
    });
});
