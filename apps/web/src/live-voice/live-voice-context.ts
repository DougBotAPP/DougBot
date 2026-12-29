import type { Message } from "@dougbot/client";
import { createContext, use, useContext } from "react";
import type { AgentCall } from "./agent-call";
import type { PreviewState, VoicePreviewLike } from "./preview";
import type { RoomCall } from "./room";

/** Reactive live-voice state (changes when voice availability resolves or a call starts/ends). */
export interface LiveVoiceState {
  /**
   * Calls with agents and Ouvir work in this workspace (its key, the owner's, the wallet or the house voice). False
   * also while the server's answer hasn't come (`known`): a gate that refuses must wait for it, `callAgentOr`.
   */
  available: boolean;
  /** The server answered whether live voice works here (the voice code loads after the app, so not at first). */
  known: boolean;
  room: RoomCall | null;
  roomChannel: string | null;
  agentCall: AgentCall | null;
}

/** Stable live-voice actions that never change identity across state transitions or post-boot hydration. */
export interface LiveVoiceActions {
  startRoom(
    channelId: string,
    agentIds: string[],
    title: string,
    options?: { topic?: string | null; invite?: string[] },
  ): void;
  /** A call with one agent from its conversation: the agent works behind its voice. */
  callAgent(agentId: string, channelId: string): void;
  /**
   * The call button's press: the call once the server says live voice works here, else `needsKey`. Never decided
   * before the answer comes, so a press right after the app opens doesn't say a workspace with a key has none.
   */
  callAgentOr(agentId: string, channelId: string, needsKey: () => void): void;
  listen(message: Message): void;
  /** The voice picker's previews: an agent saying hello in a voice. */
  preview: VoicePreviewLike;
  /** Reads the latest `available` flag without subscribing to reactive voice state transitions. */
  isAvailable(): boolean;
}

export interface LiveVoiceApi extends LiveVoiceState {
  startRoom: LiveVoiceActions["startRoom"];
  callAgent: LiveVoiceActions["callAgent"];
  callAgentOr: LiveVoiceActions["callAgentOr"];
  listen: LiveVoiceActions["listen"];
  preview: VoicePreviewLike;
}

export const IDLE_PREVIEW: PreviewState = { key: null, phase: "idle", error: null };

export const LiveVoiceContext = createContext<LiveVoiceApi | null>(null);
export const LiveVoiceStateContext = createContext<LiveVoiceState | null>(null);
export const LiveVoiceActionsContext = createContext<LiveVoiceActions | null>(null);

export const useLiveVoiceActions = () => useContext(LiveVoiceContext);
export const useLiveVoiceState = () => useContext(LiveVoiceStateContext);

/**
 * Subscribes only to stable live-voice actions so high-fan-out components (like per-message menus)
 * never re-render when `available`, `known`, `room`, `roomChannel`, or `agentCall` change.
 */
export function useLiveVoiceStaticActions(): LiveVoiceActions | null {
  const actions = useContext(LiveVoiceActionsContext);
  if (actions) return actions;
  const legacy = use(LiveVoiceContext);
  if (!legacy) return null;
  return {
    startRoom: legacy.startRoom,
    callAgent: legacy.callAgent,
    callAgentOr: legacy.callAgentOr,
    listen: legacy.listen,
    preview: legacy.preview,
    isAvailable: () => legacy.available,
  };
}
