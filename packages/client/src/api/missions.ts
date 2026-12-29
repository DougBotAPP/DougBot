import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { threadViews } from "../lib/live-query-client";
import { useApi } from "./context";
import { ApiError } from "./http";
import { invalidate, keepWithin, keys, patchLoaded } from "./keys";
import type {
  BrainKind,
  CommandApproval,
  MachineTask,
  Mission,
  MissionControl,
  MissionCreateInput,
  MissionExecutor,
  MissionListQuery,
  MissionParticipantRole,
  RoutineBrainInput,
} from "./types";

/**
 * React Query hooks for missions (ADR 0029). `mission.updated` and
 * `machine.task` keep them live (realtime/context.tsx); every write puts the
 * fresh mission in the cache and refreshes the lists and the thread.
 */

/** A mission view came back: the one, its thread's, and every list. */
export function cacheMission(qc: QueryClient, orgId: string, mission: Mission) {
  qc.setQueryData(keys.mission(orgId, mission.id), mission);
  qc.setQueryData(keys.threadMission(orgId, mission.threadId), mission);
  void qc.invalidateQueries({ queryKey: [...keys.missions(orgId), "list"] });
  void qc.invalidateQueries(threadViews(orgId));
}

import { useApiMutation, useApiQuery, useFormChange } from "./api-hooks";
import type { ApiClient } from "./client";
import { MISSIONS_WAITING_COUNT } from "./mission-keys";

export { MISSIONS_WAITING_COUNT };

/** The Missões tab (server filters) and the sidebar's count (`counts.waitingYou`): open missions by default. */
export function useMissionList(orgId: string, query: MissionListQuery = { status: "open" }, enabled = true) {
  return useApiQuery(keys.missionList(orgId, JSON.stringify(query)), (api) => api.missions.list(orgId, query), {
    enabled,
    staleTime: 15_000,
    placeholderData: keepWithin(keys.org(orgId)),
  });
}

/** Read on every opening so a computer just connected makes its agent eligible immediately. */
export function useEligibleAgents(orgId: string, enabled = true) {
  return useApiQuery([...keys.missions(orgId), "eligible"], (api) => api.missions.eligibleAgents(orgId), {
    enabled,
    staleTime: 0,
  });
}

/** "Ver saída": the last lines of a task (from the computer when it is online). */
export function useTaskOutput(orgId: string, taskId: string, enabled: boolean) {
  return useApiQuery(
    [...keys.missions(orgId), "output", taskId],
    (api) => api.missions.taskOutput(orgId, taskId, 100),
    { enabled, staleTime: 5_000 },
  );
}

export function useMission(orgId: string, missionId: string | null | undefined) {
  return useApiQuery(keys.mission(orgId, missionId ?? ""), (api) => api.missions.get(orgId, missionId ?? ""), {
    enabled: Boolean(missionId),
    staleTime: 15_000,
  });
}

/** The mission of a thread: null when it has none (`mission.not_found`), no error. */
export function useThreadMission(orgId: string, threadId: string | null | undefined, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.threadMission(orgId, threadId ?? ""),
    queryFn: async (): Promise<Mission | null> => {
      try {
        return await api.missions.ofThread(orgId, threadId ?? "");
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      }
    },
    enabled: Boolean(threadId) && enabled,
    staleTime: 15_000,
  });
}

/** The thread's background tasks (one row per session), newest first. */
export function useThreadTasks(orgId: string, threadId: string | null | undefined, enabled = true) {
  return useApiQuery(
    keys.threadTasks(orgId, threadId ?? ""),
    (api) => api.missions.threadTasks(orgId, threadId ?? ""),
    { enabled: Boolean(threadId) && enabled, staleTime: 30_000 },
  );
}

/** A `machine.task` event: replace that task in the thread's list. */
export function cacheTask(qc: QueryClient, orgId: string, task: MachineTask) {
  const { threadId, missionId } = task;
  if (threadId)
    patchLoaded<MachineTask[]>(qc, keys.threadTasks(orgId, threadId), (old) => [
      task,
      ...old.filter((x) => x.id !== task.id),
    ]);
  if (missionId) {
    invalidate(qc, keys.mission(orgId, missionId));
    if (threadId) invalidate(qc, keys.threadMission(orgId, threadId));
  }
}

