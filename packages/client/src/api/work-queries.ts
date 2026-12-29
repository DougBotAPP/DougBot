import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { usagePauseRefetchMs } from "../lib/routine-view";
import { rowLookup } from "../lib/row-lookup";
import { movedInAgenda } from "../lib/team-agenda";
import type { AudienceChoice } from "../lib/who-sees";
import type { RealtimeConnection } from "../realtime/connection";
import { useApiChange, useApiMutation, useApiQuery, useFormChange, useRefreshOnSettled } from "./api-hooks";
import { routinesQuery } from "./boot-queries";
import type { ApiClient } from "./client";
import { useApi } from "./context";
import { dropIssueFromLists, isIssue, issueListsOf, previewIssues, previewPages, writeIssues } from "./issue-cache";
import { invalidate, keepWithin, keys } from "./keys";
import { applyIssueEvent, refreshBoardReads } from "./queries";
import type * as Api from "./types";

// ── Issues ───────────────────────────────────────────────────────────────────

/** `project`: only a project's tasks (its id), or `none` for the ones with no project. The server filters. */
export const useIssues = (orgId: string, q = "", project = "") =>
  useApiQuery(
    keys.issueList(orgId, q, project),
    (api) => api.issues.list(orgId, { ...(q && { q }), ...(project && { projectId: project }) }),
    {
      placeholderData: keepWithin(keys.org(orgId)),
      // While an agent works on a task its steps change without an event.
      refetchInterval: (query) =>
        query.state.data?.some((i) => i.work && i.work.state !== "stalled") ? 10_000 : false,
    },
  );

/**
 * The team's agenda on Home (owners and admins): every open, assigned task due from `from` (the person's today)
 * through `days`, and the late ones. Changes to tasks refresh it with the task list (same key root); asked again
 * every 5 minutes too, so a day that turns shows.
 */
export const useTeamAgenda = (orgId: string, from: string, days: number, enabled = true) => {
  const agenda = useApi().issues.agenda;
  return useQuery({
    enabled: enabled && !!agenda,
    queryKey: keys.teamAgenda(orgId, from, days),
    queryFn: () => (agenda ? agenda(orgId, { from, days }) : Promise.reject(new Error("no agenda"))),
    placeholderData: keepWithin(keys.org(orgId)),
    refetchInterval: 5 * 60_000,
  });
};

/**
 * Moves a task in its assignee's queue on the agenda (ADR doug-0022): at once on every agenda on screen, then the
 * server's order read back. A refusal puts the order back.
 */
export function useMoveInQueue(orgId: string) {
  const agenda = { queryKey: [...keys.issues(orgId), "agenda"] };
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: (move: Api.TaskQueueMove) =>
      api.issues.moveInQueue ? api.issues.moveInQueue(orgId, move) : Promise.reject(new Error("no queue")),
    onMutate: (move) =>
      previewPages<Api.TeamAgenda>(qc, [agenda], (page) => {
        const tasks = movedInAgenda(page.tasks, move);
        return tasks.some((task, i) => task !== page.tasks[i]) ? { ...page, tasks } : page;
      }),
    onError: (_e, _v, undo) => undo?.(),
    onSettled: () => qc.invalidateQueries(agenda),
  }));
}

export const useIssue = (orgId: string, number: number, enabled = true) =>
  useApiQuery(keys.issue(orgId, number), (api) => api.issues.get(orgId, number), {
    enabled,
    refetchInterval: (query) => (query.state.data?.work && query.state.data.work.state !== "stalled" ? 10_000 : false),
  });

/**
 * Where a task's conversation lives (ADR 0145): the one the task already carries, or, once `open`, the one the
 * server makes on first use. Null until then.
 */
export function useTaskConversation(orgId: string, issue: Pick<Api.Issue, "id" | "conversation">, open: boolean) {
  const made = useApiQuery(
    [...keys.issueActivity(orgId, issue.id), "conversation"],
    (api) => api.issues.conversation(orgId, issue.id),
    { enabled: open && !issue.conversation, staleTime: Infinity },
  );
  return issue.conversation ?? made.data ?? null;
}

export const useIssueActivity = (orgId: string, id: string | undefined) =>
  useApiQuery(keys.issueActivity(orgId, id ?? ""), (api) => api.issues.activity(orgId, id ?? ""), {
    enabled: Boolean(id),
  });

