/**
 * Mobile live bot state store (docs/adr/doug-0083-bot-alive.md).
 *
 * Bridges active channel `StreamsState` (`apps/mobile/src/features/chat/live.ts`) to every mounted `AgentFace` on the
 * phone using `@dougbot/client`'s `botStateOfRun` and `createFinishTracker` (4000 ms `terminou` celebration hop).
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
  strongerBotState,
} from "@dougbot/client";
import { keyedListeners } from "@dougbot/client/lib/keyed-listeners";
import { useCallback, useSyncExternalStore } from "react";

type Faces = Map<string, RunBotState>;
const byChannel = new Map<string, Faces>();
let aggregate: Faces | undefined;
const listeners = keyedListeners<string>();
const finishTracker = createFinishTracker();
listeners.attach((id, notify) => finishTracker.subscribe(notify, id));

export const subscribeLiveBotState = listeners.subscribe;

function include(faces: Faces, id: string, state: RunBotState) {
  faces.set(id, strongerBotState(faces.get(id), state));
}

export function liveRunBotStateOf(agentId: string, channelId?: string): RunBotState | null {
  if (channelId) return byChannel.get(channelId)?.get(agentId) ?? null;
  if (!aggregate) {
    aggregate = new Map();
    for (const faces of byChannel.values()) for (const [id, state] of faces) include(aggregate, id, state);
  }
  return aggregate.get(agentId) ?? null;
}

// Keep only the states shown by mounted faces. Drafts change much more often than these do.
export function publishChannelStreams(channelId: string, streams: StreamsState, now = Date.now()): void {
  const previous = byChannel.get(channelId);
  const next: Faces = new Map();
  for (const run of Object.values(streams.runs)) {
    if (run.channelId !== channelId) continue;
    const state = botStateOfRun(run);
    if (state) include(next, run.agentId, state);
  }
  if (next.size === (previous?.size ?? 0) && [...next].every(([id, state]) => previous?.get(id) === state)) return;
  if (next.size) byChannel.set(channelId, next);
  else byChannel.delete(channelId);
  aggregate = undefined;
  if (previous)
    for (const [id, state] of previous) {
      // Leaving work already notifies this agent through the finish tracker.
      if (!next.has(id) && !finishTracker.onTransition(id, state, null, now)) listeners.notify(id);
    }
  for (const [id, state] of next) if (previous?.get(id) !== state) listeners.notify(id);
}

/** Unmounting a conversation does not finish its runs. */
export function clearChannelStreams(channelId: string): void {
  const previous = byChannel.get(channelId);
  if (!previous) return;
  byChannel.delete(channelId);
  aggregate = undefined;
  for (const id of previous.keys()) listeners.notify(id);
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
    useCallback((read: () => void) => (agentId ? subscribeLiveBotState(agentId, read) : () => {}), [agentId]),
    () => snapshotOf(agentId, channelId),
    () => "",
  );
  return value === "" ? null : value;
}

/** Resets all published streams and celebration timers (tests). */
export function resetBotLiveState(): void {
  byChannel.clear();
  aggregate = undefined;
  finishTracker.reset();
}
