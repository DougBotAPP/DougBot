/**
 * Shared contract between the desktop main process, its widget preload and the widget surface page
 * (docs/adr/doug-0191-douggy-widgets.md and docs/adr/doug-0192-douggy-widgets-desktop.md).
 */
import type { HomeWidgetSpec, StateFieldDef } from "@dougbot/ui/home-widgets";

export type WidgetSizePreset = "p" | "m" | "g" | "xl";

export interface WidgetSize {
  width: number;
  height: number;
  label: string;
}

/** Preset content sizes in logical pixels; the person may also drag the corner freely. */
export const WIDGET_SIZES: Readonly<Record<WidgetSizePreset, WidgetSize>> = {
  p: { width: 236, height: 272, label: "Pequeno" },
  m: { width: 384, height: 430, label: "Médio" },
  g: { width: 384, height: 548, label: "Grande" },
  xl: { width: 412, height: 688, label: "Extra grande" },
};

export const WIDGET_MIN_WIDTH = 224;
export const WIDGET_MIN_HEIGHT = 236;
export const WIDGET_MAX_WIDTH = 840;
export const WIDGET_MAX_HEIGHT = 980;

export interface WidgetBounds {
  x?: number;
  y?: number;
  width: number;
  height: number;
}

export interface WidgetAnswer {
  text: string;
  at: string;
  expiresAt: string;
}

/** Subset of the runtime snapshot the desktop surface draws. */
export interface WidgetSnapshot {
  id: string;
  title: string;
  titleText: string;
  specRev: number;
  manifestRev: number;
  permissionRev: number;
  status: string;
  failureCode?: string | null;
  failureDetail?: string | null;
  spec: HomeWidgetSpec;
  data: Record<string, unknown>;
  stateSchema: Record<string, StateFieldDef>;
  state: Record<string, unknown>;
  stateRev: number;
  summary: string;
  updatedAt: string;
  refreshAfter: string;
  answer: WidgetAnswer | null;
  theme: "dark" | "light";
  permission: string;
  permissionRequired: boolean;
  locked: boolean;
  questionCount?: number;
  questionLimit?: number;
}

export type WidgetPhase = "active" | "unauthorized" | "inactive" | "deleted" | "error";
export type WidgetDisplayStatus = "loading" | "ready" | "offline" | "unauthorized" | "inactive" | "error";

export interface WidgetSurfaceState {
  widgetId: string;
  orgId: string;
  server: string;
  title: string;
  icon: string;
  active: boolean;
  status: WidgetDisplayStatus;
  snapshot: WidgetSnapshot | null;
  state: Record<string, unknown>;
  stateRev: number;
  queueCount: number;
  syncing: boolean;
  offline: boolean;
  error: string | null;
  syncedAt: string | null;
  size: WidgetSizePreset;
  theme: "dark" | "light";
  pinned: boolean;
  answer: WidgetAnswer | null;
  questionCount: number;
  questionLimit: number;
}

export interface WidgetUserOp {
  path: string;
  op: "inc" | "dec" | "set" | "toggle" | "push" | "remove";
  value?: unknown;
  by?: number;
}

export interface WidgetActionResponse {
  status: "done" | "pending_confirmation" | "pending_approval" | "refused";
  message: string;
  requiresConfirm?: boolean;
  state?: Record<string, unknown>;
  stateRev?: number;
  dataPatch?: Record<string, unknown>;
}

export interface WidgetAskResponse {
  answer: string;
  at: string;
  expiresAt: string;
  used: number;
  limit: number;
}

export interface DesktopWidgetInfo {
  widgetId: string;
  orgId: string;
  active: boolean;
  title: string;
  icon: string;
  size: WidgetSizePreset;
  theme: "dark" | "light";
  pinned: boolean;
  pausedAt?: string | null;
}

export const WIDGET_CHANNELS = {
  invoke: "home-widgets:invoke",
  state: "home-widgets:state",
} as const;

export const WIDGET_BRIDGE_COMMANDS = [
  "state",
  "op",
  "ask",
  "action",
  "openExternal",
  "management",
  "resize",
  "resizeStart",
  "resizeEnd",
] as const;

export type WidgetBridgeCommand = (typeof WIDGET_BRIDGE_COMMANDS)[number];

export interface WidgetBridgeApi {
  invoke(cmd: WidgetBridgeCommand, args?: Record<string, unknown>): Promise<unknown>;
  onState(listener: (state: WidgetSurfaceState) => void): () => void;
}
