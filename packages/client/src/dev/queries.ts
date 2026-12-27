import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useApiQuery } from "../api/api-hooks";
import type { ApiClient } from "../api/client";
import { useApi } from "../api/context";
import { ApiError } from "../api/http";
import { keys } from "../api/keys";
import { pullSettling } from "./logic";
import type { DevBridge, DevBridgeOrcaAgent, DevBridgeSendMode, DevMergeMethod, DevPull, DevValueEdit } from "./types";

/**
 * The DEV area's reads and actions (docs/adr/doug-0217-dev-area.md). They are parts of their mission, so
 * `mission.updated` refreshes them: `code` the folder, `pull` the branch on GitHub.
 */

export const DEV_PARTS = { changes: "dev-changes", diff: "dev-diff", pull: "dev-pull", bridge: "dev-bridge" } as const;

/** How often an open mission is asked again: GitHub's webhooks and the computer's events come sooner where they can. */
const PULL_MOVING_MS = 10_000;
const PULL_STILL_MS = 60_000;
const FOLDER_BUSY_MS = 8_000;
const FOLDER_STILL_MS = 60_000;

const devOf = (api: ApiClient) => {
  if (!api.dev) throw new ApiError(404, "dev.off", "This server has no DEV area");
  return api.dev;
};

const part = (orgId: string, missionId: string, name: string) => keys.missionPart(orgId, missionId, name);

export const useDevChanges = (orgId: string, missionId: string | null | undefined, enabled = true) =>
  useApiQuery(part(orgId, missionId ?? "", DEV_PARTS.changes), (api) => devOf(api).changes(orgId, missionId ?? ""), {
    enabled: Boolean(missionId) && enabled,
    staleTime: 5_000,
    refetchInterval: (q) => (q.state.data?.busy ? FOLDER_BUSY_MS : FOLDER_STILL_MS),
  });

/** The whole patch. `stamp` is what the folder's files say now (`changesStamp`): it is read again only when it moved. */
export const useDevDiff = (orgId: string, missionId: string, stamp: string, enabled = true) => {
  const api = useApi();
  return useQuery({
    queryKey: [...part(orgId, missionId, DEV_PARTS.diff), stamp],
    queryFn: () => devOf(api).diff(orgId, missionId),
    enabled,
    staleTime: 5_000,
    placeholderData: (previous) => previous,
  });
};

export const useDevPull = (orgId: string, missionId: string | null | undefined, enabled = true) =>
  useApiQuery(part(orgId, missionId ?? "", DEV_PARTS.pull), (api) => devOf(api).pull(orgId, missionId ?? ""), {
    enabled: Boolean(missionId) && enabled,
    staleTime: 5_000,
    refetchInterval: (q) => (pullSettling(q.state.data) ? PULL_MOVING_MS : PULL_STILL_MS),
  });

export const useDevCheckLog = (orgId: string, missionId: string, checkId: string | null) =>
  useApiQuery(
    [...part(orgId, missionId, "dev-log"), checkId],
    (api) => devOf(api).checkLog(orgId, missionId, checkId ?? ""),
    { enabled: Boolean(checkId), staleTime: 30_000, retry: false },
  );

export const useDevIssues = (orgId: string, query: { agentId: string; repo: string; q: string }, enabled = true) => {
  const api = useApi();
  return useQuery({
    queryKey: [...keys.missions(orgId), "dev-issues", query.agentId, query.repo, query.q],
    queryFn: () => devOf(api).issues(orgId, query),
    enabled: Boolean(query.agentId && query.repo) && enabled,
    staleTime: 60_000,
    retry: false,
    placeholderData: (previous) => previous,
  });
};

/**
 * The projects in the folders of its computer allowed for an agent; `at`: the one that folder is in, with what no
 * commit has. Under the computers' key: a folder allowed there (`machine.updated`) shows at once.
 */
