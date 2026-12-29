/**
 * The Apple Watch's side of the app, as plain data (no React Native here, so tests read it as is): what the phone sends
 * the watch (`WatchSyncPayload`, the same fields as `targets/watch/Models/WatchModels.swift`), the person's choices for
 * it and what the watch asks the phone. The watch talks to the server on its own (Wi-Fi or cellular) with the session
 * it is given, which it keeps in its keychain alone.
 */

import { isSafeId } from "../shared/logic";

/** The product's name, never translated: the screens' words take it as `{{watch}}`. */
export const WATCH_NAME = "Apple Watch";

/** Agents the watch lists: its screen is small, and each one's face is a file sent over the link. */
export const WATCH_AGENTS_MAX = 12;

/** A conversation's last line, as the watch's list shows it: one short line. */
export const WATCH_PREVIEW_MAX = 120;

/** How an agent stands, in the watch's words. */
export type WatchAgentStatus = "idle" | "working" | "waiting" | "queued";

/** `WatchAgent` in WatchModels.swift. */
export interface WatchAgentPayload {
  id: string;
  name: string;
  handle: string;
  role: string;
  /** Its own color, `#rrggbb`. */
  color: string;
  /** The person's direct conversation with it; null until one exists (the watch asks the server for one). */
  dmChannelId: string | null;
  /** The workspace's right hand (the Doug). */
  isRightHand: boolean;
  status: WatchAgentStatus;
  /** Its status line, as written; null: none, or one the app words itself. */
  statusLine: string | null;
  unreadCount: number;
  lastMessagePreview: string | null;
}

export interface WatchSettings {
  /** Who the watch opens on and its complication calls; null: the right hand, else the first agent. */
  defaultAgentId: string | null;
  /** Approvals waiting for the person show and are decided on the watch. */
  approvalsOnWatch: boolean;
}

export const DEFAULT_WATCH_SETTINGS: WatchSettings = { defaultAgentId: null, approvalsOnWatch: true };

/** `WatchSyncPayload` in WatchModels.swift: the whole state each time, or `signedOut` alone. */
export interface WatchSyncPayload {
  signedOut: boolean;
  /** The server's address and the session's cookie: the watch's own requests carry them. */
  serverUrl?: string;
  cookie?: string;
  orgId?: string;
  orgName?: string;
  /** The product's name on this server (a client's own, ADR doug-0032). */
  brand?: string;
  userId?: string;
  userName?: string;
  /** The app's language (`pt-BR`, `en`…): the watch speaks it when it has it. */
  locale?: string;
  /** The agent the watch opens on, always one of `agents` (absent with none), and its conversation. */
  defaultAgentId?: string;
  defaultChannelId?: string;
  liveVoiceEngine?: string;
  /** Calls with agents work in this workspace. */
  liveVoiceAvailable?: boolean;
  /** Voice messages are on (the watch records and sends them). */
  voiceMessagesAllowed?: boolean;
  approvalsOnWatch?: boolean;
  agents?: WatchAgentPayload[];
}

/** What the module's `status()` answers. */
export interface WatchStatusInfo {
  supported: boolean;
  paired: boolean;
  watchAppInstalled: boolean;
  reachable: boolean;
}

export const NO_WATCH: WatchStatusInfo = {
  supported: false,
  paired: false,
  watchAppInstalled: false,
  reachable: false,
};

/** How the watch stands, for the settings screen's first row. */
export type WatchState = "unsupported" | "unpaired" | "noApp" | "away" | "connected";

export function watchStateOf(status: WatchStatusInfo): WatchState {
  if (!status.supported) return "unsupported";
  if (!status.paired) return "unpaired";
  if (!status.watchAppInstalled) return "noApp";
  return status.reachable ? "connected" : "away";
}

/**
 * What the watch asks the phone (`WatchSessionBridge.swift`: `action: sync`, `action: handoffCall`,
 * `action: openOnPhone`, the last for what only the phone can do: a sign-in in a browser, a password or code).
 */
export type WatchIncomingMessage =
  | { type: "sync" }
  | { type: "handoffCall"; orgId: string | null; agentId: string }
  | {
      type: "openOnPhone";
      orgId: string | null;
      /** The inbox's kind of what waits (`browser_handoff`, `secret_request`, `approval`…). */
      kind: string | null;
      channelId: string | null;
      threadId: string | null;
      handoffId: string | null;
      approvalId: string | null;
    }
  | { type: "unknown" };

export type WatchOpenOnPhone = Extract<WatchIncomingMessage, { type: "openOnPhone" }>;

