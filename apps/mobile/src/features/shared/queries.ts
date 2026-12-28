import {
  type Approval,
  keys,
  MISSIONS_WAITING_COUNT,
  type MissionList,
  useApi,
  useApprovals,
  useChannels,
  useDms,
  useMissionList,
  useNotificationCount,
  useSidebarView,
  useTasksUnread,
  useThreadList,
  useUnreadThreads as useThreadMarksOf,
  useWhatsApp,
  useWorkingRuns,
} from "@dougbot/client";
import { whatsappUnread } from "@dougbot/client/lib/whatsapp-shown";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import * as Notifications from "expo-notifications";
import { useEffect, useMemo } from "react";
import { useOrg } from "@/providers/org";
import { busyChannels, workingNow } from "../agents/logic";
import { waitingApprovals } from "../approvals/logic";
import { appBadgeCount, buildConversations, hiddenAgentIds, unreadConversationCount } from "../chats/logic";
import { useBootSettled, useDirectory, useNow, useOrgId } from "./hooks";

/** Shared query filter for missions waiting on the viewer (reused by badges and waiting lists so one read serves both). */
export const MISSIONS_WAITING_QUERY = { status: "waiting_you" } as const;

const MISSIONS_WAITING_COUNT_KEY = JSON.stringify(MISSIONS_WAITING_COUNT);
const EMPTY_APPROVALS: Approval[] = [];

/**
 * Shared `"waiting"` inbox query matching `useNotifications(orgId, "waiting")`'s cache entry while supporting an
 * `enabled` gate (for boot deferral and collapsed sections).
 */
export function useWaitingNotifications(orgId: string, enabled = true) {
  const api = useApi();
  return useInfiniteQuery({
    queryKey: keys.notificationList(orgId, "waiting"),
    queryFn: ({ pageParam }) =>
      api.notifications.list(orgId, { filter: "waiting", limit: 50, ...(pageParam ? { cursor: pageParam } : {}) }),
    initialPageParam: "",
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    placeholderData: (prev) => prev,
    staleTime: 30_000,
    enabled: enabled && orgId.length > 0,
  });
}

/**
 * Reads several screens share: who is working, the conversation list, what
 * waits on you (and the tab badges).
 */

/**
 * Everything agents are on: active missions, then agent runs in progress in the
 * conversations you are in (`GET …/active-runs`, for everyone), runs stopped on a person included.
 */
export function useActiveWork() {
  const orgId = useOrgId();
  const booted = useBootSettled(orgId);
  const runs = useWorkingRuns(orgId, booted);
  const missions = useMissionList(orgId, { status: "active" }, booted);
  return useMemo(() => workingNow(runs.data, missions.data?.missions), [runs.data, missions.data]);
}

/** Who is working now: the active work without the runs waiting on a person (those say "espera seu ok"). */
export function useWorkingNow() {
  const all = useActiveWork();
  return useMemo(() => all.filter((w) => !w.waiting), [all]);
}

/** My threads and missions, the latest 50 (Conversas' rows and the Threads tab). */
const THREAD_LIST = { tab: "all", mine: true, limit: 50 } as const;

/**
 * The agents my lists leave out, and whether the directory that names them is still loading: the ones I can't talk to
 * (`hiddenAgentIds`) and the ones I hid from my AGENTES on the web (this fork's sidebar view, `hiddenAgents`). Search
 * still finds both (it never reads this), as the web's Ctrl+K does.
 */
export function useHiddenAgents() {
  const org = useOrg().org;
  const orgId = useOrgId();
  const dir = useDirectory();
  const mine = useSidebarView(orgId).hiddenAgents;
  const hidden = useMemo(() => {
    const all = hiddenAgentIds(org, dir.agents);
    for (const id of mine ?? []) all.add(id);
    return all;
  }, [dir.agents, org, mine]);
  return { hidden, loading: dir.loading };
}

/** Conversas: channels, DMs and my threads and missions, newest first (agent DMs say who is working). */
export function useConversations() {
  const orgId = useOrgId();
  const booted = useBootSettled(orgId);
  const channels = useChannels(orgId);
  const dms = useDms(orgId);
  const threads = useThreadList(orgId, THREAD_LIST, booted);
  const work = useWorkingNow();
  const { hidden, loading: agentsLoading } = useHiddenAgents();
  const rows = useMemo(
    () =>
      buildConversations({
        channels: channels.data ?? [],
        dms: dms.data ?? [],
        threads: threads.data?.pages.flatMap((p) => p.threads) ?? [],
        workingChannels: busyChannels(work),
        hiddenAgents: hidden,
      }),
    [channels.data, dms.data, threads.data, work, hidden],
  );
  const lists = [channels, dms];
  return {
    rows,
    // The directory too: before it names the agents a member doesn't see, their DMs would flash in.
    loading: channels.isLoading || dms.isLoading || agentsLoading,
    // The server didn't answer: nothing to show (`failed`), or the kept rows weren't loaded again (`stale`).
    failed: lists.some((q) => q.isError && !q.data),
    stale: lists.some((q) => q.isError && q.data),
    refetch: () => Promise.all([channels.refetch(), dms.refetch(), threads.refetch()]),
  };
}

