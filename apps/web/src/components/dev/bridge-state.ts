import type { DevBridgeOrcaAgent } from "@dougbot/client";

export type BridgeLauncher = "t3" | "orca" | null;
export type BridgeSessionKey = `${"t3" | "orca"}:${string}`;

export interface DevBridgeUiState {
  launcher: BridgeLauncher;
  launcherTouched: boolean;
  expandedSession: BridgeSessionKey | null;
  sessionTouched: boolean;
  reading: BridgeSessionKey | null;
  steering: BridgeSessionKey | null;
  steerDrafts: Partial<Record<BridgeSessionKey, string>>;
  t3Prompt: string;
  orcaPrompt: string;
  orcaAgent: DevBridgeOrcaAgent;
  handoff: { id: string; title: string } | null;
}

export function initialDevBridgeUiState(): DevBridgeUiState {
  return {
    launcher: null,
    launcherTouched: false,
    expandedSession: null,
    sessionTouched: false,
    reading: null,
    steering: null,
    steerDrafts: {},
    t3Prompt: "",
    orcaPrompt: "",
    orcaAgent: "claude",
    handoff: null,
  };
}
