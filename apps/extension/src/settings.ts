/**
 * Extension settings, defaults, parsers, and worker <-> UI port message types.
 * All settings live in `chrome.storage.local` so every surface (service worker, side panel,
 * settings page, onboarding page) stays live-synced via `chrome.storage.onChanged`.
 */

export const SERVER_KEY = "server";
export const AGENT_MODE_KEY = "agentMode";
export const AGENT_WINDOW_KEY = "agentTabWindow";
export const AGENT_GROUPING_KEY = "agentGrouping";
export const AGENT_GROUP_COLLAPSE_KEY = "agentGroupCollapse";
export const AGENT_IDLE_CLOSE_KEY = "agentIdleCloseMinutes";
export const AGENT_MUTE_TABS_KEY = "agentMuteTabs";
export const AGENT_NOTIFY_HANDOFF_KEY = "agentNotifyHandoff";

export const STATUS_PORT = "dougbot-status";
export const AGENTS_PORT = "agents";

export type AgentMode = "approve" | "auto";
export type AgentTabWindow = "current" | "separate";
export type AgentGrouping = "shared" | "agent" | "none";
export type AgentGroupCollapse = "auto" | "off";
export type AgentIdleCloseMinutes = 0 | 10 | 30 | 60;
export type ToggleSetting = "on" | "off";

export interface ExtensionSettings {
  agentMode: AgentMode;
  agentTabWindow: AgentTabWindow;
  agentGrouping: AgentGrouping;
  agentGroupCollapse: AgentGroupCollapse;
  agentIdleCloseMinutes: AgentIdleCloseMinutes;
  agentMuteTabs: ToggleSetting;
  agentNotifyHandoff: ToggleSetting;
}

export const DEFAULT_SETTINGS: ExtensionSettings = {
  agentMode: "auto",
  agentTabWindow: "current",
  agentGrouping: "shared",
  agentGroupCollapse: "auto",
  agentIdleCloseMinutes: 30,
  agentMuteTabs: "on",
  agentNotifyHandoff: "off",
};

export function parseAgentMode(value: unknown): AgentMode {
  return value === "approve" ? "approve" : "auto";
}

export function parseAgentTabWindow(value: unknown): AgentTabWindow {
  return value === "separate" ? "separate" : "current";
}

export function parseAgentGrouping(value: unknown): AgentGrouping {
  if (value === "agent" || value === "none") return value;
  return "shared";
}

export function parseAgentGroupCollapse(value: unknown): AgentGroupCollapse {
  return value === "off" ? "off" : "auto";
}

export function parseAgentIdleClose(value: unknown): AgentIdleCloseMinutes {
  if (value === 0 || value === 10 || value === 30 || value === 60) return value;
  return DEFAULT_SETTINGS.agentIdleCloseMinutes;
}

export function parseToggle(value: unknown, fallback: ToggleSetting): ToggleSetting {
  if (value === "on" || value === "off") return value;
  return fallback;
}

export function parseSettings(raw: Record<string, unknown>): ExtensionSettings {
  return {
    agentMode: parseAgentMode(raw[AGENT_MODE_KEY]),
    agentTabWindow: parseAgentTabWindow(raw[AGENT_WINDOW_KEY]),
    agentGrouping: parseAgentGrouping(raw[AGENT_GROUPING_KEY]),
    agentGroupCollapse: parseAgentGroupCollapse(raw[AGENT_GROUP_COLLAPSE_KEY]),
    agentIdleCloseMinutes: parseAgentIdleClose(raw[AGENT_IDLE_CLOSE_KEY]),
    agentMuteTabs: parseToggle(raw[AGENT_MUTE_TABS_KEY], DEFAULT_SETTINGS.agentMuteTabs),
    agentNotifyHandoff: parseToggle(raw[AGENT_NOTIFY_HANDOFF_KEY], DEFAULT_SETTINGS.agentNotifyHandoff),
  };
}

const SETTINGS_KEYS = [
  AGENT_MODE_KEY,
  AGENT_WINDOW_KEY,
  AGENT_GROUPING_KEY,
  AGENT_GROUP_COLLAPSE_KEY,
  AGENT_IDLE_CLOSE_KEY,
  AGENT_MUTE_TABS_KEY,
  AGENT_NOTIFY_HANDOFF_KEY,
] as const;

const SETTINGS_KEY_SET = new Set<string>(SETTINGS_KEYS);

