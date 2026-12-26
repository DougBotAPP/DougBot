/**
 * Mobile live bot state store (docs/adr/doug-0083-bot-alive.md).
 *
 * Bridges active channel `StreamsState` (`apps/mobile/src/features/chat/live.ts`) to every mounted `AgentFace` on the
 * phone using `@dougbot/client`'s `botStateIn` and `createFinishTracker` (4000 ms `terminou` celebration hop).
 *
 * `useAgentLiveBotState` returns a single primitive string via `useSyncExternalStore`, so a run update for one agent
 * never triggers re-renders on any other agent's face in a 200-row conversation list or chat timeline.
 */
import {
  type BotKitState,
  botStateOfRun,
  createFinishTracker,
  type RunBotState,
  type StreamsState,
} from "@dougbot/client";
import { useSyncExternalStore } from "react";

/** Derived `RunBotState` per `(channelId, agentId)` so transitions out of work trigger `terminou`. */
const lastChannelAgentState = new Map<string, Map<string, RunBotState>>();
/** O(1) highest-priority `RunBotState` across all active channels per `agentId`. */
const globalStateByAgent = new Map<string, RunBotState>();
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

function recomputeGlobalState(agentId: string): void {
  let best: RunBotState | null = null;
  for (const channelMap of lastChannelAgentState.values()) {
    const state = channelMap.get(agentId);
    if (state && (!best || BOT_RANK[state] > BOT_RANK[best])) best = state;
  }
  if (best) globalStateByAgent.set(agentId, best);
  else globalStateByAgent.delete(agentId);
}

/** Reads an agent's active run state from the published channel streams in O(1) (optionally scoped to one channel). */
export function liveRunBotStateOf(agentId: string, channelId?: string): RunBotState | null {
  if (channelId) return lastChannelAgentState.get(channelId)?.get(agentId) ?? null;
  return globalStateByAgent.get(agentId) ?? null;
}

/**
 * Publishes a channel's latest `StreamsState` and tracks finish transitions for the celebration hop (`terminou`).
 * Diffs `prevByAgent` vs `nextByAgent` so steady streaming deltas that do not change any agent's kit state emit
 * zero subscriber notifications.
 */
export function publishChannelStreams(channelId: string, streams: StreamsState, now = Date.now()): void {
  const prevByAgent = lastChannelAgentState.get(channelId);
  const nextByAgent = new Map<string, RunBotState>();
  for (const r of Object.values(streams.runs)) {
    if (r.channelId !== channelId) continue;
    const state = botStateOfRun(r);
    if (!state) continue;
    const cur = nextByAgent.get(r.agentId);
    if (!cur || BOT_RANK[state] > BOT_RANK[cur]) nextByAgent.set(r.agentId, state);
  }
  let changed: string[] | null = null;
  if (prevByAgent) {
    for (const [agentId, prev] of prevByAgent) {
      const next = nextByAgent.get(agentId) ?? null;
      if (next !== prev) {
        if (!changed) changed = [];
        changed.push(agentId);
        finishTracker.onTransition(agentId, prev, next, now);
      }
    }
  }
  for (const [agentId, next] of nextByAgent) {
    const prev = prevByAgent?.get(agentId) ?? null;
    if (prev !== next && !prevByAgent?.has(agentId)) {
      if (!changed) changed = [];
      changed.push(agentId);
      finishTracker.onTransition(agentId, prev, next, now);
    }
  }
  if (!changed) return;
  if (nextByAgent.size > 0) lastChannelAgentState.set(channelId, nextByAgent);
  else lastChannelAgentState.delete(channelId);
  for (let i = 0; i < changed.length; i++) recomputeGlobalState(changed[i] as string);
  notify();
}

/** Removes a channel's streams when its screen unmounts (without triggering false celebration hops). */
export function clearChannelStreams(channelId: string): void {
  const prevByAgent = lastChannelAgentState.get(channelId);
  if (!prevByAgent) return;
  lastChannelAgentState.delete(channelId);
  for (const agentId of prevByAgent.keys()) recomputeGlobalState(agentId);
  notify();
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
  lastChannelAgentState.clear();
  globalStateByAgent.clear();
  finishTracker.reset();
  notify();
}