export const useDevProjects = (orgId: string, agentId: string | undefined, at?: string) => {
  const api = useApi();
  return useQuery({
    queryKey: [...keys.machines(orgId), "dev-projects", agentId ?? "", at ?? ""],
    queryFn: () => devOf(api).projects(orgId, { agentId: agentId ?? "", at }),
    enabled: Boolean(agentId),
    staleTime: 20_000,
    retry: false,
    refetchOnWindowFocus: true,
    // What can't be read is an option less in the list, never an error over the form.
    meta: { quiet: true },
  });
};

export const useDevComputerTools = (orgId: string, agentId: string | null | undefined, enabled = true) =>
  useApiQuery(
    [...keys.missions(orgId), "dev-computer-tools", agentId ?? ""],
    (api) => devOf(api).computerTools(orgId, agentId ?? ""),
    { enabled: Boolean(agentId) && enabled, staleTime: 30_000, retry: false },
  );

export const useDevBridge = (orgId: string, missionId: string | null | undefined, enabled = true) =>
  useApiQuery(part(orgId, missionId ?? "", DEV_PARTS.bridge), (api) => devOf(api).bridge(orgId, missionId ?? ""), {
    enabled: Boolean(missionId) && enabled,
    staleTime: 5_000,
    refetchInterval: (q) => (q.state.data?.activeWriter ? FOLDER_BUSY_MS : FOLDER_STILL_MS),
  });

export const useDevBridgeRead = (
  orgId: string,
  missionId: string,
  session: { tool: "t3" | "orca"; id: string } | null,
) =>
  useApiQuery(
    [...part(orgId, missionId, "dev-bridge-read"), session?.tool ?? "", session?.id ?? ""],
    (api) => devOf(api).readSession(orgId, missionId, session?.tool ?? "t3", session?.id ?? ""),
    { enabled: Boolean(session?.id), staleTime: 5_000, retry: false },
  );

export function useDevBridgeActions(orgId: string, missionId: string) {
  const api = useApi();
  const qc = useQueryClient();
  const meta = { silent: true };
  const settle = (bridge?: DevBridge) => {
    if (bridge) qc.setQueryData(part(orgId, missionId, DEV_PARTS.bridge), bridge);
    else void qc.invalidateQueries({ queryKey: part(orgId, missionId, DEV_PARTS.bridge) });
    folderMoved(qc, orgId, missionId);
  };
  return {
    connectOrca: useMutation({
      meta,
      mutationFn: () => devOf(api).connectOrca(orgId, missionId),
      onSuccess: settle,
      onError: () => settle(),
    }),
    activateOrca: useMutation({
      meta,
      mutationFn: () => devOf(api).activateOrca(orgId, missionId),
    }),
    activateT3: useMutation({
      meta,
      mutationFn: () => devOf(api).activateT3(orgId, missionId),
    }),
    startT3: useMutation({
      meta,
      mutationFn: (input: { prompt: string; title?: string; fromOrcaSessionId?: string; clientRequestId?: string }) =>
        devOf(api).startT3(orgId, missionId, input),
      onSuccess: settle,
      onError: () => settle(),
    }),
    startOrca: useMutation({
      meta,
      mutationFn: (input: { agent: DevBridgeOrcaAgent; prompt: string; model?: string }) =>
        devOf(api).startOrca(orgId, missionId, input),
      onSuccess: settle,
      onError: () => settle(),
    }),
    send: useMutation({
      meta,
      mutationFn: (input: {
        tool: "t3" | "orca";
        sessionId: string;
        message: string;
        mode?: DevBridgeSendMode;
        clientRequestId?: string;
      }) =>
        devOf(api).sendSession(orgId, missionId, input.tool, input.sessionId, {
          message: input.message,
          ...(input.mode ? { mode: input.mode } : {}),
          clientRequestId: input.clientRequestId,
        }),
      onSuccess: settle,
      onError: () => settle(),
    }),
    answerPending: useMutation({
      meta,
      mutationFn: (input: { sessionId: string; requestId: string; answer: string }) =>
        devOf(api).answerPending(orgId, missionId, input.sessionId, {
          requestId: input.requestId,
          answer: input.answer,
        }),
      onSuccess: settle,
      onError: () => settle(),
    }),
    stop: useMutation({
      meta,
      mutationFn: (input: { tool: "t3" | "orca"; sessionId: string }) =>
        devOf(api).stopSession(orgId, missionId, input.tool, input.sessionId),
      onSuccess: settle,
      onError: () => settle(),
    }),
    postSummary: useMutation({
      meta,
      mutationFn: (input: { tool: "t3" | "orca"; sessionId: string; note?: string }) =>
        devOf(api).postSessionSummary(orgId, missionId, input.tool, input.sessionId, input.note),
    }),
  };
}