const storageCache = new Map<string, unknown>();
const storageInflight = new Map<string, Promise<unknown>>();
const keyVersion = new Map<string, number>();
let cachedStorageArea: chrome.storage.Area | undefined;
let cachedCanCache = false;
let cachedSettings: ExtensionSettings | null = null;
const hookedStorageChanges = new WeakSet<object>();

function clearInflight(key: string, promise: Promise<unknown>) {
  if (storageInflight.get(key) === promise) storageInflight.delete(key);
}

function syncStorageBinding(): chrome.storage.Area | null {
  if (typeof chrome === "undefined" || !chrome.storage?.local) return null;
  const local = chrome.storage.local;
  if (local === cachedStorageArea) return local;
  cachedStorageArea = local;
  storageCache.clear();
  storageInflight.clear();
  keyVersion.clear();
  cachedSettings = null;
  const onChanged = chrome.storage.onChanged;
  cachedCanCache = Boolean(onChanged && typeof onChanged.addListener === "function");
  if (cachedCanCache && !hookedStorageChanges.has(onChanged)) {
    hookedStorageChanges.add(onChanged);
    onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      if (typeof chrome !== "undefined" && chrome.storage?.onChanged !== onChanged) return;
      for (const [key, change] of Object.entries(changes)) {
        keyVersion.set(key, (keyVersion.get(key) ?? 0) + 1);
        storageInflight.delete(key);
        storageCache.set(key, "newValue" in change && change.newValue !== undefined ? change.newValue : undefined);
        if (SETTINGS_KEY_SET.has(key)) cachedSettings = null;
      }
    });
  }
  return local;
}

/** Clears the in-memory `chrome.storage.local` cache (intended for unit tests). */
export function resetStorageCache(): void {
  storageCache.clear();
  storageInflight.clear();
  keyVersion.clear();
  cachedStorageArea = undefined;
  cachedCanCache = false;
  cachedSettings = null;
}

export async function readStorageKey(key: string): Promise<unknown> {
  const local = syncStorageBinding();
  if (!local) return undefined;
  if (!cachedCanCache) {
    try {
      const raw = await local.get(key);
      return raw[key];
    } catch {
      return undefined;
    }
  }
  if (storageCache.has(key)) return storageCache.get(key);
  const inflight = storageInflight.get(key);
  if (inflight) return inflight;
  const version = keyVersion.get(key) ?? 0;
  const pending = local.get(key).then(
    (raw) => {
      clearInflight(key, pending);
      const value = raw[key];
      if (cachedStorageArea === local && (keyVersion.get(key) ?? 0) === version) {
        storageCache.set(key, value);
        if (SETTINGS_KEY_SET.has(key)) cachedSettings = null;
        return value;
      }
      return storageCache.has(key) ? storageCache.get(key) : value;
    },
    () => {
      clearInflight(key, pending);
      return undefined;
    },
  );
  storageInflight.set(key, pending);
  return pending;
}

export async function loadSettings(): Promise<ExtensionSettings> {
  const local = syncStorageBinding();
  if (!local) return parseSettings({});
  if (!cachedCanCache) {
    const raw = await local.get([...SETTINGS_KEYS]).catch((): Record<string, unknown> => ({}));
    return parseSettings(raw);
  }
  if (cachedSettings) return { ...cachedSettings };
  const missing: string[] = [];
  const waiting: Promise<unknown>[] = [];
  for (const key of SETTINGS_KEYS) {
    if (storageCache.has(key)) continue;
    const inflight = storageInflight.get(key);
    if (inflight) waiting.push(inflight);
    else missing.push(key);
  }
  if (missing.length > 0) {
    const versions = new Map<string, number>();
    for (const key of missing) versions.set(key, keyVersion.get(key) ?? 0);
    const perKeyPromises = new Map<string, Promise<unknown>>();
    const batch = local.get(missing).then(
      (raw) => {
        for (const key of missing) {
          const p = perKeyPromises.get(key);
          if (p) clearInflight(key, p);
          if (cachedStorageArea === local && (keyVersion.get(key) ?? 0) === versions.get(key)) {
            storageCache.set(key, raw[key]);
          }
        }
        return raw;
      },
      (): Record<string, unknown> => {
        for (const key of missing) {
          const p = perKeyPromises.get(key);
          if (p) clearInflight(key, p);
        }
        return {};
      },
    );
    for (const key of missing) {
      const perKey = batch.then((raw) => (storageCache.has(key) ? storageCache.get(key) : raw[key]));
      perKeyPromises.set(key, perKey);
      storageInflight.set(key, perKey);
    }
    waiting.push(batch);
  }
  if (waiting.length > 0) await Promise.all(waiting);
  let allCached = cachedStorageArea === local;
  const raw: Record<string, unknown> = {};
  for (const key of SETTINGS_KEYS) {
    if (!storageCache.has(key)) allCached = false;
    raw[key] = storageCache.get(key);
  }
  const parsed = parseSettings(raw);
  if (allCached) cachedSettings = parsed;
  return { ...parsed };
}

