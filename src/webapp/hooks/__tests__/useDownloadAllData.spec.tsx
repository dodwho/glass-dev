import React from "react";
import { vi } from "vitest";
import { act, render, waitFor } from "@testing-library/react";
import { Future, FutureData } from "../../../domain/entities/Future";
import { LineListDetails } from "../../../domain/entities/GlassModule";
import { CompositionRoot } from "../../../CompositionRoot";
import { AppContext, AppContextState } from "../../contexts/app-context";
import { CurrentModuleContext, defaultModuleContextState } from "../../contexts/current-module-context";
import { CurrentOrgUnitContext, defaultOrgUnitContextState } from "../../contexts/current-orgUnit-context";
import { downloadAllFileName, useDownloadAllData } from "../useDownloadAllData";

/* "Download all" (B-25): the file says which country and day it holds, and a failed download is shown, not hidden. */

const snackbar = vi.hoisted(() => ({ error: vi.fn(), info: vi.fn(), success: vi.fn(), warning: vi.fn() }));
vi.mock("@eyeseetea/d2-ui-components", () => ({ useSnackbar: () => snackbar }));

const spain = { orgUnitId: "EspaaaaaaaA", orgUnitCode: "ESP", orgUnitName: "Spain" };
const kosovo = { orgUnitId: "XkxaaaaaaaA", orgUnitCode: "XKX", orgUnitName: "Kosovo" };
const day = new Date(2026, 10, 21, 9, 30);

const amrLineList: LineListDetails = { id: "llAmr", name: "AMR line list", programId: "progAmr" };

type Downloads = {
    getDownloadButtonDetails: (moduleName: string) => FutureData<LineListDetails[]>;
    downloadAllData: (lineList: LineListDetails, orgUnitId: string) => FutureData<Blob>;
};

function renderHookWith(downloads: Downloads, country: typeof spain) {
    const compositionRoot = { downloads } as unknown as CompositionRoot;
    const result: { current?: ReturnType<typeof useDownloadAllData> } = {};
    const Probe: React.FC = () => {
        result.current = useDownloadAllData();
        return null;
    };
    const tree = (selected: typeof spain) => (
        <AppContext.Provider value={{ compositionRoot } as unknown as AppContextState}>
            <CurrentModuleContext.Provider value={defaultModuleContextState}>
                <CurrentOrgUnitContext.Provider
                    value={{
                        ...defaultOrgUnitContextState,
                        currentOrgUnitAccess: { ...defaultOrgUnitContextState.currentOrgUnitAccess, ...selected },
                    }}
                >
                    <Probe />
                </CurrentOrgUnitContext.Provider>
            </CurrentModuleContext.Provider>
        </AppContext.Provider>
    );
    const view = render(tree(country));
    return {
        hook: () => result.current as ReturnType<typeof useDownloadAllData>,
        selectCountry: (selected: typeof spain) => view.rerender(tree(selected)),
    };
}

let savedFiles: string[];

beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(day);
    vi.clearAllMocks();
    savedFiles = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
        savedFiles.push(this.download);
    });
    URL.createObjectURL = vi.fn(() => "blob:download");
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

const csvWithRows = () => new Blob(["Organisation unit,Ward\nSpain,W1\n"]);