export const useIssueConsultations = (orgId: string, id: string | undefined) => {
  const api = useApi();
  return useQuery({
    queryKey: keys.issueConsultations(orgId, id ?? ""),
    queryFn: () => (api.issues.consultations ? api.issues.consultations(orgId, id ?? "") : Promise.resolve([])),
    enabled: Boolean(id && api.issues.consultations),
    refetchInterval: (q) => (q.state.data?.some((c) => c.status === "open") ? 10_000 : false),
  });
};

/**
 * A live event while a task is open: a comment or an event on it (`issue.comment`) goes into its activity once, and
 * an event also refreshes the task itself (status, assignee, a linked PR). `false`: not about this task.
 */
export function applyIssueActivityEvent(
  qc: QueryClient,
  orgId: string,
  issueId: string,
  event: { type: string },
): boolean {
  if (event.type !== "issue.comment" || !("issueId" in event) || !("activity" in event)) return false;
  const { issueId: id, activity } = event as Api.IssueActivityEvent;
  if (id !== issueId) return false;
  qc.setQueryData<Api.IssueActivity[]>(keys.issueActivity(orgId, issueId), (list) =>
    !list || list.some((a) => a.id === activity.id) ? undefined : [...list, activity],
  );
  if (activity.kind === "event")
    void qc.invalidateQueries({
      queryKey: [...keys.issues(orgId), "one"],
      predicate: (q) => !q.state.data || (q.state.data as Api.Issue).id === issueId,
    });
  return true;
}

/**
 * A task's activity live while it is open: comments and events come on the task's channel, or as org broadcasts
 * for a task with none. What was missed while the connection was down comes back on reconnect.
 */
export function useIssueLive(
  orgId: string,
  connection: RealtimeConnection | null,
  issue: { id: string; channelId: string | null } | undefined,
) {
  const qc = useQueryClient();
  const issueId = issue?.id;
  const channelId = issue?.channelId ?? null;
  useEffect(() => {
    if (!connection || !issueId) return;
    const take = (event: { type: string }) => {
      applyIssueEvent(qc, orgId, event);
      applyIssueActivityEvent(qc, orgId, issueId, event);
    };
    const offOrg = connection.onUserEvent(take);
    const offChannel = channelId ? connection.subscribe(channelId, take) : undefined;
    const offReconnect = connection.onReconnect(() => invalidate(qc, keys.issueActivity(orgId, issueId)));
    return () => {
      offOrg();
      offChannel?.();
      offReconnect();
    };
  }, [connection, orgId, qc, issueId, channelId]);
}

/**
 * "Criar tarefa" on a message (ADR doug-0018): the task holds the message's thread as its conversation. A thread that
 * already is a task's gives that task back. The board and the thread (its "Tarefa #N") refetch.
 */
export function useTaskFromMessage(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: (messageId: string) => api.issues.fromMessage(orgId, messageId),
    onSettled: () => invalidate(qc, keys.issues(orgId), keys.threads(orgId)),
  }));
}

export function useIssueAction(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: (
      action:
        | { type: "create"; input: Api.IssueInput }
        | {
            type: "update";
            id: string;
            patch: Api.IssuePatch;
            shown?: Partial<Api.Issue>;
            ranks?: ReadonlyMap<string, number>;
          }
        | { type: "delete"; id: string }
        | { type: "criterion"; id: string; criterionId: string; done: boolean }
        | { type: "comment"; id: string; text: string; attachmentIds?: string[] }
        | { type: "ask"; id: string; agentId: string }
        | { type: "audience"; id: string; audience: AudienceChoice },
    ): Promise<unknown> => {
      const { issues } = api;
      if (action.type === "create") return issues.create(orgId, action.input);
      if (action.type === "update") return issues.update(orgId, action.id, action.patch);
      if (action.type === "delete") return issues.delete(orgId, action.id);
      if (action.type === "criterion") return issues.setCriterion(orgId, action.id, action.criterionId, action.done);
      if (action.type === "comment") return issues.comment(orgId, action.id, action.text, action.attachmentIds);
      if (action.type === "ask") return issues.askAgent(orgId, action.id, action.agentId);
      return issues.setAudience(orgId, action.id, action.audience);
    },
    // A change to the task's own fields (status, priority, title, a date) shows on the open task at once, put back if
    // the server refuses: the chip waited for the answer and the refetch of every task query before it moved. A delete
    // is the same on the board: the card goes on the press, and a refused delete puts it back where it was.
    onMutate: async (action) => {
      if (action.type === "delete")
        return previewIssues(qc, orgId, "list", (row) => (row.id === action.id ? undefined : row));
      if (action.type === "update")
        return previewIssues(qc, orgId, action.shown ? "both" : "one", (row) => {
          if (row.id === action.id) return { ...patchedIssue(row, action.patch), ...action.shown };
          const boardRank = action.ranks?.get(row.id);
          return boardRank === undefined ? row : { ...row, boardRank };
        });
    },
    onError: (_e, _action, undo) => undo?.(),
    onSuccess: (data, action) => {
      if (action.type === "delete") dropIssueFromLists(qc, orgId, action.id);
      else if (isIssue(data)) writeIssues(qc, orgId, [data]);
    },
    onSettled: (_data, _error, action) => {
      refreshBoardReads(qc, orgId, true);
      // Changes to visibility or neighbouring ranks can affect rows outside this one response.
      if (action.type === "audience" || (action.type === "update" && action.patch.boardBeforeId !== undefined))
        void qc.invalidateQueries(issueListsOf(orgId));
      invalidate(qc, keys.calendar(orgId));
    },
  }));
}

