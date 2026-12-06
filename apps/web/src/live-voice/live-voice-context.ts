import type { Message } from "@dougbot/client";
import { createContext, useContext } from "react";
import type { AgentCall } from "./agent-call";
import type { PreviewState, VoicePreviewLike } from "./preview";
import type { RoomCall } from "./room";

export interface LiveVoiceApi {
  /** Calls with agents and Ouvir work in this workspace (a GPT-Live key). */
  available: boolean;
  room: RoomCall | null;
  roomChannel: string | null;
  startRoom(
    channelId: string,
    agentIds: string[],
    title: string,
    options?: { topic?: string | null; invite?: string[] },
  ): void;
  /** A call with one agent from its conversation: the agent works behind its voice. */
  callAgent(agentId: string, channelId: string): void;
  agentCall: AgentCall | null;
  listen(message: Message): void;
  /** The voice picker's previews: an agent saying hello in a voice. */
  preview: VoicePreviewLike;
}

export const IDLE_PREVIEW: PreviewState = { key: null, phase: "idle", error: null };

export const LiveVoiceContext = createContext<LiveVoiceApi | null>(null);
export const useLiveVoiceActions = () => useContext(LiveVoiceContext);
