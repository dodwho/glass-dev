import { D2Api } from "../../types/d2-api";
import {
    dataSubmissionsProgramIds,
    findWrongStageDecisions,
    historyFromEvents,
    parseDataSubmissionKey,
    problemInEvents,
    StoredStageEvent,
} from "../../data/repositories/utils/dataSubmissionsProgram";
import { TRACKED_ENTITIES_PAGING_ORDER } from "../../data/repositories/utils/pagingOrder";
import { StatusHistoryType } from "../../domain/entities/GlassDataSubmission";
import { readAllPages, readWholeProgram } from "../../data/repositories/utils/wholeProgramRead";
import { apiToFuture } from "../../utils/futures";

const READ_PAGE_SIZE = 200;

export type StoredSubmission = { trackedEntity: string; history: StatusHistoryType[] };

/** A decision stored in a WHO stage that is not its module's: listed whole, never moved, deleted or counted. */
export type StrayDecision = { trackedEntity: string; key: string; event: string; stage: string };

/**
 * Every submission already in the program, by key, with its history read back from the events, the keys stored under more
 * than one tracked entity (two simultaneous creates can do that; only one of them is kept in the map), and EVERY decision
 * found in a WHO stage that is not its module's (the closed first stage, another module's, the stage reserved for EAR).
 * Those decisions are collected, not thrown on one at a time: the run stops on them with the whole list, and the history
 * of the submission stays as the events say it (they never count).
 */
export async function readProgram(
    api: D2Api,
    note: (line: string) => void = console.warn
): Promise<{ stored: Map<string, StoredSubmission>; seenTwice: string[]; strays: StrayDecision[] }> {
    const ids = dataSubmissionsProgramIds;
    const stored = new Map<string, StoredSubmission>();
    const seenTwice: string[] = [];
    const strays: StrayDecision[] = [];
    // `readWholeProgram` asks with ouMode=ALL and, if DHIS2 refuses it with its attribute rule (DEV, 409), once more
    // for the descendants of the root org units. Same entities, never a part.
    const instances = await readWholeProgram(
        api,
        scope =>
            readAllPages(
                page =>
                    apiToFuture(
                        api.tracker.trackedEntities.get({
                            program: ids.program,
                            ...scope,
                            fields: {
                                trackedEntity: true,
                                attributes: { attribute: true, value: true },
                                enrollments: {
                                    program: true,
                                    events: {
                                        event: true,
                                        programStage: true,
                                        occurredAt: true,
                                        status: true,
                                        dataValues: { dataElement: true, value: true },
                                    },
                                },
                            },
                            page,
                            pageSize: READ_PAGE_SIZE,
                            order: TRACKED_ENTITIES_PAGING_ORDER,
                        })
                    ).map(response => response.instances ?? []),
                READ_PAGE_SIZE
            ),
        note
    ).toPromise();
    instances.forEach(instance => {
        const key = instance.attributes?.find(attribute => attribute.attribute === ids.keyAttribute)?.value;
        const events = (instance.enrollments ?? [])
            .filter(enrollment => enrollment.program === ids.program)
            .flatMap(enrollment => (enrollment.events ?? []) as StoredStageEvent[]);
        if (!key || !instance.trackedEntity) return;
        const problem = problemInEvents(events);
        if (problem) throw new Error(`Submission ${instance.trackedEntity} (${key}) in the program: ${problem}`);
        const moduleId = parseDataSubmissionKey(String(key))?.module;
        findWrongStageDecisions(events, moduleId).forEach(event =>
            strays.push({
                trackedEntity: instance.trackedEntity as string,
                key: String(key),
                event: event.event ?? "(no uid)",
                stage: event.programStage ?? "(none)",
            })
        );
        if (stored.has(String(key))) seenTwice.push(String(key));
        else
            stored.set(String(key), {
                trackedEntity: instance.trackedEntity,
                history: historyFromEvents(events, moduleId),
            });
    });
    return { stored, seenTwice, strays };
}
