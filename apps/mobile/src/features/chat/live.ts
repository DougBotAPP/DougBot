import {
  ApiError,
  applyConsultEvent,
  applyReplyEvent,
  applyTypingEvent,
  type ChannelEvent,
  type ConsultsState,
  cacheReceipts,
  catchUpChannel,
  consultSeeds,
  consultsIn,
  dismissRun,
  emptyStreams,
  expectReplies,
  expireReplies,
  expireTyping,
  keys,
  type LiveConsult,
  type LiveRun,
  type Message,
  markStopping,
  type OpenConsult,
  openConversation,
  PROVISIONAL_TTL_MS,
  type ReceiptsState,
  reconcileChannelWorks,
  reconcileConsults,
  reconcileRuns,
  runsInChannel,
  type StreamsState,
  seedReceipts,
  staleProvisional,
  type TypingKind,
  type TypingState,
  typingFrames,
  unavailableReplies,
  unmarkStopping,
  useApi,
} from "@dougbot/client";
import { type AgentUnavailableEvent, isAgentUnavailable } from "@dougbot/client/lib/audience";
import { playSound } from "@dougbot/client/lib/sounds";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";
import { clearChannelStreams, publishChannelStreams } from "@/agent/bot-live-state";
import { useConnection, useMeId } from "../shared/hooks";
import { applyToCache } from "./live-cache";

export { cacheContinued } from "./live-cache";

import { watchActiveRuns } from "./runs-check";

/**
 * A conversation, live: subscribes to its channel while the screen is open,
 * keeps the message caches current (new messages, reactions, approvals,
 * agents' questions and secret requests, threads, missions) and holds the runs in progress (streaming text, who is
 * working, agents asking agents), who is typing, and the agents' receipts on people's messages (who saw it,
 * who answers; `receipts.ts`, as on the web). The database stays the truth: on open and after a reconnect the
 * active runs come from the server, and the lists' receipts seed the rest.
 */

interface LiveState {
  streams: StreamsState;
  consults: ConsultsState;
  receipts: ReceiptsState;
  /** Who is typing (`user.typing`), only while it lasts: what ran out is swept on time. */
  typing: TypingState;
  /** Agents I named here that won't answer me (`agent.unavailable`): only for me, never stored. */
  notices: AgentUnavailableEvent[];
}

type Action =
  | { type: "event"; event: ChannelEvent; at: number }
  | { type: "reconcile"; channelId: string; active: Parameters<typeof reconcileRuns>[2]; at: number; askedAt: number }
  | { type: "consults"; channelId: string; open: OpenConsult[]; at: number; askedAt: number }
  | { type: "expect"; channelId: string; threadId: string; messageId: string; agentIds: string[]; at: number }
  /** `before`: the receipts when the read was asked for; one that hasn't changed since takes the read as it is. */
  | { type: "seed"; messages: readonly Message[]; before?: ReceiptsState }
  | { type: "stopping"; runId: string; byUserId: string }
  | { type: "unstopping"; runId: string }
  | { type: "dismiss"; runId: string }
  | { type: "sweep"; at: number }
  | { type: "typed"; at: number }
  | { type: "unavailable"; event: AgentUnavailableEvent };

export { PROVISIONAL_TTL_MS };

function reduce(state: LiveState, action: Action): LiveState {
  switch (action.type) {
    case "event": {
      const { event } = action;
      const { streams, receipts } = applyReplyEvent(state, event, action.at);
      const consults = applyConsultEvent(state.consults, event, action.at);
      const typing = applyTypingEvent(state.typing, event, action.at);
      // An event that changes none of them doesn't re-render.
      return streams === state.streams &&
        consults === state.consults &&
        receipts === state.receipts &&
        typing === state.typing
        ? state
        : { ...state, streams, consults, receipts, typing };
    }
    // The agent won't answer me: its "pensando…" on that message goes, and the line says why, once per agent in the visible conversation.
    case "unavailable": {
      const e = action.event;
      const notices = [...state.notices.filter((n) => n.agentId !== e.agentId || n.threadId !== e.threadId), e];
      return {
        ...state,
        notices,
        ...unavailableReplies(state, e.channelId, [e]),
      };
    }
    case "typed": {
      const typing = expireTyping(state.typing, action.at);
      return typing === state.typing ? state : { ...state, typing };
    }
    case "seed": {
      const receipts = seedReceipts(state.receipts, action.messages, action.before);
      return receipts === state.receipts ? state : { ...state, receipts };
    }
    case "reconcile":
      return {
        ...state,
        streams: reconcileRuns(state.streams, action.channelId, action.active, action.at, action.askedAt),
      };
    case "consults":
      return {
        ...state,
        consults: reconcileConsults(state.consults, action.channelId, action.open, action.askedAt, action.at),
      };
    case "expect":
      return { ...state, ...expectReplies(state, action, action.at, state.notices) };
    case "stopping":
      return { ...state, streams: markStopping(state.streams, action.runId, action.byUserId) };
    case "unstopping":
      return { ...state, streams: unmarkStopping(state.streams, action.runId) };
    case "dismiss":
      return { ...state, streams: dismissRun(state.streams, action.runId) };
    case "sweep": {
      const swept = expireReplies(state, action.at);
      return swept ? { ...state, streams: swept.streams, receipts: swept.receipts } : state;
    }
  }
}