function missionPart<T>(
  name: string,
  read: (missions: ApiClient["missions"], orgId: string, id: string) => Promise<T>,
) {
  return function usePart(orgId: string, missionId: string | null | undefined, enabled = true) {
    const id = missionId ?? "";
    return useApiQuery(keys.missionPart(orgId, id, name), (api) => read(api.missions, orgId, id), {
      enabled: !!id && enabled,
      staleTime: 15_000,
    });
  };
}

export const useMissionDecisions = missionPart("decisions", (api, org, id) => api.decisions(org, id));
export const useMissionCommands = missionPart("commands", (api, org, id) => api.commands(org, id));
export const useMissionDeliveries = missionPart("deliveries", (api, org, id) => api.deliveries(org, id));
export const useMissionReviews = missionPart("reviews", (api, org, id) => api.reviews(org, id));
export const useMissionFiles = missionPart("files", (api, org, id) => api.files(org, id));
export const useMissionPlan = missionPart("plan", (api, org, id) => api.plan(org, id));
export const useMissionParticipants = missionPart("participants", (api, org, id) => api.participants(org, id));
export const useMissionJoinRequests = missionPart("joinRequests", (api, org, id) => api.joinRequests(org, id));
export const useMissionSettings = missionPart("settings", (api, org, id) => api.settings(org, id));
export const useMissionBrain = missionPart("brain", (api, org, id) => api.brain(org, id));

/** "Pedir para participar". */
export function useRequestJoin(orgId: string, missionId: string) {
  return useFormChange(
    (api) => api.missions.requestJoin(orgId, missionId),
    (qc) => refreshMission(qc, orgId, missionId, ["joinRequests"]),
  );
}

/** Aceitar (with a role) or Recusar a request to join. */
export function useDecideJoin(orgId: string, missionId: string) {
  return useFormChange(
    (
      api,
      {
        userId,
        outcome,
        role,
      }: {
        userId: string;
        outcome: "accept" | "decline";
        role?: MissionParticipantRole;
      },
    ) => api.missions.decideJoin(orgId, missionId, userId, outcome, role),
    (qc) => refreshMission(qc, orgId, missionId, ["joinRequests", "participants"]),
  );
}

/** Refetch what a mission change touches (one part, or all of them). */
export function refreshMission(qc: QueryClient, orgId: string, missionId: string, parts?: string[], threadId?: string) {
  const root = keys.missions(orgId);
  invalidate(
    qc,
    keys.mission(orgId, missionId),
    threadId === undefined ? [...root, "thread"] : keys.threadMission(orgId, threadId),
    [...root, "list"],
    ...(parts?.map((p) => keys.missionPart(orgId, missionId, p)) ?? [[...root, "part", missionId]]),
  );
}

export function useCreateMission(orgId: string) {
  return useFormChange(
    (api, input: MissionCreateInput) => api.missions.create(orgId, input),
    (qc, mission) => cacheMission(qc, orgId, mission),
  );
}

/** "Quem programa": every AI the lead can program with, and the one that would (does, on `missionId`). */
export function useMissionAi(orgId: string, agentId: string, missionId?: string, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.missionAi(orgId, agentId, missionId),
    queryFn: () => api.missions.ai(orgId, agentId, missionId),
    enabled: enabled && Boolean(agentId),
    // Another lead's AIs take a moment: the last ones stay on screen, never an empty field.
    placeholderData: (previous, query) =>
      query?.queryKey[1] === orgId && previous?.agentId === agentId ? previous : undefined,
  });
}

/** "Quem programa", before Start (the owner's): an executor, or any AI. */
export function useSetMissionExecutor(orgId: string) {
  return useFormChange(
    (api, { missionId, ...who }: { missionId: string } & ({ executor: MissionExecutor } | { ai: RoutineBrainInput })) =>
      api.missions.setExecutor(orgId, missionId, who),
    (qc, mission) => {
      cacheMission(qc, orgId, mission);
      invalidate(
        qc,
        keys.missionAi(orgId, mission.agentId, mission.id),
        keys.missionPart(orgId, mission.id, "brain"),
        keys.threadTasks(orgId, mission.threadId),
      );
    },
  );
}

