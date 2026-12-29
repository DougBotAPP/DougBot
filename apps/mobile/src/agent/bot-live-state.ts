/**
 * Mobile live bot state store (docs/adr/doug-0083-bot-alive.md).
 *
 * Bridges active channel `StreamsState` (`apps/mobile/src/features/chat/live.ts`) to every mounted `AgentFace` on the
 * phone using `@dougbot/client`'s `botStateIn` and `createFinishTracker` (4000 ms `terminou` celebration hop).
 *
 * `useAgentLiveBotState` returns a single primitive string via `useSyncExternalStore`, so a run update for one agent
 * never triggers re-renders on any other agent's face in a 200-row conversation list or chat timeline.
 */
import { type BotKitState, createFinishTracker } from "@dougbot/client/lib/bot-state";
import { botStateIn, type RunBotState, type StreamsState } from "@dougbot/client/realtime/streams";
import { useSyncExternalStore } from "react";

const channelStreams = new Map<string, StreamsState>();
/** Last known `botStateIn` per `(channelId, agentId)` so transitions out of work trigger `terminou`. */
const lastChannelAgentState = new Map<string, Map<string, RunBotState>>();
const listeners = new Set<() => void>();
const finishTracker = createFinishTracker();

const notify = () => {
  for (const l of listeners) l();
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  const stopFinish = finishTracker.subscribe(listener);
  return () => {
    listeners.delete(listener);
    stopFinish();
  };
};

const BOT_RANK: Record<RunBotState, number> = { pensando: 1, trabalhando: 2, pedindo: 3 };

/** Subscribes to live bot state transitions (fires only when an agent's derived `RunBotState` or celebration changes). */
export const subscribeBotLiveState = subscribe;

/** Reads an agent's active run state from the published channel streams in O(1) (optionally scoped to one channel). */
export function liveRunBotStateOf(agentId: string, channelId?: string): RunBotState | null {
  if (channelId) {
    return lastChannelAgentState.get(channelId)?.get(agentId) ?? null;
  }
  let best: RunBotState | null = null;
  for (const byAgent of lastChannelAgentState.values()) {
    const state = byAgent.get(agentId);
    if (state && (!best || BOT_RANK[state] > BOT_RANK[best])) best = state;
  }
  return best;
}

/** Publishes a channel's latest `StreamsState` and tracks finish transitions for the celebration hop (`terminou`). */
export function publishChannelStreams(channelId: string, streams: StreamsState, now = Date.now()): void {
  const prevByAgent = lastChannelAgentState.get(channelId);
  const runs = Object.values(streams.runs);
  let hasChannelRun = false;
  for (let i = 0; i < runs.length; i++) {
    if (runs[i]?.channelId === channelId) {
      hasChannelRun = true;
      break;
    }
  }
  channelStreams.set(channelId, streams);
  if (!hasChannelRun && (!prevByAgent || prevByAgent.size === 0)) return;

  const nextByAgent = new Map<string, RunBotState>();
  const agentIds = new Set<string>(prevByAgent?.keys());
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i];
    if (r && r.channelId === channelId) agentIds.add(r.agentId);
  }
  const transitions: [agentId: string, prev: RunBotState | null, next: RunBotState | null][] = [];
  for (const agentId of agentIds) {
    const prev = prevByAgent?.get(agentId) ?? null;
    const next = botStateIn(streams, agentId, channelId);
    if (next) nextByAgent.set(agentId, next);
    if (prev !== next) transitions.push([agentId, prev, next]);
  }
  if (transitions.length === 0) return;

  if (nextByAgent.size > 0) {
    lastChannelAgentState.set(channelId, nextByAgent);
  } else {
    lastChannelAgentState.delete(channelId);
  }
  let notifiedByFinish = false;
  for (const [agentId, prev, next] of transitions) {
    if (finishTracker.onTransition(agentId, prev, next, now)) notifiedByFinish = true;
  }
  if (!notifiedByFinish) notify();
}

/** Removes a channel's streams when its screen unmounts (without triggering false celebration hops). */
export function clearChannelStreams(channelId: string): void {
  if (!channelStreams.has(channelId)) return;
  const hadActive = (lastChannelAgentState.get(channelId)?.size ?? 0) > 0;
  channelStreams.delete(channelId);
  lastChannelAgentState.delete(channelId);
  if (hadActive) notify();
}

/** Snapshot of an agent's live run or celebration state (`""` when neither). */
function snapshotOf(agentId: string | null | undefined, channelId?: string): BotKitState | "" {
  if (!agentId) return "";
  const run = liveRunBotStateOf(agentId, channelId);
  if (run) return run;
  return finishTracker.isFinished(agentId) ? "terminou" : "";
}

/**
 * React hook returning the agent's live run state (`pensando` / `trabalhando` / `pedindo`), recent finish
 * celebration (`terminou`), or `null` when idle. Only re-renders when THIS agent's derived state string changes.
 */
export function useAgentLiveBotState(agentId: string | null | undefined, channelId?: string): BotKitState | null {
  const value = useSyncExternalStore<BotKitState | "">(
    subscribe,
    () => snapshotOf(agentId, channelId),
    () => "",
  );
  return value === "" ? null : value;
}

/** Resets all published streams and celebration timers (tests). */
export function resetBotLiveState(): void {
  channelStreams.clear();
  lastChannelAgentState.clear();
  finishTracker.reset();
  notify();
}
