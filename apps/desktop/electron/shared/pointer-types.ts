export interface ScreenHitRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenHitTarget {
  app: string;
  bundleId?: string;
  windowTitle?: string;
  role?: string;
  label?: string;
  text?: string;
  selection?: string;
  surroundingText?: string;
  rect: ScreenHitRect;
}

export type PointerOpenMode = "pointing" | "quick";

export interface PointerOpenPayload {
  mode: PointerOpenMode;
  display: ScreenHitRect;
  cursor: { x: number; y: number };
}

export interface PointerAgent {
  id: string;
  name: string;
  handle: string;
  isRightHand: boolean;
  look?: { color?: string; eyes?: string; accessory?: string };
}

export interface PointerWorkspace {
  server: string;
  orgId: string;
  orgName: string;
  agents: PointerAgent[];
}

export interface PointerTargets {
  workspaces: PointerWorkspace[];
  defaultServer: string | null;
  defaultOrgId: string | null;
  defaultAgentId: string | null;
}

export interface PointerMessage {
  id: string;
  authorType: "person" | "agent" | "system";
  authorId: string;
  authorName: string;
  body: string;
  createdAt: string;
  screen?: { app: string; label?: string; text?: string } | null;
}

export interface PointerPollResult {
  messages: PointerMessage[];
  statusText: string | null;
  working: boolean;
}

export interface PointerAskInput {
  server: string;
  orgId: string;
  agentId: string;
  channelId?: string | null;
  text: string;
  screen?: ScreenHitTarget | null;
  pins?: ScreenHitTarget[] | null;
  captureRect?: ScreenHitRect | null;
}

export interface PointerAskResult {
  server: string;
  orgId: string;
  agentId: string;
  channelId: string;
  messageId: string;
  createdAt: string;
}

export interface PointerTranscribeInput {
  server: string;
  orgId: string;
  agentId: string;
  channelId?: string | null;
  audioBase64: string;
  mimeType: string;
  durationMs: number;
  language?: string;
}

export interface PointerHandoffInput {
  server: string;
  orgId: string;
  orgName?: string;
  agentId: string;
  agentName: string;
  agentLook?: unknown;
  channelId: string;
  text: string;
  label?: string;
}

export interface PointerCreateTaskInput {
  server: string;
  orgId: string;
  agentId?: string | null;
  title: string;
  description?: string;
}

export interface PointerCreateTaskResult {
  id: string;
  number: number;
  title: string;
  path: string;
}
