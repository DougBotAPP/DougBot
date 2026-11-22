import type { Message } from "../api/types";

/*
 * A conversation's sessions (docs/adr/doug-0056-conversation-sessions.md) and a person's phone calls through their
 * Doug (docs/adr/doug-0055-redesign-vidro.md), as `GET …/sessions` and `…/phone-calls` send them.
 */

export interface SessionSpan {
  from: string;
  until: string;
}

export interface ConversationSession {
  /** Null: the conversation's first session, before any "Nova sessão". */
  id: string | null;
  startedAt: string;
  endedAt: string | null;
  current: boolean;
  /** The first thing a person said in it; null while nobody wrote. */
  title: string | null;
  messages: number;
  /** What a reopened session carries from the one it reopened. */
  spans: SessionSpan[];
  /** Runs at work when it started: they and their messages stay in the session before. */
  heldRunIds: string[];
  continuesId: string | null;
  /** Who started it with the pencil; null for the first session. Optional for older servers. */
  startedBy?: { id: string; name: string } | null;
  /** A closed session's compaction ("Sessões anteriores"); null for the current one. Optional for older servers. */
  summary?: SessionSummary | null;
}

/** What a closed session left: its summary, decisions, what is still open and its files. `pending` while written. */
export interface SessionSummary {
  status: "pending" | "done" | "empty" | "failed";
  title: string | null;
  text: string | null;
  decisions: string[];
  openItems: string[];
  files: string[];
}

/** A session's name in a list: its summary's title once written, else the first thing a person said in it. */
export const sessionTitle = (s: Pick<ConversationSession, "title" | "summary">) =>
  (s.summary?.status === "done" ? s.summary.title : null) ?? s.title;

export interface SessionMessages {
  messages: Message[];
}

export type CallTarget = "me" | "other";

export interface PhoneCallReadiness {
  /** `ready`: the Doug can call now; `no_line`: no owner connected a line; `not_allowed`: owners and admins ask. */
  state: "ready" | "no_line" | "not_allowed";
  /** This person can connect the line (an owner): the setup card's one tap. */
  canSetUp: boolean;
  myNumber: string | null;
}

export interface PhoneCall {
  id: string;
  to: string;
  status: "calling" | "ended" | "failed";
  seconds: number | null;
  lines: { who: "agent" | "person"; text: string }[];
  createdAt: string;
  endedAt: string | null;
}

export interface PhoneCallRequest {
  target: CallTarget;
  /** `me`: once, then kept on the account. `other`: required. */
  to?: string | null;
  name?: string | null;
  about?: string | null;
  /** Where the call's card goes; default: the person's DM with the Doug. */
  channelId?: string | null;
}

/** A call card's message (`meta.phoneCall`). */
export interface PhoneCallMeta {
  id: string;
  target: CallTarget;
  to: string;
  name: string | null;
}

export const phoneCallOf = (meta: Record<string, unknown> | null | undefined): PhoneCallMeta | null => {
  const p = meta?.phoneCall as Partial<PhoneCallMeta> | undefined;
  return p && typeof p.id === "string" && typeof p.to === "string"
    ? { id: p.id, target: p.target === "me" ? "me" : "other", to: p.to, name: p.name ?? null }
    : null;
};

/**
 * Whether a message belongs on screen in the current session: inside a stretch it carries (a reopened session comes
 * back whole, its agents' replies and cards included), or inside its own stretch and not a reply of a run that stayed
 * in the session before. With no session (never a boundary) everything does.
 */
export function inCurrentSession(
  message: Pick<Message, "createdAt"> & { agentRunId?: string | null },
  current: ConversationSession | null | undefined,
): boolean {
  if (!current) return true;
  const at = message.createdAt;
  if (current.spans.some((s) => at >= s.from && at < s.until)) return true;
  if (at < current.startedAt) return false;
  return !(message.agentRunId && current.heldRunIds.includes(message.agentRunId));
}
