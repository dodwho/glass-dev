import { vi, type Mock } from "vitest";
import { D2Api } from "../../../types/d2-api";
import { GlassUploads } from "../../../domain/entities/GlassUploads";
import { GlassUploadsProgramRepository, uploadsDHIS2Ids } from "../GlassUploadsProgramRepository";
import { UploadsFormDataBuilder } from "../utils/builders/UploadsFormDataBuilder";

type PostedEvent = { event: string; dataValues: { dataElement: string; value: string | null }[] };

function response<T>(data: T) {
    return { getData: () => Promise.resolve(data), cancel: () => undefined };
}

function buildEvent(
    overrides: { event?: string; orgUnit?: string; deleted?: boolean; dataValues?: Record<string, string> } = {}
) {
    const values: Record<string, string> = {
        [uploadsDHIS2Ids.moduleId]: "IVnpk5xiXGG",
        [uploadsDHIS2Ids.status]: "UPLOADED",
        [uploadsDHIS2Ids.documentName]: "file.csv",
        [uploadsDHIS2Ids.period]: "2024",
        ...overrides.dataValues,
    };
    return {
        event: overrides.event ?? "event000001",
        orgUnit: overrides.orgUnit ?? "countryOu01",
        occurredAt: "2024-01-01",
        createdAt: "2024-02-01",
        createdBy: { username: "uploader.user" },
        deleted: overrides.deleted ?? false,
        dataValues: Object.entries(values).map(([dataElement, value]) => ({ dataElement, value })),
    };
}

/** `files` maps a summary file path to its content; a path that is not there answers with a server error. */
function buildRepository(events: ReturnType<typeof buildEvent>[], files: Record<string, unknown> = {}) {
    const post = vi.fn((_params: unknown, _body: { events: PostedEvent[] }) => response({ status: "OK" }));
    const get = vi.fn((_params: Record<string, unknown>) => response({ instances: events, page: 1, pageCount: 1 }));
    const fileGet = vi.fn((path: string) =>
        path in files
            ? response(files[path])
            : { getData: () => Promise.reject(new Error("HTTP 500")), cancel: () => undefined }
    );
    const api = {
        get: fileGet,
        tracker: {
            events: { getById: (id: string) => response(events.find(event => event.event === id)), get },
            post,
        },
    } as unknown as D2Api;

    return { repository: new GlassUploadsProgramRepository(api, {} as UploadsFormDataBuilder), post, get, fileGet };
}

const summaryPath = (event: string, dataElement: string) => `/tracker/events/${event}/dataValues/${dataElement}/file`;

function postedValues(post: Mock): Record<string, string | null> {
    const [, body] = post.mock.calls[0] as [unknown, { events: PostedEvent[] }];
    const event = body.events[0];
    return Object.fromEntries((event?.dataValues ?? []).map(dv => [dv.dataElement, dv.value]));
}