/** Autonomia (and Revogar on an automatic approval: back to always). The mission shows the new value at once. */
export function useSetCommandApproval(orgId: string, missionId: string) {
  return useFormChange(
    (api, commandApproval: CommandApproval) => api.missions.setCommandApproval(orgId, missionId, commandApproval),
    (qc, out) => {
      patchMission(qc, orgId, missionId, { commandApproval: out.commandApproval });
      refreshMission(qc, orgId, missionId, ["settings"]);
    },
  );
}

/** A field changed: the cached mission (by id and by thread) shows it before the refetch. */
function patchMission(qc: QueryClient, orgId: string, missionId: string, patch: Partial<Mission>) {
  const one = qc.getQueryData<Mission>(keys.mission(orgId, missionId));
  if (one) qc.setQueryData(keys.mission(orgId, missionId), { ...one, ...patch });
  for (const [key, value] of qc.getQueriesData<Mission | null>({ queryKey: [...keys.missions(orgId), "thread"] })) {
    if (value && value.id === missionId) qc.setQueryData(key, { ...value, ...patch });
  }
}

/** The model of who does the work (any time while open); the brain only before Start. */
export function useSetMissionBrain(orgId: string, missionId: string) {
  return useFormChange(
    (api, input: { brain?: BrainKind | null; model?: string | null }) => api.missions.setBrain(orgId, missionId, input),
    (qc, brain) => qc.setQueryData(keys.missionPart(orgId, missionId, "brain"), brain),
  );
}

/** The × in "O que já foi liberado". */
export function useRemoveCommandRule(orgId: string, missionId: string) {
  return useFormChange(
    (api, ruleId: string) => api.missions.removeCommandRule(orgId, missionId, ruleId),
    (qc) => refreshMission(qc, orgId, missionId, ["settings", "commands"]),
  );
}

/** "Retomar sozinho quando ele voltar". */
export function useSetResumeTasks(orgId: string, missionId: string) {
  return useFormChange(
    (api, resumeTasks: boolean) => api.missions.setResumeTasks(orgId, missionId, resumeTasks),
    (qc, mission) => cacheMission(qc, orgId, mission),
  );
}

/** "Usar como padrão" for the agent's next missions. */
export function useSetAgentMissionDefault(orgId: string, missionId: string, agentId: string) {
  return useFormChange(
    (api, commandApproval: CommandApproval) => api.missions.setAgentDefault(orgId, agentId, commandApproval),
    (qc) => {
      invalidate(qc, keys.missionPart(orgId, missionId, "settings"), [...keys.missions(orgId), "eligible"]);
    },
  );
}

/** Começar, Pausar, Retomar, Parar. Errors are the caller's to say (translated by code). */
export function useMissionControl(orgId: string) {
  return useFormChange(
    (api, { missionId, action }: { missionId: string; action: MissionControl }) =>
      api.missions.control(orgId, missionId, action),
    (qc, mission) => {
      cacheMission(qc, orgId, mission);
      void qc.invalidateQueries({ queryKey: keys.threadTasks(orgId, mission.threadId) });
    },
  );
}

export function useCloseMission(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    mutationFn: ({
      missionId,
      ...input
    }: {
      missionId: string;
      outcome: "done" | "canceled";
      saveToWiki?: boolean;
      note?: string;
      /** Canceling: "Apagar tudo" (else the branch stays). */
      deleteBranch?: boolean;
    }) => api.missions.close(orgId, missionId, input),
    onSuccess: (mission) => {
      cacheMission(qc, orgId, mission);
      void qc.invalidateQueries({ queryKey: keys.threadInfo(orgId, mission.threadId) });
    },
  }));
}

/** "Tentar de novo": prepare the mission's copy of the project again after it failed (ADR 0044). */
export function useRetryMissionWorktree(orgId: string, missionId: string) {
  return useFormChange(
    (api) => api.missions.retryWorktree(orgId, missionId),
    (qc, mission) => {
      cacheMission(qc, orgId, mission);
      void qc.invalidateQueries({ queryKey: keys.threadTasks(orgId, mission.threadId) });
    },
  );
}

/** Decide, review, suggestions, approve provisional: one mutation that refreshes the mission after. */
export function useMissionAct<I, O>(orgId: string, missionId: string, run: (input: I) => Promise<O>) {
  const qc = useQueryClient();
  return useMutation({
    meta: { silent: true },
    mutationFn: run,
    onSuccess: () => refreshMission(qc, orgId, missionId),
  });
}