/** The person's stored choices, whatever was stored (nothing, an older shape, broken JSON). */
export function watchSettingsFrom(raw: string | null | undefined): WatchSettings {
  if (!raw) return DEFAULT_WATCH_SETTINGS;
  try {
    const v = JSON.parse(raw) as Record<string, unknown> | null;
    if (!v || typeof v !== "object") return DEFAULT_WATCH_SETTINGS;
    return {
      defaultAgentId: typeof v.defaultAgentId === "string" && v.defaultAgentId ? v.defaultAgentId : null,
      approvalsOnWatch:
        typeof v.approvalsOnWatch === "boolean" ? v.approvalsOnWatch : DEFAULT_WATCH_SETTINGS.approvalsOnWatch,
    };
  } catch {
    return DEFAULT_WATCH_SETTINGS;
  }
}

export interface WatchAgentInput {
  id: string;
  name: string;
  handle: string;
  role: string | null;
  color: string;
  rightHand: boolean;
}

export interface WatchDmInput {
  channelId: string;
  with: { type: string; id: string };
  unread: number;
  /** Its last message as a list shows it (already worded for the reader); null: none. */
  preview?: string | null;
}

export interface WatchStatusInput {
  agentId: string;
  status: { text: string | null } | null;
  working?: boolean;
  /** Its most important work for the person: `work.state` of the API. */
  work?: { state: string } | null;
}

/** Where an agent's work stands, in the watch's four words. */
export function watchStatusOf(s: WatchStatusInput | undefined): WatchAgentStatus {
  const state = s?.work?.state;
  if (state === "you" || state === "approval" || state === "answer") return "waiting";
  if (state === "queued") return "queued";
  if (s?.working === true || state === "working") return "working";
  return "idle";
}

const oneLine = (text: string | null | undefined, max: number): string | null => {
  const line = text?.replace(/\s+/g, " ").trim();
  if (!line) return null;
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
};

/**
 * Selects up to `WATCH_AGENTS_MAX` agents in watch priority order (the chosen default first, then right-hand agents,
 * then the remaining agents in app order) in O(N) without sorting the entire list.
 */
export function selectWatchAgents<T extends Pick<WatchAgentInput, "id" | "rightHand">>(
  agents: readonly T[],
  defaultAgentId: string | null,
): T[] {
  const chosen: T[] = [];
  const rightHands: T[] = [];
  const rest: T[] = [];
  for (let i = 0; i < agents.length; i++) {
    const a = agents[i] as T;
    if (a.id === defaultAgentId) chosen.push(a);
    else if (a.rightHand) rightHands.push(a);
    else if (rest.length < WATCH_AGENTS_MAX) rest.push(a);
  }
  const out: T[] = [];
  for (const bucket of [chosen, rightHands, rest]) {
    for (let i = 0; i < bucket.length && out.length < WATCH_AGENTS_MAX; i++) out.push(bucket[i] as T);
    if (out.length >= WATCH_AGENTS_MAX) break;
  }
  return out;
}

/**
 * The agents as the watch lists them: the chosen one first, then the right hand, then the rest in the app's order,
 * at most `WATCH_AGENTS_MAX`, each with its conversation, unread count and where its work stands.
 */
export function watchAgentsOf(
  agents: readonly WatchAgentInput[],
  dms: readonly WatchDmInput[],
  statuses: readonly WatchStatusInput[],
  defaultAgentId: string | null,
): WatchAgentPayload[] {
  const picked = selectWatchAgents(agents, defaultAgentId);
  if (picked.length === 0) return [];
  const wanted = new Set(picked.map((a) => a.id));
  const dmOf = new Map<string, WatchDmInput>();
  for (let i = 0; i < dms.length; i++) {
    const d = dms[i] as WatchDmInput;
    if (d.with.type === "agent" && wanted.has(d.with.id)) dmOf.set(d.with.id, d);
  }
  const statusOf = new Map<string, WatchStatusInput>();
  for (let i = 0; i < statuses.length; i++) {
    const s = statuses[i] as WatchStatusInput;
    if (wanted.has(s.agentId)) statusOf.set(s.agentId, s);
  }
  return picked.map((a) => {
    const dm = dmOf.get(a.id);
    const s = statusOf.get(a.id);
    return {
      id: a.id,
      name: a.name,
      handle: a.handle,
      role: a.role ?? "",
      color: /^#[0-9a-f]{6}$/i.test(a.color) ? a.color.toLowerCase() : "#9cfa05",
      dmChannelId: dm?.channelId ?? null,
      isRightHand: a.rightHand,
      status: watchStatusOf(s),
      statusLine: oneLine(s?.status?.text, WATCH_PREVIEW_MAX),
      unreadCount: Math.max(0, dm?.unread ?? 0),
      lastMessagePreview: oneLine(dm?.preview, WATCH_PREVIEW_MAX),
    };
  });
}