/**
 * "Limpar" on stalled tasks, and its Desfazer (`cleared: false`): they leave the stalled ones on the press, in every
 * list and on the open task, and come back if the server refuses.
 */
export function useClearStalled(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: ({ ids, cleared }: { ids: string[]; cleared: boolean }) => api.issues.clearStalled(orgId, ids, cleared),
    onMutate: ({ ids, cleared }) => {
      const picked = new Set(ids);
      return previewIssues(qc, orgId, "both", (i) => {
        if (!picked.has(i.id) || i.work?.state !== "stalled" || !!i.work.cleared === cleared) return i;
        const { cleared: _was, ...work } = i.work;
        return { ...i, work: cleared ? { ...work, cleared } : work };
      });
    },
    onError: (_e, _v, undo) => undo?.(),
    onSuccess: (changed) => writeIssues(qc, orgId, changed),
    onSettled: () => refreshBoardReads(qc, orgId, true),
  }));
}

/**
 * A task with a patch's plain fields written in (a string, a number, a flag, or cleared), only those the task already
 * has in that shape: what changes the shape (assignees as ids, labels) waits for the server's answer. Files taken off
 * (`removeFiles`) leave its `artifacts` too.
 */
export function patchedIssue(issue: Api.Issue, patch: Api.IssuePatch): Api.Issue {
  const next: Record<string, unknown> = { ...issue };
  for (const [k, v] of Object.entries(patch)) {
    if (!(k in issue)) continue;
    const now = (issue as unknown as Record<string, unknown>)[k];
    const plain = (x: unknown) => x === null || ["string", "number", "boolean"].includes(typeof x);
    if (plain(v) && plain(now)) next[k] = v;
  }
  // A file taken off leaves the Anexos at once: the activity's line waits for the server.
  if (patch.removeFiles?.length) {
    const gone = new Set(patch.removeFiles);
    next.artifacts = issue.artifacts.filter((f) => !gone.has(f.id));
  }
  return next as unknown as Api.Issue;
}

type TaskStart = { issueId: string; agentId: string; assignees?: Api.Actor[] };
export async function startAgentOnTask(
  issues: Pick<ApiClient["issues"], "askAgent" | "update">,
  orgId: string,
  { issueId, agentId, assignees = [] }: TaskStart,
) {
  try {
    return await issues.askAgent(orgId, issueId, agentId);
  } catch (error) {
    const others = assignees.filter((a) => a.type !== "agent" || a.id !== agentId);
    try {
      await issues.update(orgId, issueId, { assignees: [{ type: "agent", id: agentId }, ...others] });
    } catch {
      /* The person needs the reason the agent could not start. */
    }
    throw error;
  }
}

/**
 * An agent picked for a task starts on it ("Pedir"). When it can't, the agent stays the task's, as the person picked
 * it (first among `assignees`, the ones the task has), and the call rejects with why: the caller says it with the
 * task's own words and offers to ask again, so it's silent here (no second toast).
 */
