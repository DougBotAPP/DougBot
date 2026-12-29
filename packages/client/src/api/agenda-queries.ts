import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef } from "react";
import { agendaRange, withDone, withMoves } from "../lib/agenda";
import { useApi } from "./context";
import { keys } from "./keys";
import type { Agenda, AgendaMove, AgendaTask, AgendaTaskInput } from "./types";

/** How long the first read of a connected calendar is waited for before my days are asked for again. */
const SYNCING_MS = 2_500;

/** My days from today: meetings and tasks (docs/adr/doug-0222-agenda.md). */
export function useAgenda(orgId: string, now: Date, enabled = true) {
  const api = useApi();
  const range = agendaRange(now);
  return useQuery({
    queryKey: keys.agendaFrom(orgId, range.from),
    queryFn: () => api.agenda.get(orgId, range),
    enabled,
    placeholderData: (prev) => prev,
    refetchInterval: (q) => (q.state.data?.calendar.syncing ? SYNCING_MS : false),
  });
}

/** The link of a call on a calendar I connected, asked for while its button shows: a press opens it at once. */
export function useMeetingLink(orgId: string, eventId: string | null) {
  const api = useApi();
  return useQuery({
    queryKey: ["org", orgId, "meeting-link", eventId] as const,
    queryFn: () => api.agenda.link(orgId, eventId as string),
    enabled: eventId !== null,
    staleTime: Number.POSITIVE_INFINITY,
    retry: 1,
  }).data?.url;
}

const MUTATION = (orgId: string) => ["agenda", orgId] as const;

/** Writes the change into every agenda on screen, before the server's answer. */
async function writeNow(qc: QueryClient, orgId: string, change: (data: Agenda) => Agenda) {
  await qc.cancelQueries({ queryKey: keys.agenda(orgId) });
  qc.setQueriesData<Agenda>({ queryKey: keys.agenda(orgId) }, (data) => data && change(data));
}

/** Invalidates only the issue queries affected by an agenda mutation, sparing columns, projects, consultations, and unrelated tasks. */
export function invalidateAgendaIssues(qc: QueryClient, orgId: string, touchedIds?: ReadonlySet<string> | null) {
  void qc.invalidateQueries({
    queryKey: keys.issues(orgId),
    predicate: (q) => {
      const part = q.queryKey[3];
      if (part === "list" || part === "unread" || part === "agenda") return true;
      if (part !== "one" || !touchedIds || touchedIds.size === 0) return false;
      const cachedId = (q.state.data as { id?: string } | undefined)?.id;
      return cachedId === undefined || touchedIds.has(cachedId);
    },
  });
}

/**
 * What the Agenda changes. Every one shows at once; the server's days are read again only after the last of a burst,
 * so an answer to the first never puts back what the second just moved. A refusal reads them again too, which undoes it.
 */
export function useAgendaActions(orgId: string) {
  const api = useApi();
  const qc = useQueryClient();
  const mutationKey = MUTATION(orgId);
  const pendingIds = useRef(new Set<string>());
  const settled = (touched?: readonly string[]) => {
    if (touched) {
      for (const id of touched) pendingIds.current.add(id);
    }
    if (qc.isMutating({ mutationKey }) > 1) return;
    const ids = pendingIds.current.size > 0 ? new Set(pendingIds.current) : null;
    pendingIds.current.clear();
    void qc.invalidateQueries({ queryKey: keys.calendar(orgId) });
    invalidateAgendaIssues(qc, orgId, ids);
  };
  const plan = useMutation({
    mutationKey,
    mutationFn: (moves: AgendaMove[]) => api.agenda.plan(orgId, moves),
    onMutate: (moves) => writeNow(qc, orgId, (data) => withMoves(data, moves)),
    onSettled: (_data, _error, moves) => settled(moves.map((m) => m.issueId)),
  });
  const finish = useMutation({
    mutationKey,
    mutationFn: ({ task, done }: { task: AgendaTask; done: boolean }) =>
      api.issues.update(orgId, task.id, { status: done ? "done" : task.status === "done" ? "todo" : task.status }),
    onMutate: ({ task, done }) => writeNow(qc, orgId, (data) => withDone(data, task.id, done, new Date())),
    onSettled: (_data, _error, { task }) => settled([task.id]),
  });
  const create = useMutation({
    mutationKey,
    mutationFn: (input: AgendaTaskInput) => api.agenda.create(orgId, input),
    onSettled: () => settled(),
  });
  const remove = useMutation({
    mutationKey,
    mutationFn: (id: string) => api.issues.delete(orgId, id),
    onMutate: (id) => writeNow(qc, orgId, (data) => ({ ...data, tasks: data.tasks.filter((t) => t.id !== id) })),
    onSettled: (_data, _error, id) => settled([id]),
  });
  const stopRepeat = useMutation({
    mutationKey,
    mutationFn: (id: string) => api.agenda.stopRepeat(orgId, id),
    onMutate: (id) =>
      writeNow(qc, orgId, (data) => ({
        ...data,
        tasks: data.tasks.map((t) => (t.id === id ? { ...t, repeat: null } : t)),
      })),
    onSettled: (_data, _error, id) => settled([id]),
  });
  // `give`: an agent takes the task, and takes it back to the person ("Desfazer"): its run stops, the person has it.
  const give = useMutation({
    mutationKey,
    meta: { silent: true },
    mutationFn: ({ task, agentId }: { task: AgendaTask; agentId: string }) =>
      api.issues.askAgent(orgId, task.id, agentId),
    onMutate: ({ task, agentId }) =>
      writeNow(qc, orgId, (data) => ({
        ...data,
        tasks: data.tasks.filter((t) => t.id !== task.id),
        team: [
          {
            id: task.id,
            number: task.number,
            title: task.title,
            agentId,
            status: "in_progress",
            state: "running",
            runId: null,
            since: new Date().toISOString(),
          },
          ...data.team.filter((i) => i.id !== task.id),
        ],
      })),
    onSettled: (_data, _error, { task }) => settled([task.id]),
  });
  const takeBack = useMutation({
    mutationKey,
    mutationFn: async (task: AgendaTask) => {
      const team = (await api.agenda.get(orgId, agendaRange(new Date()))).team.find((i) => i.id === task.id);
      if (team?.runId) await api.agents.cancelRun(orgId, team.runId);
      await api.issues.update(orgId, task.id, { assignees: task.assignees, status: task.status });
    },
    onSettled: (_data, _error, task) => settled([task.id]),
  });
  return useMemo(
    () => ({
      plan: plan.mutateAsync,
      finish: finish.mutateAsync,
      create: create.mutateAsync,
      remove: remove.mutateAsync,
      stopRepeat: stopRepeat.mutateAsync,
      give: give.mutateAsync,
      takeBack: takeBack.mutateAsync,
    }),
    [
      plan.mutateAsync,
      finish.mutateAsync,
      create.mutateAsync,
      remove.mutateAsync,
      stopRepeat.mutateAsync,
      give.mutateAsync,
      takeBack.mutateAsync,
    ],
  );
}