describe("GlassUploadsProgramRepository audit trail", () => {
    const request = { requestedBy: "admin.user", requestedAt: "2026-10-07T10:00:00.000Z", reason: "Wrong year" };

    it("writes who, when and why on the upload event and keeps its other values", async () => {
        const { repository, post } = buildRepository([buildEvent()]);

        await repository.requestDeletion("event000001", request).toPromise();

        expect(postedValues(post)).toMatchObject({
            [uploadsDHIS2Ids.deletionRequestedBy]: "admin.user",
            [uploadsDHIS2Ids.deletionRequestedAt]: "2026-10-07T10:00:00.000Z",
            [uploadsDHIS2Ids.deletionReason]: "Wrong year",
            [uploadsDHIS2Ids.status]: "UPLOADED",
            [uploadsDHIS2Ids.documentName]: "file.csv",
        });
    });

    it("withdraws a deletion request by sending null for its three values and keeping the others", async () => {
        const { repository, post } = buildRepository([
            buildEvent({
                dataValues: {
                    [uploadsDHIS2Ids.deletionRequestedBy]: "country.user",
                    [uploadsDHIS2Ids.deletionRequestedAt]: "2026-12-16T09:06:55.657Z",
                    [uploadsDHIS2Ids.deletionReason]: "Wrong file",
                },
            }),
        ]);

        await repository.withdrawDeletionRequest("event000001").toPromise();

        expect(postedValues(post)).toMatchObject({
            [uploadsDHIS2Ids.deletionRequestedBy]: null,
            [uploadsDHIS2Ids.deletionRequestedAt]: null,
            [uploadsDHIS2Ids.deletionReason]: null,
            [uploadsDHIS2Ids.status]: "UPLOADED",
            [uploadsDHIS2Ids.documentName]: "file.csv",
        });
    });

    it("reports an error when DHIS2 does not accept the withdrawal", async () => {
        const { repository, post } = buildRepository([buildEvent()]);
        post.mockReturnValue(response({ status: "ERROR", message: "refused" }));

        await expect(repository.withdrawDeletionRequest("event000001").toPromise()).rejects.toMatch(/refused/);
    });

    it("does not send the deletion data elements for an upload without a deletion request", async () => {
        const { repository, post } = buildRepository([buildEvent()]);

        await repository.setStatus("event000001", "IMPORTED").toPromise();

        const values = postedValues(post);
        expect(values[uploadsDHIS2Ids.status]).toBe("IMPORTED");
        const deletionIds: string[] = [
            uploadsDHIS2Ids.deletionRequestedBy,
            uploadsDHIS2Ids.deletionRequestedAt,
            uploadsDHIS2Ids.deletionReason,
        ];
        expect(Object.keys(values).filter(id => deletionIds.includes(id))).toEqual([]);
    });

    it("reads the uploader and the deletion request from the event", async () => {
        const event = buildEvent({
            dataValues: {
                [uploadsDHIS2Ids.deletionRequestedBy]: "admin.user",
                [uploadsDHIS2Ids.deletionRequestedAt]: "2026-10-07T10:00:00.000Z",
                [uploadsDHIS2Ids.deletionReason]: "Wrong year",
            },
        });
        const { repository } = buildRepository([event]);

        const upload: GlassUploads = await repository.getById("event000001").toPromise();

        expect(upload.uploadedBy).toBe("uploader.user");
        expect(upload.deletionRequest).toEqual(request);
    });

    it("lists only deleted uploads, asking DHIS2 for deleted events in a stable order", async () => {
        const { repository, get } = buildRepository([
            buildEvent({ event: "event000001", deleted: true }),
            buildEvent({ event: "event000002", deleted: false }),
        ]);

        const uploads = await repository.getDeletedUploadsByModuleOU("IVnpk5xiXGG", "countryOu01").toPromise();

        expect(uploads.map(upload => upload.id)).toEqual(["event000001"]);
        expect(get).toHaveBeenCalledWith(
            expect.objectContaining({
                includeDeleted: true,
                order: "createdAt:desc,event:asc",
                orgUnit: "countryOu01",
                filter: `${uploadsDHIS2Ids.moduleId}:eq:IVnpk5xiXGG`,
            })
        );
    });
});