export interface WatchPayloadInput {
  server: string;
  cookie: string;
  org: { id: string; name: string } | null;
  me: { id: string; name: string } | null;
  brand: string;
  language: string;
  agents: readonly WatchAgentInput[];
  dms: readonly WatchDmInput[];
  statuses: readonly WatchStatusInput[];
  settings: WatchSettings;
  liveVoice: { available: boolean; engine: string | null };
  voiceMessages: boolean;
}

/** Everything the watch shows, for a signed-in phone. Without a session or a workspace it is the signed-out one. */
export function buildWatchPayload(input: WatchPayloadInput): WatchSyncPayload {
  if (!input.cookie || !input.org || !input.me) return signedOutWatchPayload();
  const agents = watchAgentsOf(input.agents, input.dms, input.statuses, input.settings.defaultAgentId);
  const chosen = agents.find((a) => a.id === input.settings.defaultAgentId);
  const lead = chosen ?? agents.find((a) => a.isRightHand) ?? agents[0];
  return {
    signedOut: false,
    serverUrl: input.server,
    cookie: input.cookie,
    orgId: input.org.id,
    orgName: input.org.name,
    brand: input.brand,
    userId: input.me.id,
    userName: input.me.name,
    locale: input.language,
    ...(lead ? { defaultAgentId: lead.id } : {}),
    ...(lead?.dmChannelId ? { defaultChannelId: lead.dmChannelId } : {}),
    ...(input.liveVoice.engine ? { liveVoiceEngine: input.liveVoice.engine } : {}),
    liveVoiceAvailable: input.liveVoice.available,
    voiceMessagesAllowed: input.voiceMessages,
    approvalsOnWatch: input.settings.approvalsOnWatch,
    agents,
  };
}

/** Signed out: the watch forgets the session (its keychain) and every name, and asks to sign in on the phone. */
export const signedOutWatchPayload = (): WatchSyncPayload => ({ signedOut: true });

/** Equal for two payloads the watch would show the same: a sync goes out only when this changes. */
export const payloadFingerprint = (payload: WatchSyncPayload): string => JSON.stringify(payload);

/**
 * What the watch sent: `{ action: "sync" }` asks for the state again, `{ action: "handoffCall", agentId, orgId? }`
 * moves a call to the phone, `{ action: "openOnPhone", kind, … }` opens what waits there (`type` is read too). Either may come as JSON in `payload`. Anything else is `unknown`.
 */
export function parseWatchMessage(message: unknown): WatchIncomingMessage {
  let v: unknown = message;
  if (v && typeof v === "object" && typeof (v as { payload?: unknown }).payload === "string") {
    try {
      v = JSON.parse((v as { payload: string }).payload);
    } catch {
      return { type: "unknown" };
    }
  }
  if (!v || typeof v !== "object") return { type: "unknown" };
  const m = v as Record<string, unknown>;
  const kind = typeof m.action === "string" ? m.action : typeof m.type === "string" ? m.type : null;
  if (kind === "sync") return { type: "sync" };
  if (kind === "handoffCall" && typeof m.agentId === "string" && m.agentId) {
    return { type: "handoffCall", agentId: m.agentId, orgId: typeof m.orgId === "string" && m.orgId ? m.orgId : null };
  }
  if (kind === "openOnPhone") {
    const text = (key: string) => (typeof m[key] === "string" && m[key] ? (m[key] as string) : null);
    return {
      type: "openOnPhone",
      orgId: text("orgId"),
      kind: text("kind"),
      channelId: text("channelId"),
      threadId: text("threadId"),
      handoffId: text("handoffId"),
      approvalId: text("approvalId"),
    };
  }
  return { type: "unknown" };
}

/**
 * Where the phone opens what the watch handed it: a sign-in in a browser in its conversation with its card in control
 * (`/handoff/<id>` without one), an approval on its screen, else the conversation it was asked in, else the activity.
 * An id that isn't one is never put in a path.
 */
export function watchOpenOnPhoneHref(msg: WatchOpenOnPhone): string {
  const thread = (prefix: string) =>
    isSafeId(msg.threadId) && msg.threadId !== msg.channelId ? `${prefix}thread=${msg.threadId}` : "";
  if (msg.kind === "browser_handoff" && isSafeId(msg.handoffId)) {
    if (!isSafeId(msg.channelId)) return `/handoff/${msg.handoffId}`;
    const t = thread("");
    return `/chat/${msg.channelId}?${t ? `${t}&` : ""}handoff=${msg.handoffId}`;
  }
  if (msg.kind === "approval" && isSafeId(msg.approvalId)) return `/approval/${msg.approvalId}`;
  if (isSafeId(msg.channelId)) return `/chat/${msg.channelId}${thread("?")}`;
  return "/activity";
}

/** The key a face is drawn and sent again for: its look changed. */
export const faceKeyOf = (agent: { name: string; handle: string; color: string }, look: unknown) =>
  JSON.stringify([agent.name, agent.handle, agent.color, look]);
