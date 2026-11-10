import React from "react";
import { act, render, screen } from "@testing-library/react";
import { Future } from "../../../domain/entities/Future";
import { GlassUploads } from "../../../domain/entities/GlassUploads";
import { CompositionRoot } from "../../../CompositionRoot";
import { AppContext, AppContextState } from "../../contexts/app-context";
import { CurrentModuleContext, defaultModuleContextState } from "../../contexts/current-module-context";
import { CurrentOrgUnitContext, defaultOrgUnitContextState } from "../../contexts/current-orgUnit-context";
import { GlassUploadsState, useGlassUploads } from "../useGlassUploads";
import { useDeletedGlassUploads } from "../useDeletedGlassUploads";
import { useGlassUploadsByModuleOUPeriod } from "../useGlassUploadsByModuleOUPeriod";

/*
 * Switching country while a list is loading: the slow answer for the previous country must not replace the list of
 * the current one (it would show country A's uploads, with live Delete buttons, under country B).
 */

type Request = { orgUnitId: string; answer: (ids: string[]) => void; cancelled: boolean };

/** A list request that stays open until the test answers it, and records whether it was cancelled. */
function openRequests() {
    const requests: Request[] = [];
    const fetchList = (_moduleId: string, orgUnitId: string) =>
        Future.fromComputation<string, GlassUploads[]>(resolve => {
            const request: Request = {
                orgUnitId,
                cancelled: false,
                answer: ids => resolve(ids.map(id => ({ id } as GlassUploads))),
            };
            requests.push(request);
            return () => {
                request.cancelled = true;
            };
        });
    const requestFor = (orgUnitId: string) => {
        const request = requests.find(r => r.orgUnitId === orgUnitId);
        if (!request) throw new Error(`no request for ${orgUnitId}`);
        return request;
    };
    return { fetchList, requestFor };
}

function show(state: GlassUploadsState): string {
    return state.kind === "loaded" ? state.data.map(upload => upload.id).join(",") : state.kind;
}

const hooks: { name: string; useList: (compositionRoot: CompositionRoot) => GlassUploadsState }[] = [
    { name: "useGlassUploads", useList: compositionRoot => useGlassUploads(compositionRoot) },
    { name: "useDeletedGlassUploads", useList: compositionRoot => useDeletedGlassUploads(compositionRoot) },
    { name: "useGlassUploadsByModuleOUPeriod", useList: () => useGlassUploadsByModuleOUPeriod("2024").uploads },
];

describe.each(hooks)("$name", ({ useList }) => {
    function renderFor(orgUnitId: string, fetchList: ReturnType<typeof openRequests>["fetchList"]) {
        const compositionRoot = {
            glassUploads: { getByModuleOU: fetchList, getDeletedByModuleOU: fetchList, getByModuleOUPeriod: fetchList },
        } as unknown as CompositionRoot;

        const Probe: React.FC = () => <div data-testid="list">{show(useList(compositionRoot))}</div>;
        const tree = (orgUnit: string) => (
            <AppContext.Provider value={{ compositionRoot } as unknown as AppContextState}>
                <CurrentModuleContext.Provider
                    value={{
                        ...defaultModuleContextState,
                        currentModuleAccess: { ...defaultModuleContextState.currentModuleAccess, moduleId: "module1" },
                    }}
                >
                    <CurrentOrgUnitContext.Provider
                        value={{
                            ...defaultOrgUnitContextState,
                            currentOrgUnitAccess: {
                                ...defaultOrgUnitContextState.currentOrgUnitAccess,
                                orgUnitId: orgUnit,
                            },
                        }}
                    >
                        <Probe />
                    </CurrentOrgUnitContext.Provider>
                </CurrentModuleContext.Provider>
            </AppContext.Provider>
        );
        const view = render(tree(orgUnitId));
        return { switchTo: (orgUnit: string) => view.rerender(tree(orgUnit)) };
    }

    it("shows the second country's list when the first country's answer arrives last", () => {
        const { fetchList, requestFor } = openRequests();
        const { switchTo } = renderFor("countryA", fetchList);

        switchTo("countryB");
        act(() => requestFor("countryB").answer(["upload-of-B"]));
        act(() => requestFor("countryA").answer(["upload-of-A"]));

        expect(screen.getByTestId("list").textContent).toBe("upload-of-B");
    });

    it("cancels the request of the country that was left", () => {
        const { fetchList, requestFor } = openRequests();
        const { switchTo } = renderFor("countryA", fetchList);

        switchTo("countryB");

        expect(requestFor("countryA").cancelled).toBe(true);
        expect(requestFor("countryB").cancelled).toBe(false);
    });
});