describe("GlassUploadsProgramRepository without summary downloads", () => {
    const withSummaries = (event = "event000001") =>
        buildEvent({
            event,
            dataValues: { [uploadsDHIS2Ids.importSummary]: "file-1", [uploadsDHIS2Ids.asyncImportSummaries]: "file-2" },
        });

    it("a status change reads and writes the upload without any summary file call", async () => {
        const { repository, post, fileGet } = buildRepository([withSummaries()]);

        await repository.setStatus("event000001", "COMPLETED").toPromise();

        expect(fileGet).not.toHaveBeenCalled();
        expect(postedValues(post)[uploadsDHIS2Ids.status]).toBe("COMPLETED");
    });

    it("a status change still works when the summary files cannot be read", async () => {
        const { repository, post } = buildRepository([withSummaries()], {});

        await expect(repository.setStatus("event000001", "COMPLETED").toPromise()).resolves.toBeUndefined();

        expect(post).toHaveBeenCalledTimes(1);
    });

    it("does not touch the stored summaries when only the status changes", async () => {
        const { repository, post } = buildRepository([withSummaries()]);

        await repository.setStatus("event000001", "COMPLETED").toPromise();

        const values = postedValues(post);
        expect(values).not.toHaveProperty(uploadsDHIS2Ids.importSummary);
        expect(values).not.toHaveProperty(uploadsDHIS2Ids.asyncImportSummaries);
    });

    it("lists uploads without downloading summaries and marks the ones that have one", async () => {
        const { repository, fileGet } = buildRepository([
            withSummaries("event000001"),
            buildEvent({ event: "event000002" }),
        ]);

        const uploads = await repository
            .getUploadsByModuleOUPeriod({ moduleId: "IVnpk5xiXGG", orgUnit: "countryOu01", period: "2024" })
            .toPromise();

        expect(fileGet).not.toHaveBeenCalled();
        expect(uploads.map(upload => [upload.id, upload.hasImportSummary])).toEqual([
            ["event000001", true],
            ["event000002", false],
        ]);
        expect(uploads[0]?.importSummary).toBeUndefined();
    });

    it("every read of uploads (by id, by ids, by module, by submission) makes no summary call", async () => {
        const { repository, fileGet } = buildRepository([withSummaries()]);

        await repository.getById("event000001").toPromise();
        await repository.getByIds(["event000001"]).toPromise();
        await repository.getUploadsByModuleOU("IVnpk5xiXGG", "countryOu01").toPromise();
        await repository.getUploadsByDataSubmission("submission1").toPromise();
        await repository.getByDataSubmissionIds(["submission1"]).toPromise();
        await repository.getByCorrespondingRisUploadId("event000001", "countryOu01").toPromise();

        expect(fileGet).not.toHaveBeenCalled();
    });

    it("asks DHIS2 for the period and the modules in one request, so other modules' uploads are never read", async () => {
        const { repository, get } = buildRepository([buildEvent()]);

        await repository
            .getUploadsByModuleOUPeriod({
                moduleId: "IVnpk5xiXGG",
                orgUnit: "countryOu01",
                period: "2024",
                additionalFilters: { moduleIds: ["BVnik5xiXGJ", "IVnpk5xiXGG"], fileTypes: [] },
            })
            .toPromise();

        expect(get).toHaveBeenCalledWith(
            expect.objectContaining({
                filter: `${uploadsDHIS2Ids.period}:eq:2024,${uploadsDHIS2Ids.moduleId}:in:BVnik5xiXGJ;IVnpk5xiXGG`,
            })
        );
    });

    it("keeps filtering by file type in the app", async () => {
        const { repository } = buildRepository([
            buildEvent({ event: "event000001", dataValues: { [uploadsDHIS2Ids.documentFileType]: "RIS" } }),
            buildEvent({ event: "event000002", dataValues: { [uploadsDHIS2Ids.documentFileType]: "SAMPLE" } }),
        ]);

        const uploads = await repository
            .getUploadsByModuleOUPeriod({
                moduleId: "IVnpk5xiXGG",
                orgUnit: "countryOu01",
                period: "2024",
                additionalFilters: { moduleIds: [], fileTypes: ["SAMPLE"] },
            })
            .toPromise();

        expect(uploads.map(upload => upload.id)).toEqual(["event000002"]);
    });

    it("getImportSummaries reads both files of one upload", async () => {
        const importSummary = { nonBlockingErrors: [], blockingErrors: [{ error: "bad", count: 1, lines: [2] }] };
        const asyncImportSummaries = [{ status: "SUCCESS" }];
        const { repository, fileGet } = buildRepository([withSummaries()], {
            [summaryPath("event000001", uploadsDHIS2Ids.importSummary)]: importSummary,
            [summaryPath("event000001", uploadsDHIS2Ids.asyncImportSummaries)]: asyncImportSummaries,
        });

        const summaries = await repository.getImportSummaries("event000001").toPromise();

        expect(summaries).toEqual({ importSummary, asyncImportSummaries });
        expect(fileGet).toHaveBeenCalledTimes(2);
    });

    it("getImportSummaries reads only the file an upload has", async () => {
        const importSummary = { nonBlockingErrors: [], blockingErrors: [] };
        const event = buildEvent({ dataValues: { [uploadsDHIS2Ids.importSummary]: "file-1" } });
        const { repository, fileGet } = buildRepository([event], {
            [summaryPath("event000001", uploadsDHIS2Ids.importSummary)]: importSummary,
        });

        const summaries = await repository.getImportSummaries("event000001").toPromise();

        expect(summaries).toEqual({ importSummary, asyncImportSummaries: undefined });
        expect(fileGet).toHaveBeenCalledTimes(1);
    });

    it("getImportSummaries fails when a file cannot be read, so the import server never guesses", async () => {
        const { repository } = buildRepository([withSummaries()], {});
        const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

        await expect(repository.getImportSummaries("event000001").toPromise()).rejects.toBe("HTTP 500");

        consoleError.mockRestore();
    });
});