export function useStartAgentOnTask(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    meta: { silent: true },
    mutationFn: (input: TaskStart) => startAgentOnTask(api.issues, orgId, input),
    // The answer is the task with the agent on it: the board takes it at once, and reads no list for it.
    onSuccess: (data) => {
      if (isIssue(data)) writeIssues(qc, orgId, [data]);
    },
    onSettled: () => {
      refreshBoardReads(qc, orgId, true);
      invalidate(qc, keys.calendar(orgId));
    },
  }));
}

/** The board's columns; they live under the issues key, so any issue change refreshes them too. */
export const useIssueColumns = (orgId: string) =>
  useApiQuery(keys.issueColumns(orgId), (api) => api.issues.columns(orgId));

export function useIssueColumnAction(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: (
      action:
        | { type: "add"; name: string; stage: Api.IssueStatus; afterId?: string | null }
        | { type: "update"; columnId: string; name?: string; index?: number }
        | { type: "delete"; columnId: string; moveTo: string },
    ): Promise<Api.IssueColumn[]> => {
      switch (action.type) {
        case "add":
          return api.issues.addColumn(orgId, { name: action.name, stage: action.stage, afterId: action.afterId });
        case "update":
          return api.issues.updateColumn(orgId, action.columnId, { name: action.name, index: action.index });
        case "delete":
          return api.issues.deleteColumn(orgId, action.columnId, action.moveTo);
      }
    },
    onSuccess: (columns) => qc.setQueryData(keys.issueColumns(orgId), columns),
    // Deleting a column moves its tasks.
    onSettled: () => void qc.invalidateQueries({ queryKey: keys.issues(orgId) }),
  }));
}

/** The tasks' projects; they live under the issues key, so their counts follow every task change. */
export const useIssueProjects = (orgId: string) =>
  useApiQuery(keys.issueProjects(orgId), (api) => api.issues.projects(orgId));

export function useIssueProjectAction(orgId: string) {
  // The tasks carry their project's name and colour: they read again too.
  return useRefreshOnSettled(
    keys.issues(orgId),
    (
      api,
      action:
        | { type: "create"; name: string; color: string }
        | { type: "update"; projectId: string; name?: string; color?: string; archived?: boolean }
        | { type: "delete"; projectId: string },
    ): Promise<Api.IssueProjectRef | undefined> => {
      switch (action.type) {
        case "create":
          return api.issues.createProject(orgId, { name: action.name, color: action.color });
        case "update": {
          const { type: _type, projectId, ...patch } = action;
          return api.issues.updateProject(orgId, projectId, patch);
        }
        case "delete":
          return api.issues.deleteProject(orgId, action.projectId).then(() => undefined);
      }
    },
  );
}

// ── Routines ─────────────────────────────────────────────────────────────────

export const useRoutines = (orgId: string) => {
  const api = useApi();
  return useQuery({ ...routinesQuery(api, orgId), refetchInterval: (q) => usagePauseRefetchMs(q.state.data) });
};

const routineById = rowLookup<Api.Routine>((routine) => routine.id, "last");

export function useRoutineById(orgId: string, id: string) {
  const api = useApi();
  return useQuery({
    ...routinesQuery(api, orgId),
    select: (list) => routineById(list, id) ?? null,
  });
}

export const useRoutineRuns = (orgId: string, id: string | null) =>
  useApiQuery(keys.routineRuns(orgId, id ?? ""), (api) => api.routines.runs(orgId, id ?? ""), { enabled: Boolean(id) });

/** What thinks on one routine: its own AI, or its agent's (`docs/adr/doug-0085-routine-brain.md`). */
export const useRoutineBrain = (orgId: string, id: string | null, enabled = true) =>
  useApiQuery(keys.routineBrain(orgId, id ?? ""), (api) => api.routines.brain(orgId, id ?? ""), {
    enabled: Boolean(id) && enabled,
  });

/** Sets an AI of its own for a routine (`RoutineBrainInput`), or `null` to return to the agent's own AI. */
export function useSetRoutineBrain(orgId: string, id: string) {
  return useFormChange(
    (api, input: Api.RoutineBrainInput | null): Promise<Api.RoutineBrain> =>
      input === null ? api.routines.clearBrain(orgId, id) : api.routines.setBrain(orgId, id, input),
    (qc, next) => {
      qc.setQueryData(keys.routineBrain(orgId, id), next);
      void qc.invalidateQueries({ queryKey: keys.routines(orgId), exact: true });
    },
  );
}