/** The folder moved: its files and its patch, and the mission in the lists. */
function folderMoved(qc: QueryClient, orgId: string, missionId: string) {
  void qc.invalidateQueries({ queryKey: part(orgId, missionId, DEV_PARTS.changes) });
  void qc.invalidateQueries({ queryKey: part(orgId, missionId, DEV_PARTS.diff) });
}

function branchMoved(qc: QueryClient, orgId: string, missionId: string, pull?: DevPull) {
  if (pull) qc.setQueryData(part(orgId, missionId, DEV_PARTS.pull), pull);
  else void qc.invalidateQueries({ queryKey: part(orgId, missionId, DEV_PARTS.pull) });
  void qc.invalidateQueries({ queryKey: keys.mission(orgId, missionId) });
  void qc.invalidateQueries({ queryKey: [...keys.missions(orgId), "list"] });
}

/** What a person does from the DEV area. Whatever the answer, what it touched is read again: a refusal means it moved. */
export function useDevActions(orgId: string, missionId: string) {
  const api = useApi();
  const qc = useQueryClient();
  const meta = { silent: true };
  const folder = () => folderMoved(qc, orgId, missionId);
  const branch = (pull?: DevPull) => branchMoved(qc, orgId, missionId, pull);
  return {
    edit: useMutation({
      meta,
      mutationFn: (edit: DevValueEdit) => devOf(api).edit(orgId, missionId, edit),
      onSettled: folder,
    }),
    discard: useMutation({
      meta,
      mutationFn: (files: string[]) => devOf(api).discard(orgId, missionId, files),
      onSettled: folder,
    }),
    commit: useMutation({
      meta,
      mutationFn: (input: { message?: string; push?: boolean }) => devOf(api).commit(orgId, missionId, input),
      onSettled: () => {
        folder();
        branch();
      },
    }),
    land: useMutation({
      meta,
      mutationFn: () => devOf(api).land(orgId, missionId),
      onSettled: () => {
        folder();
        branch();
      },
    }),
    openPull: useMutation({
      meta,
      mutationFn: (input: { title?: string; draft?: boolean }) => devOf(api).openPull(orgId, missionId, input),
      onSuccess: branch,
      onError: () => branch(),
      onSettled: folder,
    }),
    merge: useMutation({
      meta,
      mutationFn: (input: { number: number; headSha: string; method: DevMergeMethod }) =>
        devOf(api).merge(orgId, missionId, input),
      onSuccess: branch,
      onError: () => branch(),
    }),
    update: useMutation({
      meta,
      mutationFn: (input: { number: number; headSha: string }) => devOf(api).update(orgId, missionId, input),
      onSuccess: branch,
      onError: () => branch(),
      onSettled: folder,
    }),
    rerun: useMutation({
      meta,
      mutationFn: (checkId: string) => devOf(api).rerun(orgId, missionId, checkId),
      onSuccess: branch,
      onError: () => branch(),
    }),
    fix: useMutation({
      meta,
      mutationFn: (checkId: string) => devOf(api).fix(orgId, missionId, checkId),
      onSettled: folder,
    }),
  };
}