describe("GlassUploadsProgramRepository.getByCorrespondingRisUploadId", () => {
    const linked = (event: string, orgUnit: string, risUploadId = "risUpload01") =>
        buildEvent({ event, orgUnit, dataValues: { [uploadsDHIS2Ids.correspondingRisUploadId]: risUploadId } });

    it("asks DHIS2 for the RIS upload's own country only", async () => {
        const { repository, get } = buildRepository([]);

        await repository.getByCorrespondingRisUploadId("risUpload01", "countryOu01").toPromise();

        expect(get).toHaveBeenCalledWith(
            expect.objectContaining({
                orgUnit: "countryOu01",
                orgUnitMode: "SELECTED",
                filter: `${uploadsDHIS2Ids.correspondingRisUploadId}:eq:risUpload01`,
            })
        );
    });

    it("answers undefined, not an error, when no SAMPLE upload is linked to the RIS upload", async () => {
        const { repository } = buildRepository([]);

        await expect(
            repository.getByCorrespondingRisUploadId("risUpload01", "countryOu01").toPromise()
        ).resolves.toBeUndefined();
    });

    it("finds the one SAMPLE upload of the country", async () => {
        const { repository } = buildRepository([linked("sample000001", "countryOu01")]);

        const partner = await repository.getByCorrespondingRisUploadId("risUpload01", "countryOu01").toPromise();

        expect(partner?.id).toBe("sample000001");
    });

    it.each([
        ["foreign record first", ["impostor0001", "sample000001"]],
        ["foreign record last", ["sample000001", "impostor0001"]],
    ])("keeps the country's own SAMPLE upload when another country's record names the RIS (%s)", async (_, order) => {
        const events = Object.fromEntries([
            ["sample000001", linked("sample000001", "countryOu01")],
            ["impostor0001", linked("impostor0001", "otherCountry")],
        ]);
        const { repository } = buildRepository(order.map(id => events[id] as ReturnType<typeof buildEvent>));

        const partner = await repository.getByCorrespondingRisUploadId("risUpload01", "countryOu01").toPromise();

        expect(partner?.id).toBe("sample000001");
    });

    it("answers undefined when only another country's record names the RIS", async () => {
        const { repository } = buildRepository([linked("impostor0001", "otherCountry")]);

        await expect(
            repository.getByCorrespondingRisUploadId("risUpload01", "countryOu01").toPromise()
        ).resolves.toBeUndefined();
    });

    it("ignores records that do not name the RIS, in case DHIS2 ignored the filter", async () => {
        const { repository } = buildRepository([
            linked("sample000002", "countryOu01", "risUpload02"),
            linked("sample000001", "countryOu01"),
            buildEvent({ event: "unrelated001" }),
        ]);

        const partner = await repository.getByCorrespondingRisUploadId("risUpload01", "countryOu01").toPromise();

        expect(partner?.id).toBe("sample000001");
    });

    it.each([
        ["in this order", ["sample000001", "sample000002"]],
        ["in the reverse order", ["sample000002", "sample000001"]],
    ])("fails, choosing none, when two uploads of the country name the RIS (%s)", async (_, order) => {
        const { repository } = buildRepository(order.map(id => linked(id, "countryOu01")));

        const { data, error } = await repository.getByCorrespondingRisUploadId("risUpload01", "countryOu01").runAsync();

        expect(data).toBeUndefined();
        expect(error).toContain("ambiguous");
        expect(error).toContain("sample000001");
        expect(error).toContain("sample000002");
    });

    it("two same-country candidates still fail when a foreign one comes first", async () => {
        const { repository } = buildRepository([
            linked("impostor0001", "otherCountry"),
            linked("sample000001", "countryOu01"),
            linked("sample000002", "countryOu01"),
        ]);

        const { error } = await repository.getByCorrespondingRisUploadId("risUpload01", "countryOu01").runAsync();

        expect(error).toContain("ambiguous");
        expect(error).not.toContain("impostor0001");
    });

    it.each([
        ["RIS upload id", "", "countryOu01"],
        ["country", "risUpload01", ""],
    ])("does not search without a %s: an empty value would widen the search", async (_, risUploadId, orgUnit) => {
        const { repository, get } = buildRepository([linked("sample000001", "countryOu01")]);

        const { error } = await repository.getByCorrespondingRisUploadId(risUploadId, orgUnit).runAsync();

        expect(error).toBeDefined();
        expect(get).not.toHaveBeenCalled();
    });

    it("fails when DHIS2 cannot be read, so a failed read is never taken for no partner", async () => {
        const { repository, get } = buildRepository([]);
        get.mockReturnValueOnce({
            getData: () => Promise.reject(new Error("socket hang up")),
            cancel: () => undefined,
        } as never);

        const { error } = await repository.getByCorrespondingRisUploadId("risUpload01", "countryOu01").runAsync();

        expect(error).toBeDefined();
    });
});

describe("GlassUploadsProgramRepository.getByIdIncludingDeleted", () => {
    it("finds an upload whose event was soft-deleted, by asking for deleted events", async () => {
        const { repository, get } = buildRepository([buildEvent({ event: "deleted0001", deleted: true })]);

        const { data, error } = await repository.getByIdIncludingDeleted("deleted0001").runAsync();

        expect(error).toBeUndefined();
        expect(data?.id).toBe("deleted0001");
        expect(get).toHaveBeenCalledWith(expect.objectContaining({ event: "deleted0001", includeDeleted: true }));
    });

    it("answers undefined, not an error, when no event with that id exists at all", async () => {
        const { repository } = buildRepository([]);

        const { data, error } = await repository.getByIdIncludingDeleted("missing0001").runAsync();

        expect(error).toBeUndefined();
        expect(data).toBeUndefined();
    });
});