/** A webhook routine's address and latest calls (ADR 0106), for who manages it. */
export const useRoutineHook = (orgId: string, id: string | null) =>
  useApiQuery(keys.routineHook(orgId, id ?? ""), (api) => api.routines.hook(orgId, id ?? ""), { enabled: Boolean(id) });

/** An MCP event routine's subscriptions (doug-0159), refreshed every 15 s while shown: whether each one listens. */
export const useRoutineMcpEvents = (orgId: string, id: string | null) =>
  useApiQuery(keys.routineMcpEvents(orgId, id ?? ""), (api) => api.routines.mcpEvents(orgId, id ?? ""), {
    enabled: Boolean(id),
    refetchInterval: 15_000,
  });

/** Add, change, remove or reconnect one of a routine's MCP event subscriptions. */
export function useRoutineMcpEventAction(orgId: string, id: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: async (
      action:
        | { kind: "add"; input: Api.McpEventSubscriptionInput }
        | { kind: "update"; subscriptionId: string; patch: Partial<Api.McpEventSubscriptionInput> }
        | { kind: "remove"; subscriptionId: string }
        | { kind: "reconnect"; subscriptionId: string },
    ): Promise<void> => {
      if (action.kind === "add") await api.routines.addMcpEvent(orgId, id, action.input);
      else if (action.kind === "update")
        await api.routines.updateMcpEvent(orgId, id, action.subscriptionId, action.patch);
      else if (action.kind === "remove") await api.routines.removeMcpEvent(orgId, id, action.subscriptionId);
      else await api.routines.reconnectMcpEvent(orgId, id, action.subscriptionId);
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: keys.routineMcpEvents(orgId, id) }),
  }));
}

/**
 * A new address, a new signing secret (its `secret` shown once) or none, and Testar ("Ligar e testar" on a routine
 * turned off, since a test needs it on).
 */
export function useRoutineHookAction(orgId: string, id: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: async (
      action: "address" | "secret" | "unsign" | "test" | "onAndTest",
    ): Promise<{ hook: Api.RoutineHook; secret?: string; runId?: string | null }> => {
      if (action === "address") return { hook: await api.routines.newHookAddress(orgId, id) };
      if (action === "secret") return api.routines.newHookSecret(orgId, id);
      if (action === "unsign") return { hook: await api.routines.removeHookSecret(orgId, id) };
      if (action === "onAndTest") await api.routines.setActive(orgId, id, true);
      return api.routines.testHook(orgId, id);
    },
    onSuccess: ({ hook }) => qc.setQueryData(keys.routineHook(orgId, id), hook),
    // The list carries the address too, and a test starts a run (both under the routines' key).
    onSettled: () => void qc.invalidateQueries({ queryKey: keys.routines(orgId) }),
  }));
}

/**
 * Whether GitHub's or Sentry's webhook works here (`null`: not asked). `waiting`: asked again every few seconds, while
 * Testar waits for its first call.
 */
export const useWebhookSetup = (orgId: string, provider: Api.WebhookProvider | null, waiting = false) => {
  const api = useApi();
  const qc = useQueryClient();
  return useQuery({
    queryKey: keys.webhookSetup(orgId, provider ?? ""),
    queryFn: async () => {
      const before = qc.getQueryData<Api.WebhookSetup>(keys.webhookSetup(orgId, provider ?? ""));
      const setup = await api.routines.webhookSetup(orgId, provider ?? "github");
      // Its first good call moves the routines waiting on it out of "needs webhook" on the same screen.
      if (before && !before.receivedAt && setup.receivedAt) {
        void qc.invalidateQueries({ queryKey: keys.routines(orgId), exact: true });
      }
      return setup;
    },
    enabled: provider !== null,
    refetchInterval: waiting ? 3000 : false,
    // The person is likely on GitHub's or Sentry's tab saving the webhook while Testar waits.
    refetchIntervalInBackground: waiting,
  });
};

/** Makes the webhook, pastes the service's secret or adds it to a GitHub repository; the routines' states follow. */
export function useWebhookSetupAction(orgId: string, provider: Api.WebhookProvider) {
  return useApiChange(
    (
      api,
      action: { type: "ensure" } | { type: "secret"; secret: string } | { type: "repo"; repo: string },
    ): Promise<Api.WebhookSetup> =>
      action.type === "ensure"
        ? api.routines.ensureWebhook(orgId, provider)
        : action.type === "secret"
          ? api.routines.setWebhookSecret(orgId, provider, action.secret)
          : api.routines.addWebhookToRepo(orgId, action.repo),
    (qc, setup) => {
      qc.setQueryData(keys.webhookSetup(orgId, provider), setup);
      if (setup.receivedAt) void qc.invalidateQueries({ queryKey: keys.routines(orgId), exact: true });
    },
  );
}