/** The badge of Conversas: channels and DMs with something unread (the home's sections; threads have their tab). */
export function useUnreadConversations() {
  const orgId = useOrgId();
  const channels = useChannels(orgId);
  const dms = useDms(orgId);
  const { hidden, loading } = useHiddenAgents();
  // Like the home, it waits for the directory, so a DM the home leaves out never counts.
  return useMemo(
    () =>
      loading
        ? 0
        : unreadConversationCount({ channels: channels.data ?? [], dms: dms.data ?? [], hiddenAgents: hidden }),
    [channels.data, dms.data, hidden, loading],
  );
}

/** Keeps the app icon's number on the web tab title's total (WhatsApp's unread messages too), live while the app runs; 0 once signed out. */
export function useAppIconBadge() {
  const orgId = useOrgId();
  const booted = useBootSettled(orgId);
  const channels = useChannels(orgId);
  const dms = useDms(orgId);
  const { hidden, loading } = useHiddenAgents();
  const hiddenTools = useOrg().org?.hiddenTools;
  const whatsappOn = !hiddenTools?.includes("whatsapp");
  const overview = useWhatsApp(orgId, booted && whatsappOn).data;
  const whatsapp = whatsappOn ? whatsappUnread(overview) : 0;
  const total =
    loading || !channels.data || !dms.data
      ? null
      : appBadgeCount({ channels: channels.data, dms: dms.data, hiddenAgents: hidden, whatsapp });
  useEffect(() => {
    if (total !== null) void Notifications.setBadgeCountAsync(total).catch(() => {});
  }, [total]);
  // Signed out (the app's stack goes away): no workspace's number stays on the icon.
  useEffect(() => () => void Notifications.setBadgeCountAsync(0).catch(() => {}), []);
}

/**
 * Threads and missions waiting on you (its red count) and threads you follow with an unread reply (its dot), matching
 * the web's Threads marks.
 */
export function useThreadMarks() {
  const orgId = useOrgId();
  const booted = useBootSettled(orgId);
  const qc = useQueryClient();
  const marks = useThreadMarksOf(orgId, booted).data;
  const missions = useMissionList(orgId, MISSIONS_WAITING_QUERY, booted).data;
  // Snapshot hydration may hold the legacy `MISSIONS_WAITING_COUNT` entry before the consolidated list settles.
  const waitingMissions =
    missions?.counts.waitingYou ??
    qc.getQueryData<MissionList>(keys.missionList(orgId, MISSIONS_WAITING_COUNT_KEY))?.counts.waitingYou ??
    0;
  return { waiting: (marks?.waiting ?? 0) + waitingMissions, unread: marks?.count ?? 0 };
}

/** Waiting threads & missions badge for Conversas (`useTabPlaces`): unread replies alone don't raise it (`doug-0018`). */
export function useUnreadThreads() {
  return useThreadMarks().waiting;
}

/** Tarefas in Você: bold for a reply you haven't read in a task's conversation, its badge for a mention of you there. */
export function useTasksUnreadMarks() {
  return useTasksUnread(useOrgId());
}

/** Whether any pending approval the viewer can decide has an expiry timestamp that requires periodic clock checks. */
export function hasExpiringPendingApprovals(list: readonly Approval[] | undefined): boolean {
  if (!list || list.length === 0) return false;
  return list.some((a) => a.status === "pending" && a.canDecide && Boolean(a.expiresAt));
}

/** Requests you may decide now, the one closest to expiring first. */
export function useWaitingApprovals() {
  const orgId = useOrgId();
  const approvals = useApprovals(orgId);
  const needsClock = hasExpiringPendingApprovals(approvals.data);
  const now = useNow(30_000, needsClock);
  return useMemo(() => {
    if (!approvals.data || approvals.data.length === 0) return EMPTY_APPROVALS;
    const waiting = waitingApprovals(approvals.data, needsClock ? now : Date.now());
    return waiting.length === 0 ? EMPTY_APPROVALS : waiting;
  }, [approvals.data, needsClock, now]);
}

/** The badge of Atividade: what waits on you (the inbox's own count, live through `notification.counts`). */
export function useWaitingCount() {
  return useWaitingCountOrNull() ?? 0;
}

/** The same count, null until it arrives: a place that says it never shows a 0 it doesn't know. */
export function useWaitingCountOrNull(): number | null {
  const orgId = useOrgId();
  return useNotificationCount(orgId).data?.waiting ?? null;
}