export type ConnectionState = "unconfigured" | "permission-needed" | "offline" | "signed-out" | "connected";

export interface DiagnosticEvent {
  at: string;
  event: string;
  detail?: Record<string, unknown>;
}

export interface WorkerSnapshot {
  version: string;
  extensionId: string;
  server: string | null;
  connection: ConnectionState;
  panelOpen: boolean;
  agentAllowed: boolean;
  workingAgent: string | null;
  waitingApproval: { agentName: string; label: string; tabId: number } | null;
  attachedTabCount: number;
  agentTabCount: number;
  annotating: { tabId: number; count: number } | null;
  settings: ExtensionSettings;
}

/** Messages sent from UI pages (Settings / Onboarding) to the service worker over `STATUS_PORT`. */
export type FromStatusPage =
  | { type: "refresh" }
  | { type: "close-agent-tabs" }
  | { type: "stop-agents" }
  | { type: "copy-diagnostics" };

/** Messages pushed from the service worker to UI pages over `STATUS_PORT`. */
export type ToStatusPage =
  | { type: "snapshot"; snapshot: WorkerSnapshot }
  | { type: "closed-agent-tabs"; count: number }
  | { type: "diagnostics"; report: string };

/** Messages sent from the side panel to the service worker over `AGENTS_PORT`. */
export type FromPanelPort =
  | { type: "sync-attached"; tabs: number[] }
  | { type: "agent-state"; allowed: boolean; workingAgent: string | null }
  | {
      type: "approval-state";
      waiting: { agentName: string; label: string; tabId: number } | null;
    }
  | { type: "annotate-state"; tabId: number | null; count: number };

/** Messages pushed from the service worker to the side panel over `AGENTS_PORT`. */
export type ToPanelPort =
  /** `tabId`: Parar on that tab's notch stops only the session working there (doug-0079, addendum 2026-12-11). */
  | { type: "stop-requested"; reason: "user" | "debugging-bar"; tabId?: number }
  | { type: "approval-decision"; tabId: number; approved: boolean };

/** Formats a shared or per-agent tab group title with optional live tab count. */
/** The tab group's name on the tab strip: "Doug", as one word the eye finds; per agent, that agent's name. */
export function formatGroupTitle(mode: AgentGrouping, agentName: string | null, _tabCount: number): string {
  if (mode === "agent" && agentName) return agentName;
  return "Doug";
}

/** Formats a plain-text diagnostics report safe to paste into a bug report (no cookies, tokens, or page content). */
export function formatDiagnosticsReport(snapshot: WorkerSnapshot, events: DiagnosticEvent[]): string {
  const lines = [
    `DougBot Extension v${snapshot.version}`,
    `Extension ID: ${snapshot.extensionId}`,
    `Server: ${snapshot.server ?? "(not configured)"}`,
    `Connection: ${snapshot.connection}`,
    `Panel open: ${snapshot.panelOpen ? "yes" : "no"}`,
    `Agents allowed: ${snapshot.agentAllowed ? "yes" : "no"}`,
    `Working agent: ${snapshot.workingAgent ?? "none"}`,
    `Attached tabs: ${snapshot.attachedTabCount}`,
    `Agent-opened tabs: ${snapshot.agentTabCount}`,
    `Annotating: ${snapshot.annotating ? `tab ${snapshot.annotating.tabId} (${snapshot.annotating.count} pins)` : "no"}`,
    `Settings: ${JSON.stringify(snapshot.settings)}`,
    "",
    `Recent events (${events.length}):`,
    ...events.map((e) => {
      const detail = e.detail && Object.keys(e.detail).length > 0 ? ` ${JSON.stringify(e.detail)}` : "";
      return `  ${e.at}  ${e.event}${detail}`;
    }),
  ];
  return lines.join("\n");
}