export interface ChatLive {
  /** Runs in this channel, oldest first. */
  runs: LiveRun[];
  /** Agents asking agents right now. */
  consults: LiveConsult[];
  /** Agents' receipts on people's messages, by message id (`receiptView` reads one). */
  receipts: ReceiptsState;
  /** Right after sending: "pensando…" for the agents that will answer (an agent DM), on `messageId`'s receipt too. */
  expect: (threadId: string, agentIds: string[], messageId?: string) => void;
  /** Messages loaded over HTTP: their receipts (`message.receipts`) start or catch up. */
  seed: (messages: readonly Message[]) => void;
  /** My message just sent where agents may pick it up: the clock until the router decides. */
  picking: (messageId: string) => void;
  /** "Parar" (as on the web): "Parando…" until the run's event; a run that already ended just leaves. */
  stop: (runId: string, byUserId: string) => void;
  /** Who is typing or recording now (`typingIn` reads it for the conversation or one of its threads). */
  typing: TypingState;
  /**
   * "I'm typing" (or `voice`: recording, with `keepAlive` while it uploads) here or in a thread, throttled (at most one
   * frame every 3 s, `typingThrottle`).
   */
  sendTyping: (
    threadId: string | null,
    text?: string,
    kind?: TypingKind,
    keepAlive?: boolean,
    agentId?: string,
  ) => void;
  /** Agents I named here that won't answer me, newest last (`agent.unavailable`). */
  notices: AgentUnavailableEvent[];
}