export const useScheduleParse = (
  orgId: string,
  phrase: string,
  enabled: boolean,
  timezone?: string,
  /** A single moment is an answer too (the one-off task's box). */
  allowOnce = false,
) => {
  const api = useApi();
  return useQuery({
    queryKey: ["org", orgId, "routines", "parse", phrase, timezone ?? "", allowOnce] as const,
    queryFn: () => api.routines.parseSchedule(orgId, phrase, timezone, allowOnce ? { allowOnce } : undefined),
    enabled,
    placeholderData: keepWithin(keys.org(orgId)),
    staleTime: Number.POSITIVE_INFINITY,
  });
};

/** `POST …/routines/parse-rule`: a phrase → rule (fills the picker). */
export const useRuleParse = (orgId: string, phrase: string, enabled: boolean, timezone?: string) =>
  useApiQuery(
    ["org", orgId, "routines", "parse-rule", phrase, timezone ?? ""] as const,
    (api) => api.routines.parseRule(orgId, phrase, timezone),
    { enabled, staleTime: Number.POSITIVE_INFINITY },
  );

/** `POST …/routines/describe-rule`: the picker's sentence and next runs. */
export const useRuleDescribe = (orgId: string, rule: Api.ApiRule | null) => {
  const api = useApi();
  const key = rule ? JSON.stringify(rule) : "";
  return useQuery({
    queryKey: ["org", orgId, "routines", "describe-rule", key] as const,
    queryFn: () => api.routines.describeRule(orgId, rule as Api.ApiRule),
    enabled: Boolean(rule),
    placeholderData: keepWithin(keys.org(orgId)),
    staleTime: Number.POSITIVE_INFINITY,
  });
};

export function useRoutineAction(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: async (
      action:
        | { type: "create"; input: Api.RoutineInput }
        | { type: "active"; id: string; active: boolean }
        | { type: "run"; id: string }
        | { type: "stop"; id: string }
        /** Continuar agora on a run paused near its plan's or budget's limit. */
        | { type: "continueUsage"; id: string }
        | { type: "update"; id: string; patch: Api.RoutinePatch }
        | { type: "delete"; id: string }
        | { type: "duplicate"; id: string; name?: string }
        /** "Assumir rotina": I become its creator, and it runs again. */
        | { type: "takeOver"; id: string }
        /** "Adicionar agente ao canal": the agent joins the channel it delivers to, and it runs again. */
        | { type: "addAgent"; id: string; agentId: string; channelId: string },
    ): Promise<unknown> => {
      if (action.type === "create") return api.routines.create(orgId, action.input);
      if (action.type === "update") return api.routines.update(orgId, action.id, action.patch);
      if (action.type === "delete") return api.routines.remove(orgId, action.id);
      if (action.type === "duplicate") return api.routines.duplicate(orgId, action.id, action.name);
      if (action.type === "active") return api.routines.setActive(orgId, action.id, action.active);
      if (action.type === "stop") return api.routines.stop(orgId, action.id);
      if (action.type === "continueUsage") return api.routines.continueUsage(orgId, action.id);
      if (action.type === "takeOver") {
        await api.routines.takeOver(orgId, action.id);
        return api.routines.setActive(orgId, action.id, true);
      }
      if (action.type === "addAgent") {
        await api.chat.addMember(orgId, action.channelId, { agentId: action.agentId });
        return api.routines.setActive(orgId, action.id, true);
      }
      return api.routines.runNow(orgId, action.id);
    },
    // A routine just made or changed is in the list at once, before it comes back: its page reads it from there.
    onSuccess: (saved, action) => {
      if (action.type !== "create" && action.type !== "update" && action.type !== "duplicate") return;
      const routine = saved as Api.Routine;
      qc.setQueryData<Api.Routine[]>(keys.routines(orgId), (list) =>
        list?.some((r) => r.id === routine.id)
          ? list.map((r) => (r.id === routine.id ? routine : r))
          : list && [...list, routine],
      );
    },
    onSettled: () => invalidate(qc, keys.routines(orgId), keys.calendar(orgId)),
  }));
}