describe("useDownloadAllData", () => {
    it("downloads the selected country only and names the file with its code and the day", async () => {
        const downloadAllData = vi.fn((_lineList: LineListDetails, _orgUnitId: string) =>
            Future.success<Blob, string>(csvWithRows())
        );
        const { hook } = renderHookWith(
            { getDownloadButtonDetails: () => Future.success([amrLineList]), downloadAllData },
            spain
        );

        act(() => hook().downloadAllData(amrLineList));

        expect(downloadAllData).toHaveBeenCalledWith(amrLineList, spain.orgUnitId);
        expect(savedFiles).toEqual(["AMR line list-ESP-2026-11-21.csv"]);
        await waitFor(() => expect(hook().downloadAllLoading).toBe(false));
        expect(snackbar.error).not.toHaveBeenCalled();
        expect(snackbar.info).not.toHaveBeenCalled();
    });

    it("keeps the country of the click when the user switches country while the file is prepared", () => {
        let answer: (file: Blob) => void = () => {};
        const downloadAllData = vi.fn(() =>
            Future.fromComputation<string, Blob>(resolve => {
                answer = resolve;
                return () => {};
            })
        );
        const { hook, selectCountry } = renderHookWith(
            { getDownloadButtonDetails: () => Future.success([amrLineList]), downloadAllData },
            spain
        );

        act(() => hook().downloadAllData(amrLineList));
        selectCountry(kosovo);
        act(() => answer(csvWithRows()));

        expect(downloadAllData).toHaveBeenCalledWith(amrLineList, spain.orgUnitId);
        expect(savedFiles).toEqual(["AMR line list-ESP-2026-11-21.csv"]);
    });

    it("shows a failed download and saves no file (partial or complete network failure)", () => {
        const { hook } = renderHookWith(
            {
                getDownloadButtonDetails: () => Future.success([amrLineList]),
                downloadAllData: () => Future.error("504 Gateway Timeout"),
            },
            spain
        );

        act(() => hook().downloadAllData(amrLineList));

        expect(savedFiles).toEqual([]);
        expect(snackbar.error).toHaveBeenCalledWith(expect.stringContaining("no file was saved"));
        expect(snackbar.error).toHaveBeenCalledWith(expect.stringContaining("504 Gateway Timeout"));
        expect(hook().downloadAllLoading).toBe(false);
    });

    it("shows that the download buttons could not be loaded", () => {
        const { hook } = renderHookWith(
            {
                getDownloadButtonDetails: () => Future.error("403 on line list"),
                downloadAllData: () => Future.success(csvWithRows()),
            },
            spain
        );

        expect(hook().moduleLineListings).toBeUndefined();
        expect(snackbar.error).toHaveBeenCalledWith(expect.stringContaining("403 on line list"));
    });

    it("saves a header-only file and says the country has no records", async () => {
        const { hook } = renderHookWith(
            {
                getDownloadButtonDetails: () => Future.success([amrLineList]),
                downloadAllData: () => Future.success(new Blob(["Organisation unit,Ward\r\n"])),
            },
            spain
        );

        act(() => hook().downloadAllData(amrLineList));

        expect(savedFiles).toEqual(["AMR line list-ESP-2026-11-21.csv"]);
        await waitFor(() => expect(snackbar.info).toHaveBeenCalledTimes(1));
        expect(snackbar.info.mock.calls[0]?.[0]).toContain("Spain");
        expect(snackbar.info.mock.calls[0]?.[0]).toContain("AMR line list");
        expect(snackbar.error).not.toHaveBeenCalled();
    });

    it("tells two line lists with the same name apart by their id", () => {
        const twin: LineListDetails = { ...amrLineList, id: "llAmr2" };
        const { hook } = renderHookWith(
            {
                getDownloadButtonDetails: () => Future.success([amrLineList, twin]),
                downloadAllData: () => Future.success(csvWithRows()),
            },
            spain
        );

        act(() => hook().downloadAllData(amrLineList));
        act(() => hook().downloadAllData(twin));

        expect(savedFiles).toEqual([
            "AMR line list-llAmr-ESP-2026-11-21.csv",
            "AMR line list-llAmr2-ESP-2026-11-21.csv",
        ]);
    });
});

describe("downloadAllFileName", () => {
    it.each([
        ["AMR line list", "AMR line list-ESP-2026-11-21.csv"],
        ["../../etc/passwd", "etc_passwd-ESP-2026-11-21.csv"],
        ['a<b>c:d"e|f?g*h\\i/j', "a_b_c_d_e_f_g_h_i_j-ESP-2026-11-21.csv"],
        ["tab\tand\nnew line", "tab and new line-ESP-2026-11-21.csv"],
        ["...hidden", "hidden-ESP-2026-11-21.csv"],
        ["Résistance  antimicrobienne", "Résistance antimicrobienne-ESP-2026-11-21.csv"],
        ["***", "line-list-ESP-2026-11-21.csv"],
        ["", "line-list-ESP-2026-11-21.csv"],
    ])("makes %j safe", (name, expected) => {
        expect(downloadAllFileName(name, spain, day)).toBe(expected);
    });

    it("cuts a very long line list name", () => {
        expect(downloadAllFileName("x".repeat(500), spain, day)).toBe(`${"x".repeat(80)}-ESP-2026-11-21.csv`);
    });

    it("uses the country code (Kosovo XKX), then the name, then the id", () => {
        expect(downloadAllFileName("L", kosovo, day)).toBe("L-XKX-2026-11-21.csv");
        expect(downloadAllFileName("L", { ...spain, orgUnitCode: "" }, day)).toBe("L-Spain-2026-11-21.csv");
        expect(downloadAllFileName("L", { ...spain, orgUnitCode: "", orgUnitName: "" }, day)).toBe(
            "L-EspaaaaaaaA-2026-11-21.csv"
        );
        expect(downloadAllFileName("L", { ...spain, orgUnitCode: "C/I*V" }, day)).toBe("L-C_I_V-2026-11-21.csv");
    });

    it("pads month and day", () => {
        expect(downloadAllFileName("L", spain, new Date(2027, 0, 5))).toBe("L-ESP-2027-01-05.csv");
    });
});