export function useChatLive(orgId: string, channelId: string, enabled: boolean): ChatLive {
  const connection = useConnection();
  const qc = useQueryClient();
  const api = useApi();
  const [state, dispatch] = useReducer(reduce, {
    streams: emptyStreams,
    consults: {},
    receipts: {},
    typing: {},
    notices: [],
  });
  const stateRef = useRef(state);
  stateRef.current = state;
  const meId = useMeId();
  const meRef = useRef(meId);
  meRef.current = meId;

  // Questions agents asked from here still out (the "asking…" line), listed with the active runs.
  useEffect(
    () =>
      consultSeeds.subscribe((id, open, askedAt) => {
        if (id === channelId) dispatch({ type: "consults", channelId, open, at: Date.now(), askedAt });
      }),
    [channelId],
  );

  // On open and after every reconnect: the server's active runs replace what we guessed. The channel's events reach
  // us only once the server confirms its subscription (the first, and after every reconnect): then the runs are
  // checked again and what the lists missed before then (an answer posted while the conversation opened) is added.
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    const check = () => {
      const askedAt = Date.now();
      api.agents
        .activeRuns(orgId, channelId)
        .then((active) => {
          if (!alive || !active) return;
          dispatch({ type: "reconcile", channelId, active, at: Date.now(), askedAt });
          void reconcileChannelWorks(api, qc, orgId, channelId, active, askedAt);
        })
        .catch(() => {});
    };
    // The conversation's lists are read again by the provider's `refreshAll`, with every other: asking here too would
    // throw that read away and start it over.
    const off = connection?.onReconnect(check);
    // Once on opening, not twice: the subscription's confirmation asks (`watchActiveRuns`).
    const offSubscribed = watchActiveRuns(connection, channelId, check, () => {
      const before = stateRef.current.receipts;
      void catchUpChannel(api, qc, orgId, channelId).then((read) => {
        if (!alive) return;
        dispatch({ type: "seed", messages: read, before });
        cacheReceipts(qc, orgId, channelId, read);
      });
      // The lines of its computers too: a `computer.queue` it missed leaves a wait's place unsaid.
      void qc.invalidateQueries({ queryKey: [...keys.machines(orgId), "queue"] });
    });
    return () => {
      alive = false;
      off?.();
      offSubscribed();
    };
  }, [api, connection, enabled, orgId, channelId, qc]);

  // On my own topic, as on the web: an agent my message here named won't answer me.
  useEffect(() => {
    if (!connection || !enabled) return;
    return connection.onUserEvent((event) => {
      if (isAgentUnavailable(event) && event.channelId === channelId) dispatch({ type: "unavailable", event });
    });
  }, [connection, enabled, channelId]);

  useEffect(() => {
    if (!connection || !enabled) return;
    const close = openConversation(qc, orgId, channelId);
    const off = connection.subscribe(channelId, (event) => {
      // The server sends my own typing back to me too: never shown, so it never redraws.
      if (event.type === "user.typing" && event.userId === meRef.current) return;
      dispatch({ type: "event", event, at: Date.now() });
      applyToCache(qc, orgId, channelId, event);
    });
    // Left, or the app went to the background: shown again, it reads what it missed, as on the web.
    return () => {
      off();
      close();
    };
  }, [connection, enabled, orgId, channelId, qc]);

  // Safety net, as on the web: a "pensando…" the server never confirmed doesn't spin forever; the
  // conversation resyncs instead (checked every 5 s while there is one).
  const hasProvisional = Object.values(state.streams.runs).some((r) => r.provisional && r.channelId === channelId);
  useEffect(() => {
    if (!hasProvisional) return;
    const timer = setInterval(() => {
      const at = Date.now();
      if (staleProvisional(stateRef.current.streams, at, PROVISIONAL_TTL_MS).length === 0) return;
      dispatch({ type: "sweep", at });
      void qc.invalidateQueries({ queryKey: ["org", orgId, "channel", channelId] });
    }, 5000);
    return () => clearInterval(timer);
  }, [hasProvisional, qc, orgId, channelId]);

  // Someone who stops typing without sending leaves the line when their last frame runs out.
  const typingEnds = Math.min(...Object.values(state.typing[channelId] ?? {}).map((x) => x.until));
  useEffect(() => {
    if (!Number.isFinite(typingEnds)) return;
    // A beat past the end, so the sweep never runs a hair early and finds it still on.
    const timer = setTimeout(
      () => dispatch({ type: "typed", at: Date.now() }),
      Math.max(0, typingEnds - Date.now()) + 50,
    );
    return () => clearTimeout(timer);
  }, [typingEnds]);
  const throttle = useMemo(() => typingFrames(), []);
  const sendTyping = useCallback(
    (threadId: string | null, text?: string, kind?: TypingKind, keepAlive?: boolean, agentId?: string) => {
      if (!connection) return;
      const frame = throttle(Date.now(), text, kind, keepAlive, agentId);
      if (frame) connection.sendTyping(channelId, threadId, kind, agentId, frame === "hint");
    },
    [connection, channelId, throttle],
  );

  const expect = useCallback(
    (threadId: string, agentIds: string[], messageId: string = threadId) => {
      if (agentIds.length > 0) dispatch({ type: "expect", channelId, threadId, messageId, agentIds, at: Date.now() });
    },
    [channelId],
  );
  const seed = useCallback((messages: readonly Message[]) => dispatch({ type: "seed", messages }), []);
  // My message just sent where agents may pick it up: the clock at once, as the router's own `message.routing` says.
  const picking = useCallback(
    (messageId: string) =>
      dispatch({
        type: "event",
        event: { type: "message.routing", channelId, messageId, step: "plan" },
        at: Date.now(),
      }),
    [channelId],
  );

  const stop = useCallback(
    (runId: string, byUserId: string) => {
      dispatch({ type: "stopping", runId, byUserId });
      playSound("stop");
      api.agents.cancelRun(orgId, runId).catch((err: unknown) => {
        // 409 `run_finished`: it ended on its own meanwhile; its message is on the way (or already here).
        if (err instanceof ApiError && err.status === 409) {
          dispatch({ type: "dismiss", runId });
          void qc.invalidateQueries({ queryKey: ["org", orgId, "channel", channelId] });
        } else dispatch({ type: "unstopping", runId });
      });
    },
    [api, orgId, channelId, qc],
  );

  // Publish live run state so every AgentFace (header, working line, messages, lists) reflects `botStateIn` and
  // celebrates `terminou` when a run finishes (docs/adr/doug-0083-bot-alive.md).
  useEffect(() => {
    publishChannelStreams(channelId, state.streams);
  }, [channelId, state.streams]);
  useEffect(() => () => clearChannelStreams(channelId), [channelId]);

  // Each list keeps its identity until its own part changes: someone typing redraws the line, not the timeline.
  const runs = useMemo(() => runsInChannel(state.streams, channelId), [state.streams, channelId]);
  const consults = useMemo(() => consultsIn(state.consults, channelId), [state.consults, channelId]);
  return useMemo(
    () => ({
      runs,
      consults,
      receipts: state.receipts,
      expect,
      seed,
      picking,
      stop,
      typing: state.typing,
      sendTyping,
      notices: state.notices,
    }),
    [runs, consults, state.receipts, state.typing, expect, seed, picking, stop, sendTyping, state.notices],
  );
}
