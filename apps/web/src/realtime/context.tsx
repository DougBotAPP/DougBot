import type {
  ActiveRun,
  Agent,
  AgentQuestion,
  ApiClient,
  BudgetEvent,
  ChannelEvent,
  DirectMessage,
  MeetingSessionItem,
  Message,
  NotificationCount,
  SecretRequest,
  VoiceDroppedEvent,
} from "@dougbot/client";
import {
  ApiError,
  applyChannelEvent,
  applyConsultEvent,
  applyNotificationRemovals,
  applyReplyEvent,
  applyTypingEvent,
  applyUserEvent,
  type BrowserFrame,
  type BrowserInputEvent,
  type BrowserLiveStatus,
  type BrowserLiveUnavailable,
  type CountedPointer,
  cacheApproval,
  cacheChannelEvent,
  cacheReceipts,
  catchUpChannel,
  catchUpWorkspace,
  consultSeeds,
  createBrowserLiveConnection,
  desktopPointerOf,
  dismissRun,
  dropLocalVoice,
  emptyStreams,
  expectReplies,
  expireReplies,
  hasCachedActiveWork,
  invalidate,
  isActiveStatus,
  isNotificationEvent,
  keys,
  markStopping,
  nextPointer,
  type OpenConsult,
  onlyChangedRun,
  openConversation,
  PROVISIONAL_TTL_MS,
  pendingPicks,
  RealtimeConnection,
  type ReceiptsState,
  realtimeUrl,
  reconcileChannelWorks,
  reconcileConsults,
  reconcileRuns,
  retargetProvisional,
  runsInChannel,
  type SocketFactory,
  type StreamsState,
  seedReceipts,
  sessionKeys,
  type TypingKind,
  touchRun,
  typingFrames,
  type UserEvent,
  unavailableReplies,
  unmarkStopping,
  useIssueLive,
  useSendWaiting,
} from "@dougbot/client";
import { type AgentUnavailableEvent, canTalk, isAgentUnavailable } from "@dougbot/client/lib/audience";
import { frontRow } from "@dougbot/client/lib/dm-tabs";
import { knownErrorText } from "@dougbot/client/lib/errors";
import { formatPercent } from "@dougbot/client/lib/format";
import { settledBy } from "@dougbot/client/lib/island";
import { nextMonthIso, usageWhen } from "@dougbot/client/lib/plan-usage";
import { dmActivityAt } from "@dougbot/client/lib/recent";
import { isRightHand } from "@dougbot/client/lib/right-hand";
import { useSeat } from "@dougbot/client/lib/seat-context";
import { shownName } from "@dougbot/client/lib/shown-name";
import { playSound, soundForEvent } from "@dougbot/client/lib/sounds";
import { playAgentReaction } from "@dougbot/ui";
import { useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { type ReactNode, startTransition, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { checkAppVersion } from "@/lib/app-version";
import { desktopNotice, desktopPlatform, inDesktopApp, thisMac } from "@/lib/desktop";
import { inExtension, ticketedSocket } from "@/lib/extension";
import { feedIsland, island, onScreenHere } from "@/lib/island";
import { notificationsAreMine } from "@/lib/sounds";
import { useToast } from "@/lib/toast";
import { countReconnect } from "@/lib/vitals";
import { clearShownPushes, settleShownPushes } from "@/lib/web-push";
import {
  keyedListeners,
  type LiveMemoryCard,
  type LiveNotice,
  type LiveSlice,
  type LiveState,
  RealtimeContext,
  threadSlice,
  useConnectionStatus,
  useLive,
  useLiveRun,
  useLiveSlice,
  useLiveStore,
  useRealtime,
  useRealtimeConnection,
  useStreams,
  useStreamsStructural,
} from "./live-context";
import { SocketFactoryContext } from "./socket-factory";

export {
  keyedListeners,
  type LiveMemoryCard,
  type LiveNotice,
  type LiveSlice,
  type LiveState,
  useConnectionStatus,
  useLive,
  useLiveRun,
  useLiveSlice,
  useLiveStore,
  useRealtimeConnection,
  useStreams,
  useStreamsStructural,
};

/** `run.continued`: someone pressed "Continuar" on a stopped answer. */
interface RunContinuedEvent {
  type: "run.continued";
  channelId: string;
  threadId: string | null;
  runId: string;
  newRunId: string;
  messageId: string;
}

export { PROVISIONAL_TTL_MS };

/**
 * The agent's message carries its memory cards (`meta.memoryUpdates`): drop the live ones it shows. From the event
 * when it carries the message, else from the HTTP read that follows (a big message's event comes without it).
 * The same object when nothing was dropped.
 */
function dropMemoryCards(
  memory: LiveState["memory"],
  messages: readonly Message[],
  channelId?: string,
): LiveState["memory"] {
  // A catch-up may bring many cards of the same channel. Filter its live list just once.
  const shown = new Map<string, Set<string>>();
  for (const m of messages) {
    const id = channelId ?? m.channelId;
    if (!memory[id]?.length || !m.agentRunId) continue;
    const updates = m.meta?.memoryUpdates;
    if (!Array.isArray(updates) || !updates.length) continue;
    let keys = shown.get(id);
    if (!keys) {
      keys = new Set();
      shown.set(id, keys);
    }
    for (const update of updates) keys.add(`${m.agentRunId}:${update.itemId}`);
  }
  let next = memory;
  for (const [id, keys] of shown) {
    const list = memory[id] ?? [];
    const kept = list.filter((card) => !keys.has(card.key));
    if (list.length === kept.length) continue;
    if (next === memory) next = { ...memory };
    next[id] = kept;
  }
  return next;
}

type Run = StreamsState["runs"][string];
const threadChanged = (a: Run, b: Run) =>
  a.agentId !== b.agentId ||
  a.channelId !== b.channelId ||
  a.threadId !== b.threadId ||
  a.provisional !== b.provisional ||
  a.replyInThread !== b.replyInThread ||
  (a.status === "failed") !== (b.status === "failed");

/** Whether a run changed in any structural field (not merely streaming draft/reasoning/output/cards/lastEventAt). */
function otherStructureChanged(a: Run, b: Run): boolean {
  return (
    a.status !== b.status ||
    a.tool !== b.tool ||
    a.connector !== b.connector ||
    a.service !== b.service ||
    a.toolDetail !== b.toolDetail ||
    a.step !== b.step ||
    a.plan !== b.plan ||
    a.work !== b.work ||
    a.stopping !== b.stopping ||
    a.retry !== b.retry ||
    a.browserWait !== b.browserWait ||
    a.error !== b.error ||
    a.errorCode !== b.errorCode ||
    a.triggerMessageId !== b.triggerMessageId ||
    a.steerNow !== b.steerNow ||
    a.mediaAsked !== b.mediaAsked
  );
}

const SLICE_KEYS: readonly (keyof LiveState)[] = [
  "streams",
  "receipts",
  "typing",
  "memory",
  "questions",
  "secrets",
  "notices",
  "continued",
  "consults",
];

export function createStreamsStore(
  initial: StreamsState = emptyStreams,
  now: () => number = () => Date.now(),
  provisionalTtlMs = PROVISIONAL_TTL_MS,
) {
  let state: LiveState = {
    streams: initial,
    receipts: {},
    typing: {},
    memory: {},
    questions: {},
    secrets: {},
    notices: {},
    continued: {},
    consults: {},
  };
  const listeners = new Set<() => void>();
  const sliceListeners = keyedListeners<LiveSlice>();
  const runListeners = keyedListeners<string>();
  const pendingSlices = new Set<LiveSlice>();
  const pendingRuns = new Set<string>();
  let pendingGlobal = false;

  const notify = () => {
    if (pendingGlobal) {
      pendingGlobal = false;
      for (const l of listeners) l();
    }
    if (pendingSlices.size > 0) {
      const slices = [...pendingSlices];
      pendingSlices.clear();
      for (const slice of slices) sliceListeners.notify(slice);
    }
    if (pendingRuns.size > 0) {
      const runs = [...pendingRuns];
      pendingRuns.clear();
      for (const id of runs) runListeners.notify(id);
    }
  };
  // Streaming deltas arrive many times a frame: their notifications wait for the next frame (one render
  // per frame, `get()` is always current). Anything else notifies at once, with whatever was waiting.
  let frame: number | null = null;
  const flush = () => {
    if (frame !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame);
    frame = null;
    notify();
  };
  // A move touches both the old and new roots. Tool steps and text never change a thread's faces.
  const touchThread = (run?: Run) => {
    if (!run?.threadId || run.status === "failed") return;
    pendingSlices.add(threadSlice(run.channelId, run.threadId));
    pendingSlices.add(threadSlice(run.channelId));
  };
  const set = (next: LiveState, batched = false, event?: ChannelEvent) => {
    let anyChanged = false;
    for (const k of SLICE_KEYS) {
      if (next[k] !== state[k]) {
        anyChanged = true;
        pendingSlices.add(k);
      }
    }
    if (!anyChanged) return;
    if (next.streams !== state.streams) {
      const prevRuns = state.streams.runs;
      const nextRuns = next.streams.runs;
      let structural =
        next.streams.finished !== state.streams.finished || next.streams.landing !== state.streams.landing;
      const changed = (id: string) => {
        const pr = prevRuns[id];
        const nr = nextRuns[id];
        if (nr === pr) return;
        pendingRuns.add(id);
        if (!pr || !nr || threadChanged(pr, nr)) {
          touchThread(pr);
          touchThread(nr);
          structural = true;
        } else if (otherStructureChanged(pr, nr)) structural = true;
      };
      const only = event && onlyChangedRun(state.streams, event);
      if (only) changed(only);
      else if (prevRuns !== nextRuns) {
        for (const id in nextRuns) changed(id);
        for (const id in prevRuns) if (!(id in nextRuns)) changed(id);
      }
      if (structural) pendingSlices.add("streamsStructural");
    }
    pendingGlobal = true;
    state = next;
    if (batched && batchFrames()) {
      frame ??= requestAnimationFrame(() => {
        frame = null;
        startTransition(notify);
      });
      return;
    }
    flush();
  };
  return {
    get: () => state,
    apply: (event: ChannelEvent) => {
      const ts = now();
      const eventType = event.type as string;
      const pureStreaming =
        eventType === "agent.draft" || eventType === "agent.reasoning" || eventType === "agent.tool.output";
      const streaming = pureStreaming || eventType === "agent.delta";
      if (pureStreaming) {
        // Streaming text/reasoning/tool-output deltas only touch `streams`: skip typing, consults, and receipts reducers.
        const streams = applyChannelEvent(state.streams, event, ts);
        if (streams !== state.streams) set({ ...state, streams }, true, event);
        return;
      }
      const typing = applyTypingEvent(state.typing, event, ts);
      const memory =
        event.type === "memory.updated"
          ? {
              ...state.memory,
              [event.channelId]: [
                ...(state.memory[event.channelId] ?? []).filter(
                  (m) => m.key !== `${event.runId}:${event.update.itemId}`,
                ),
                {
                  key: `${event.runId}:${event.update.itemId}`,
                  agentId: event.agentId,
                  threadId: event.threadId,
                  update: event.update,
                },
              ],
            }
          : event.type === "message.created" && event.message
            ? dropMemoryCards(state.memory, [event.message], event.channelId)
            : state.memory;
      const questions =
        event.type === "question.asked" || event.type === "question.answered"
          ? { ...state.questions, [event.question.id]: event.question }
          : state.questions;
      const secrets =
        event.type === "secret.requested" || event.type === "secret.updated"
          ? { ...state.secrets, [event.secretRequest.id]: event.secretRequest }
          : state.secrets;
      const continued =
        eventType === "run.continued"
          ? {
              ...state.continued,
              [(event as unknown as RunContinuedEvent).runId]: (event as unknown as RunContinuedEvent).newRunId,
            }
          : state.continued;
      set(
        {
          ...state,
          continued,
          questions,
          secrets,
          memory,
          ...applyReplyEvent(state, event, ts),
          consults: applyConsultEvent(state.consults, event, ts),
          typing,
        },
        streaming,
        event,
      );
    },
    /**
     * Messages loaded over HTTP: start the person messages' receipts, and drop the live memory cards an agent's
     * message now shows. `before`: the receipts when the read was asked for; one that hasn't changed since takes the
     * read as it is.
     */
    seed: (messages: Message[], before?: ReceiptsState) => {
      const receipts = seedReceipts(state.receipts, messages, before);
      const memory = dropMemoryCards(state.memory, messages);
      set({ ...state, receipts, memory });
    },
    expect: (channelId: string, messageId: string, agentIds: string[], threadId = messageId, direct = false) => {
      set({
        ...state,
        ...expectReplies(state, { channelId, messageId, threadId, agentIds, direct }, now(), state.notices[channelId]),
      });
    },
    /** The optimistic message got its server id: move its "pensando…" rows and receipts there. */
    retarget: (fromId: string, toId: string) => {
      const target = state.receipts[toId];
      let streams = retargetProvisional(state.streams, fromId, toId, pendingPicks(target));
      const moving = state.receipts[fromId];
      let receipts = state.receipts;
      if (moving && fromId !== toId) {
        receipts = { ...receipts };
        delete receipts[fromId];
        if (!target) receipts[toId] = moving;
        for (const [channelId, notices] of Object.entries(state.notices))
          ({ streams, receipts } = unavailableReplies({ streams, receipts }, channelId, notices, toId));
      }
      set({ ...state, streams, receipts });
    },
    /**
     * Safety net: a "pensando…" the server never confirmed (no event for
     * `PROVISIONAL_TTL_MS`) is dropped, with its unconfirmed receipt. Returns
     * the channels to resync over HTTP.
     */
    sweep: (at = now()): string[] => {
      const swept = expireReplies(state, at, provisionalTtlMs);
      if (!swept) return [];
      set({ ...state, streams: swept.streams, receipts: swept.receipts });
      return swept.channels;
    },
    /** The agent won't answer me: show the notice and drop its "pensando…" on that message. */
    unavailable: (e: AgentUnavailableEvent) => {
      const key = `${e.messageId}:${e.agentId}`;
      const list = (state.notices[e.channelId] ?? []).filter((n) => n.key !== key);
      const notice = {
        key,
        agentId: e.agentId,
        threadId: e.threadId,
        messageId: e.messageId,
        code: e.code,
        params: e.params,
      };
      set({
        ...state,
        ...unavailableReplies(state, e.channelId, [e]),
        notices: { ...state.notices, [e.channelId]: [...list, notice] },
      });
    },
    /** Our own answer, before (or instead of) the server's event. */
    answered: (question: AgentQuestion) =>
      set({ ...state, questions: { ...state.questions, [question.id]: question } }),
    /** Our own delivery or refusal of a secret request, before the server's event. */
    secretAnswered: (request: SecretRequest) => set({ ...state, secrets: { ...state.secrets, [request.id]: request } }),
    dismiss: (runId: string) => set({ ...state, streams: dismissRun(state.streams, runId) }),
    /** "Parar" pressed (optimistic) / the cancel failed. */
    stopping: (runId: string, byUserId: string) =>
      set({ ...state, streams: markStopping(state.streams, runId, byUserId) }),
    unstopping: (runId: string) => set({ ...state, streams: unmarkStopping(state.streams, runId) }),
    /** The server's active runs for a channel (load, reconnect): stale rows go away. */
    reconcile: (channelId: string, active: ActiveRun[], askedAt = now()) =>
      set({ ...state, streams: reconcileRuns(state.streams, channelId, active, now(), askedAt) }),
    /** The server's questions still out in a channel (load, reconnect): the "asking…" line. */
    reconcileConsults: (channelId: string, open: OpenConsult[], askedAt = now()) =>
      set({ ...state, consults: reconcileConsults(state.consults, channelId, open, askedAt, now()) }),
    /** "Continuar" went through (or there is nothing left to continue: `newRunId` null). */
    continued: (runId: string, newRunId: string | null) =>
      set({ ...state, continued: { ...state.continued, [runId]: newRunId } }),
    /** "Atualizar" found the run still active. */
    touch: (runId: string) => set({ ...state, streams: touchRun(state.streams, runId, now()) }),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    subscribeSlice: sliceListeners.subscribe,
    subscribeRun: runListeners.subscribe,
  };
}
export type StreamsStore = ReturnType<typeof createStreamsStore>;

/** Frames to batch on (a browser); React's act() environment (tests) and SSR notify at once. */
const batchFrames = () =>
  typeof requestAnimationFrame === "function" &&
  !(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;

export { SocketFactoryContext };

/** One WebSocket per organization, opened while the org shell is mounted. */
/** Text of a budget alert for the agent's owner: a percentage, never money. */
export function budgetAlert(t: TFunction, locale: string, event: BudgetEvent, agentName: string) {
  return event.type === "budget.exhausted"
    ? t("budget.exhausted", { name: agentName, when: usageWhen(t, locale, nextMonthIso()) })
    : t("budget.warning", { name: agentName, percent: formatPercent(locale, event.percent) });
}

function useRealtimeRuntime(orgId: string, createSocket: SocketFactory, streams: StreamsStore) {
  const qc = useQueryClient();
  const toast = useToast();
  const { t, i18n } = useTranslation();
  // Questions agents asked that are still out, as the server lists them with the active runs.
  useEffect(() => consultSeeds.subscribe(streams.reconcileConsults), [streams]);
  const [connection, setConnection] = useState<RealtimeConnection | null>(null);
  // Latest `t` without reconnecting when the language changes.
  const tRef = useRef(t);
  tRef.current = t;

  // biome-ignore lint/correctness/useExhaustiveDependencies: one socket per org; toast and language are read live
  useEffect(() => {
    // In the browser extension's side panel the socket opens with a ticket (docs/adr/doug-0078-browser-extension.md).
    const conn = new RealtimeConnection({
      url: realtimeUrl(window.location, orgId, { batchRemovals: true }),
      createSocket: inExtension() ? ticketedSocket(createSocket) : createSocket,
    });
    // Catch up over HTTP after a reconnect: events sent while offline are gone.
    const offReconnect = conn.onReconnect(() => {
      // A reconnect is often a deploy: is this tab still on the app the server serves?
      void checkAppVersion();
      countReconnect();
      // Reactions heard live may be stale now: the refetched message lists carry them again.
      qc.removeQueries({ queryKey: ["org", orgId, "reactions"] });
      // Nothing sent while the socket was down reached this tab: what is on screen reads again now (the first-screen
      // lists in one `boot`), the rest when it is shown.
      void catchUpWorkspace(qc, true);
    });
    // The first open too, for what a return from the billing service changes: a new plan's limits, standing and
    // computer can land in core between this page's first reads and the socket's open, and that event reaches no one.
    let opened = false;
    const offOpen = conn.onStatus((status) => {
      if (status !== "open" || opened) return;
      opened = true;
      void qc.invalidateQueries({ queryKey: keys.limits(orgId) });
      // Skip duplicating the boot `/api/me` fetch when it just succeeded within the last 5 s; billing returns or
      // stale tabs still refresh cleanly.
      const meUpdatedAt = qc.getQueryState(keys.me)?.dataUpdatedAt ?? 0;
      if (Date.now() - meUpdatedAt > 5_000) void qc.invalidateQueries({ queryKey: keys.me });
      void qc.invalidateQueries({ queryKey: keys.computerSetup(orgId) });
    });
    // Approvals I can decide arrive here even when I'm not in that channel (sidebar badge, Aprovações).
    const receive = (event: UserEvent) => {
      if ((event.type === "approval.created" || event.type === "approval.decided") && "approval" in event) {
        cacheApproval(qc, orgId, event.approval);
        void qc.invalidateQueries({ queryKey: keys.approvals(orgId), exact: true });
        void qc.invalidateQueries({ queryKey: keys.overview(orgId) });
      }
      if (isAgentUnavailable(event)) streams.unavailable(event);
      applyUserEvent(qc, orgId, event);
      // The island at the top (ADR 0071 §9): what reaches me while I'm here, and what I settled elsewhere leaves.
      if (isNotificationEvent(event)) feedIsland(event);
      if (isNotificationEvent(event) && inDesktopApp() && desktopPlatform() === "mac") {
        const settled = settledBy(event);
        if (settled) void thisMac.islandRead(orgId, settled).catch(() => {});
      }
      // Its sound (ADR 0070): in one tab only.
      if (isNotificationEvent(event) && event.type === "notification.upserted") {
        // A WhatsApp message in the conversation the person is on says itself.
        const seen = event.notification.kind === "whatsapp_message" && document.hasFocus() && onScreenHere(event);
        const sound = notificationsAreMine() && !seen ? soundForEvent(event) : null;
        if (sound) playSound(sound);
      }
      // Notifications in this browser (ADR 0071): what was read, done or snoozed closes there too; a drop in
      // the badge ("Marcar tudo como lido") has one tab ask the server which shown ones went stale.
      if (isNotificationEvent(event)) settleShownPushes(orgId, event, notificationsAreMine());
      // In the desktop app: what a phone would get pushed, shown by the app while its window is in the background,
      // unless the person turned that kind off (`alert`, ADR 0071 §8).
      if (
        isNotificationEvent(event) &&
        event.type === "notification.upserted" &&
        event.alert !== false &&
        inDesktopApp()
      ) {
        const agentOf = (id: string) => qc.getQueryData<Agent[]>(keys.agents(orgId))?.find((a) => a.id === id);
        const agentName = (id: string) => agentOf(id)?.name;
        const notice = desktopNotice(tRef.current, orgId, event.notification, agentName);
        // The notch's island on a Mac (the app picks what it shows): a new one from an agent, unread.
        const n = event.notification;
        const actor = n.actors.find((a) => a.type === "agent");
        if (actor && !n.readAt && !n.doneAt) {
          const agent = agentOf(actor.id);
          const unread = qc.getQueryData<NotificationCount>(keys.notificationCount(orgId))?.unread ?? 0;
          void thisMac
            .island(
              orgId,
              n,
              agent ? { name: agent.name, appearance: agent.appearance ?? undefined } : undefined,
              unread,
            )
            .catch(() => {});
        }
        if (notice)
          void thisMac
            .notify(
              notice.title,
              notice.body,
              notice.path,
              notice.phoneId ? { orgId, phoneId: notice.phoneId } : undefined,
            )
            .catch(() => {});
      }
      // A recording that won't become a message: its bubble goes, and the person hears why (ADR 0100).
      if (event.type === "voice.dropped" && "clientId" in event) {
        const dropped = event as VoiceDroppedEvent;
        dropLocalVoice(qc, orgId, dropped.channelId, dropped.clientId);
        toast.show(tRef.current(dropped.reason === "silent" ? "voice.notUnderstood" : "voice.refused"), "error");
      }
      if ((event.type === "budget.warning" || event.type === "budget.exhausted") && "agentId" in event) {
        const budgetEvent = event as BudgetEvent;
        const agent = qc.getQueryData<Agent[]>(keys.agents(orgId))?.find((a) => a.id === budgetEvent.agentId);
        toast.show(budgetAlert(tRef.current, i18n.language, budgetEvent, agent?.name ?? ""), "error");
        void qc.invalidateQueries({ queryKey: keys.agentDetail(orgId, budgetEvent.agentId) });
        void qc.invalidateQueries({ queryKey: keys.overview(orgId) });
      }
    };
    const offUser = conn.onUserEvent(receive, (ids) => {
      applyNotificationRemovals(qc, orgId, ids);
      const mac = inDesktopApp() && desktopPlatform() === "mac";
      for (const id of ids) {
        island.settle(id);
        if (mac) void thisMac.islandRead(orgId, id).catch(() => {});
      }
      void clearShownPushes(ids);
    });
    // Taken out of the workspace: `me` without it shows "Você não faz mais parte" (routes/org.$orgId.tsx) at once.
    const offError = conn.onError((code) => {
      if (code === "membership_revoked") void qc.invalidateQueries({ queryKey: keys.me });
    });
    conn.start();
    setConnection(conn);
    // Back from a sleep or a network change, the socket may be dead while it still says open: check it now.
    const wake = () => {
      if (document.visibilityState === "visible") conn.checkAlive();
    };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    return () => {
      // Another workspace (or none): its notices go with it.
      island.clear();
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("online", wake);
      offReconnect();
      offOpen();
      offUser();
      offError();
      conn.stop();
      setConnection(null);
    };
  }, [orgId, createSocket, qc]);

  // Report active agent runs in this workspace to the Mac notch (debounced so live tool updates stay quiet).
  useEffect(() => {
    if (!inDesktopApp() || desktopPlatform() !== "mac") return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let lastSig = "";
    let lastEmpty = true;

    const buildPayload = () => {
      const state = streams.get().streams;
      const agents = qc.getQueryData<Agent[]>(keys.agents(orgId)) ?? [];
      const activeRuns = Object.values(state.runs)
        .filter(
          (run) =>
            (run.status === "queued" || run.status === "running" || run.status === "thinking") &&
            !run.stopping &&
            !state.background?.[run.runId],
        )
        .sort((a, b) => (b.startedAt ?? b.since ?? 0) - (a.startedAt ?? a.since ?? 0));

      const out: Array<{
        runId: string;
        agentId: string;
        name: string;
        task: string;
        link: string;
        appearance?: unknown;
      }> = [];
      const seenAgents = new Set<string>();
      for (const run of activeRuns) {
        if (seenAgents.has(run.agentId)) continue;
        const agent = agents.find((a) => a.id === run.agentId);
        if (!agent) continue;
        seenAgents.add(run.agentId);
        // The very conversation it works in: a DM's channel opens as the DM, on that tab.
        const link = `/org/${encodeURIComponent(orgId)}/c/${encodeURIComponent(run.channelId)}`;
        const rawTask = (run.step?.said || run.toolDetail || run.tool || "").replace(/\s+/g, " ").trim();
        const task = Array.from(rawTask).slice(0, 160).join("");
        out.push({
          runId: run.runId,
          agentId: run.agentId,
          name: agent.name,
          task,
          link,
          ...(agent.appearance ? { appearance: agent.appearance } : {}),
        });
        if (out.length >= 3) break;
      }
      return out;
    };

    const hasActiveNotchRuns = (state: StreamsState) => {
      for (const run of Object.values(state.runs)) {
        if (
          (run.status === "queued" || run.status === "running" || run.status === "thinking") &&
          !run.stopping &&
          !state.background?.[run.runId]
        ) {
          return true;
        }
      }
      return false;
    };

    const send = (payload: ReturnType<typeof buildPayload>, sig: string) => {
      if (sig === lastSig) return;
      lastSig = sig;
      lastEmpty = payload.length === 0;
      void thisMac.islandWorking(orgId, payload).catch(() => {});
    };

    const flush = () => {
      timer = null;
      const payload = buildPayload();
      send(payload, JSON.stringify(payload));
    };

    const sync = () => {
      if (lastEmpty && !hasActiveNotchRuns(streams.get().streams)) {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        return;
      }
      const payload = buildPayload();
      const sig = JSON.stringify(payload);
      if (sig === lastSig) return;
      const nextEmpty = payload.length === 0;
      if (lastEmpty !== nextEmpty) {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        send(payload, sig);
        return;
      }
      if (timer !== null) return;
      timer = setTimeout(flush, 120);
    };

    const off = streams.subscribe(sync);
    sync();
    return () => {
      off();
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (!lastEmpty) {
        lastEmpty = true;
        lastSig = "[]";
        void thisMac.islandWorking(orgId, []).catch(() => {});
      }
    };
  }, [orgId, qc, streams]);

  // Report active talkable agents (Doug first, then by recent DM activity) for the Mac notch rollover launcher.
  useEffect(() => {
    if (!inDesktopApp() || desktopPlatform() !== "mac") return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let lastSig = "";

    const buildPayload = () => {
      const agents = qc.getQueryData<Agent[]>(keys.agents(orgId)) ?? [];
      const dms = qc.getQueryData<DirectMessage[]>(keys.dms(orgId)) ?? [];
      const dmTimeByAgent = new Map<string, string>();
      for (const dm of dms) {
        if (dm.with.type !== "agent") continue;
        dmTimeByAgent.set(dm.with.id, dmActivityAt(frontRow(dm)) ?? "");
      }
      const talkable = agents.filter((a) => !a.former && a.listed !== false && canTalk(a));
      talkable.sort((a, b) => {
        const aDoug = isRightHand(a) ? 0 : 1;
        const bDoug = isRightHand(b) ? 0 : 1;
        if (aDoug !== bDoug) return aDoug - bDoug;
        const aTime = dmTimeByAgent.get(a.id) ?? "";
        const bTime = dmTimeByAgent.get(b.id) ?? "";
        if (aTime !== bTime) return bTime.localeCompare(aTime);
        return shownName(a.name).localeCompare(shownName(b.name));
      });
      return talkable.slice(0, 24).map((a) => ({
        agentId: a.id,
        name: shownName(a.name),
        link: `/org/${encodeURIComponent(orgId)}/dm/agent/${encodeURIComponent(a.id)}`,
        ...(a.appearance ? { appearance: a.appearance } : {}),
      }));
    };

    const flush = () => {
      timer = null;
      const payload = buildPayload();
      const sig = JSON.stringify(payload);
      if (sig === lastSig) return;
      lastSig = sig;
      void thisMac.islandAgents(orgId, payload).catch(() => {});
    };

    const schedule = () => {
      if (timer !== null) return;
      timer = setTimeout(flush, 200);
    };

    const agentsKey = keys.agents(orgId);
    const dmsKey = keys.dms(orgId);
    const matchesKey = (queryKey: readonly unknown[]) =>
      (queryKey.length === agentsKey.length && agentsKey.every((part, i) => queryKey[i] === part)) ||
      (queryKey.length === dmsKey.length && dmsKey.every((part, i) => queryKey[i] === part));

    const off = qc.getQueryCache().subscribe((event) => {
      if (event?.query && matchesKey(event.query.queryKey)) schedule();
    });
    flush();
    return () => {
      off();
      if (timer !== null) clearTimeout(timer);
    };
  }, [orgId, qc]);

  // Resync what the server never confirmed instead of spinning forever; run only while provisional runs exist.
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null;
    const hasProvisional = () => {
      const runs = streams.get().streams.runs;
      for (const id in runs) {
        if (runs[id]?.provisional) return true;
      }
      return false;
    };
    const syncSweep = () => {
      const need = hasProvisional();
      if (need && timer === null) {
        timer = setInterval(() => {
          for (const channelId of streams.sweep()) {
            void qc.invalidateQueries({ queryKey: ["org", orgId, "channel", channelId] });
          }
          if (!hasProvisional() && timer !== null) {
            clearInterval(timer);
            timer = null;
          }
        }, 5000);
      } else if (!need && timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
    const off = streams.subscribe(syncSweep);
    syncSweep();
    return () => {
      off();
      if (timer !== null) clearInterval(timer);
    };
  }, [streams, qc, orgId]);

  // What I sent while the connection was down (or the server restarting) goes out once it's back, whatever page
  // is open. One the server then refuses is said here, since its conversation may not be on screen.
  useSendWaiting(orgId, connection, (error) =>
    toast.show(knownErrorText(tRef.current, error) ?? tRef.current("channel.sendFailed"), "error"),
  );

  return connection;
}

export function RealtimeProvider({
  orgId,
  createSocket: explicit,
  children,
}: {
  orgId: string;
  createSocket?: SocketFactory;
  children: ReactNode;
}) {
  const fromContext = useContext(SocketFactoryContext);
  const createSocket = explicit ?? fromContext;
  const streams = useMemo(() => createStreamsStore(), []);
  const connection = useRealtimeRuntime(orgId, createSocket, streams);

  // Stable across the layout's re-renders (every navigation): only a new socket changes it.
  const value = useMemo(() => ({ connection, streams }), [connection, streams]);
  return <RealtimeContext.Provider value={value}>{children}</RealtimeContext.Provider>;
}

/** Headless bridge mounted lazily inside `DeferredRealtimeProvider` once post-boot or demand arrives. */
export function RealtimeRuntimeBridge({
  orgId,
  createSocket: explicit,
  onAttach,
  onConnection,
}: {
  orgId: string;
  createSocket?: SocketFactory;
  onAttach: (streams: StreamsStore | null) => void;
  onConnection: (connection: RealtimeConnection | null) => void;
}) {
  const fromContext = useContext(SocketFactoryContext);
  const createSocket = explicit ?? fromContext;
  const streams = useMemo(() => createStreamsStore(), []);
  const connection = useRealtimeRuntime(orgId, createSocket, streams);

  useEffect(() => {
    onAttach(streams);
    return () => onAttach(null);
  }, [onAttach, streams]);

  useEffect(() => {
    onConnection(connection);
    return () => onConnection(null);
  }, [onConnection, connection]);

  return null;
}

/**
 * Brings the live rows of a channel in line with the server: the active-runs
 * list when the server has it, else each live run's detail. Rows of runs that
 * ended while we weren't listening go away (their message, if any, refetches).
 * `runIds` limits the check to those runs ("Atualizar" on one row).
 */
export async function reconcileChannelRuns(
  api: ApiClient,
  store: StreamsStore,
  orgId: string,
  channelId: string,
  runIds?: string[],
  qc?: ReturnType<typeof useQueryClient>,
): Promise<boolean> {
  const selected = runIds && new Set(runIds);
  const live = runsInChannel(store.get().streams, channelId).filter(
    (r) => !r.provisional && r.status !== "failed" && (!selected || selected.has(r.runId)),
  );
  const askedAt = Date.now();
  const active = await api.agents.activeRuns(orgId, channelId).catch(() => undefined);
  if (active === undefined) return false;
  if (active) {
    const known = new Set(active.map((a) => a.runId));
    if (runIds) {
      for (const r of live) if (!known.has(r.runId)) store.dismiss(r.runId);
      for (const r of live) if (known.has(r.runId)) store.touch(r.runId);
    } else store.reconcile(channelId, active, askedAt);
    const worksClosed = qc ? await reconcileChannelWorks(api, qc, orgId, channelId, active, askedAt) : false;
    return live.some((r) => !known.has(r.runId)) || worksClosed;
  }
  // No endpoint yet: ask about each live run.
  let dropped = false;
  await Promise.all(
    live.map(async (r) => {
      try {
        const { run } = await api.agents.run(orgId, r.runId);
        if (isActiveStatus(run.status)) store.touch(r.runId);
        else {
          store.dismiss(r.runId);
          dropped = true;
        }
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          store.dismiss(r.runId);
          dropped = true;
        }
      }
    }),
  );
  return dropped;
}

/** A tab away at least this long reads its open conversation again when it comes back (a quick switch doesn't). */
export const RESYNC_AFTER_HIDDEN_MS = 10_000;

export function watchTabReturn(
  refresh: () => void,
  tab: EventTarget & { visibilityState: DocumentVisibilityState } = document,
  now = () => Date.now(),
) {
  let hiddenAt: number | null = null;
  const changed = () => {
    if (tab.visibilityState === "hidden") {
      hiddenAt ??= now();
      return;
    }
    const since = hiddenAt;
    hiddenAt = null;
    if (since !== null && now() - since >= RESYNC_AFTER_HIDDEN_MS) refresh();
  };
  changed();
  tab.addEventListener("visibilitychange", changed);
  return () => tab.removeEventListener("visibilitychange", changed);
}

/**
 * Events already applied. A thread open beside its channel is a second view of that channel, and every listener gets
 * the same event object: applied twice, a tool call shows twice and its output doubles.
 */
const handledEvents = new WeakSet<ChannelEvent>();

/** Subscribes to a channel while mounted: live runs + message cache updates. */
export function useChannelRealtime(orgId: string, channelId: string, enabled: boolean) {
  const { connection, streams } = useRealtime();
  const qc = useQueryClient();
  const api = useApi();
  // On load: drop live rows the server no longer runs. The channel's events reach us only once the server confirms
  // its subscription (the first, and again after every reconnect): then the live rows are checked again, and what
  // happened before, after the page read the channel (an answer posted while the socket opened, right after a page
  // change), is read and added.
  useEffect(() => {
    if (!connection || !enabled) return;
    const reconciledAt = Date.now();
    let firstSubscribeHandled = false;
    let sawDisconnect = false;
    void reconcileChannelRuns(api, streams, orgId, channelId, undefined, qc).then((dropped) => {
      if (dropped) void qc.invalidateQueries({ queryKey: keys.messages(orgId, channelId) });
    });
    const offStatus = connection.onStatus((status) => {
      if (status !== "open") sawDisconnect = true;
    });
    const offReconnect = connection.onReconnect(() => {
      sawDisconnect = true;
    });
    const resync = (initial = false) => {
      if (
        !initial ||
        sawDisconnect ||
        Date.now() - reconciledAt >= 5_000 ||
        runsInChannel(streams.get().streams, channelId).length > 0 ||
        hasCachedActiveWork(qc, orgId, channelId)
      ) {
        void reconcileChannelRuns(api, streams, orgId, channelId, undefined, qc);
      }
      catchUpLists(api, qc, streams, orgId, channelId);
      // The lines of its computers too: a `computer.queue` it missed leaves a wait's place unsaid.
      void qc.invalidateQueries({ queryKey: [...keys.machines(orgId), "queue"] });
    };
    const offSubscribed = connection.onSubscribed((id) => {
      if (id !== channelId) return;
      const initial = !firstSubscribeHandled;
      firstSubscribeHandled = true;
      resync(initial);
    });
    // Back to the tab after a while: read it again at once. The socket may have died in the meantime (its check takes
    // seconds), or stayed up while events never reached it (a sleeping tab, the server's pub/sub reconnecting).
    const offVisibility = watchTabReturn(() => {
      resync();
      void qc.invalidateQueries({ queryKey: keys.threads(orgId) });
    });
    return () => {
      offStatus();
      offReconnect();
      offSubscribed();
      offVisibility();
    };
  }, [connection, enabled, orgId, channelId, qc, streams, api]);
  useEffect(() => {
    if (!connection || !enabled) return;
    const close = openConversation(qc, orgId, channelId);
    const effects = {
      onAgentReaction: playAgentReaction,
      onMissingMessage: () => catchUpLists(api, qc, streams, orgId, channelId),
    };
    const off = connection.subscribe(channelId, (event) => {
      if (handledEvents.has(event)) return;
      handledEvents.add(event);
      streams.apply(event);
      cacheChannelEvent(qc, orgId, channelId, event, effects);
      if (event.type === "feedback_offer.updated" && event.threadId)
        invalidate(qc, keys.thread(orgId, event.channelId, event.threadId));
      // "Nova sessão" here (docs/adr/doug-0056-conversation-sessions.md): everyone's screen moves to the new session, and
      // "Sessões anteriores" gets the summary of the one it closed once written.
      if (event.type === "conversation.session")
        void qc.invalidateQueries({ queryKey: sessionKeys.list(orgId, event.channelId) });
      if (event.type === "run.finished" || (event.type === "conversation.session" && event.change === "started")) {
        void qc.invalidateQueries({ queryKey: ["org", orgId, "channel", channelId, "context-status"] });
        void qc.invalidateQueries({ queryKey: ["org", orgId, "usage-conversation", channelId] });
      }
      if (event.type === "meeting.updated") {
        qc.setQueryData<MeetingSessionItem>(["meeting", orgId, event.session.id], (prev) =>
          prev?.recentSegments ? { ...event.session, recentSegments: prev.recentSegments } : event.session,
        );
      }
      if (event.type === "meeting.segment") {
        qc.setQueryData<MeetingSessionItem>(["meeting", orgId, event.sessionId], (prev) => {
          if (!prev) return prev;
          const list = prev.recentSegments ?? [];
          if (list.some((s) => s.seq === event.segment.seq)) return prev;
          return { ...prev, recentSegments: [...list, event.segment].slice(-40) };
        });
      }
    });
    return () => {
      off();
      close();
    };
  }, [connection, enabled, orgId, channelId, qc, streams, api]);
}

/**
 * Reads a conversation's open lists and adds what they lack (`catchUpChannel`). A receipt nothing changed while the
 * read was on its way takes it as it is. The lists' copies get the same receipts, so the page seeding them again (on
 * every change) changes nothing.
 */
function catchUpLists(
  api: ApiClient,
  qc: ReturnType<typeof useQueryClient>,
  streams: StreamsStore,
  orgId: string,
  channelId: string,
) {
  const before = streams.get().receipts;
  void catchUpChannel(api, qc, orgId, channelId).then((read) => {
    streams.seed(read, before);
    cacheReceipts(qc, orgId, channelId, read);
  });
}

/** An open task's activity, live: comments and events from others land in its feed (`useIssueLive`). */
export function useIssueRealtime(orgId: string, issue: { id: string; channelId: string | null }) {
  useIssueLive(orgId, useRealtime().connection, issue);
}

/** Each live event of a channel while mounted and `enabled` (the handler is read through a ref). */
export function useChannelEvents(channelId: string, enabled: boolean, onEvent: (event: ChannelEvent) => void) {
  const { connection } = useRealtime();
  const handler = useRef(onEvent);
  handler.current = onEvent;
  useEffect(() => {
    if (!connection || !enabled) return;
    return connection.subscribe(channelId, (event) => handler.current(event));
  }, [connection, enabled, channelId]);
}

/**
 * Throttled "I'm typing" for a channel, or for one of its threads; `voice` while recording a voice message, with
 * `keepAlive` while it uploads (`typingThrottle`).
 */
export function useTypingSender(channelId: string, threadId?: string) {
  const { connection } = useRealtime();
  const throttle = useMemo(() => typingFrames(), []);
  return (text?: string, kind?: TypingKind, keepAlive?: boolean, agentId?: string) => {
    if (!connection) return;
    const frame = throttle(Date.now(), text, kind, keepAlive, agentId);
    if (frame) connection.sendTyping(channelId, threadId, kind, agentId, frame === "hint");
  };
}

/** Sends a single private prewarm hint when entering a conversation with a Claude Code agent (never broadcasts typing). */
export function usePrewarmHint(channelId: string, threadId: string | undefined, agentId: string | undefined) {
  const { connection } = useRealtime();
  useEffect(() => {
    if (!connection || !agentId) return;
    connection.sendTyping(channelId, threadId, "typing", agentId, true);
  }, [connection, channelId, threadId, agentId]);
}

export function useDismissRun() {
  return useRealtime().streams.dismiss;
}

/** What the live view shows of an agent's browser (ADR 0040 §7). */
export interface BrowserLiveState {
  frame: BrowserFrame | null;
  status: BrowserLiveStatus | null;
  /** Why nothing is shown now (cleared by the next frame or status). */
  unavailable: { reason: BrowserLiveUnavailable; message?: string } | null;
  ended: boolean;
  /** How it ended (cleared with `ended`): Parar says who and when. */
  endedBy: { reason: "stopped" | "closed" | "error"; userId?: string; at?: string } | null;
  /** The last refusal (`not_in_control`, `forbidden`, …). */
  error: string | null;
  /** How many came, for what says each one: the same refusal again leaves `error` as it was. */
  errors: number;
  /** Where the agent's pointer last went on the page; `n` counts its gestures (two clicks on one point are two). */
  pointer: CountedPointer | null;
}

const EMPTY_LIVE: BrowserLiveState = {
  frame: null,
  status: null,
  unavailable: null,
  ended: false,
  endedBy: null,
  error: null,
  errors: 0,
  pointer: null,
};

/**
 * Watches an agent's browser on the org's socket while mounted (`enabled`):
 * frames, who is in control, and why it can't be shown. Watches again when
 * the socket reconnects, and on `retry`. `sendInput` is for the person in control.
 * `maxFps`: the frames a second this view needs (`BROWSER_FPS.preview` for a small picture; none for the stream's
 * own rate), changed in place, never with a new watch (ADR 0040 §7.1).
 */
export function useBrowserLive(agentId: string, enabled = true, maxFps?: number) {
  const { connection } = useRealtime();
  const [state, setState] = useState<BrowserLiveState>(EMPTY_LIVE);
  const liveRef = useRef<ReturnType<typeof createBrowserLiveConnection> | null>(null);
  // The rate when the watch starts; a change later goes through `setMaxFps`.
  const fps = useRef(maxFps);
  fps.current = maxFps;
  useEffect(() => {
    if (!connection || !enabled) return;
    setState(EMPTY_LIVE);
    const live = createBrowserLiveConnection({
      send: (frame) => connection.sendBrowserFrame(frame),
      // Shared per socket: the card, the bar and the full view of one agent are one watch.
      watcher: connection.browserWatcher,
      agentId,
      maxFps: fps.current,
      // An answer means the watch went through: an earlier refusal (too many browsers) no longer holds.
      onFrame: (frame) =>
        setState((s) => ({ ...s, frame, unavailable: null, ended: false, endedBy: null, error: null })),
      onStatus: (status) =>
        setState((s) => ({ ...s, status, unavailable: null, ended: false, endedBy: null, error: null })),
      onPointer: (pointer) => setState((s) => ({ ...s, pointer: nextPointer(s.pointer, pointer) })),
      onUnavailable: (reason, message) =>
        setState((s) => ({ ...s, unavailable: { reason, ...(message ? { message } : {}) } })),
      onEnded: (reason, _message, by) =>
        setState((s) => ({
          ...s,
          ended: true,
          // A stop says who; a later "closed" from the same stop keeps it.
          endedBy: reason === "stopped" || s.endedBy?.reason !== "stopped" ? { reason, ...by } : s.endedBy,
        })),
      onError: (code) => setState((s) => ({ ...s, error: code, errors: s.errors + 1 })),
    });
    liveRef.current = live;
    const off = connection.onBrowserFrame((frame) => live.handleMessage(frame));
    // Watch once the socket is open, and again after every reconnect (the server forgets the watch).
    // A view that mounted before the socket opened starts here (start is a no-op once started).
    const offStatus = connection.onStatus((status) => {
      if (status === "open") {
        live.start();
        live.resume();
      }
    });
    if (connection.isOpen) live.start();
    return () => {
      off();
      offStatus();
      live.close();
      liveRef.current = null;
    };
  }, [connection, agentId, enabled]);
  useEffect(() => {
    liveRef.current?.setMaxFps(maxFps);
  }, [maxFps]);
  const sendInput = useCallback((events: BrowserInputEvent[]) => liveRef.current?.sendInput(events) ?? false, []);
  const retry = useCallback(() => liveRef.current?.retry(), []);
  return { ...state, sendInput, retry };
}

/**
 * Where the agent's pointer last went on its desktop (ADR 0062), while this view shows that screen: the server
 * sends it to whoever has the screen open. `n` counts its gestures.
 */
export function useDesktopPointer(agentId: string, enabled = true) {
  const { connection } = useRealtime();
  const shared = useSeat(agentId) !== undefined;
  const [pointer, setPointer] = useState<BrowserLiveState["pointer"]>(null);
  useEffect(() => {
    setPointer(null);
    if (!connection || !enabled) return;
    return connection.onUserEvent((event) => {
      const to = desktopPointerOf(event, agentId, shared);
      if (to) setPointer((was) => nextPointer(was, to));
    });
  }, [connection, agentId, enabled, shared]);
  return pointer;
}
