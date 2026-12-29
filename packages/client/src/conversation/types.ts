import { compareSessionStarts, compareUtc, type SessionSpan } from "@dougbot/ui/session-roots";
import type { Message } from "../api/types";

/*
 * A conversation's sessions (docs/adr/doug-0056-conversation-sessions.md) and a person's phone calls through their
 * Doug (docs/adr/doug-0055-redesign-vidro.md), as `GET …/sessions` and `…/phone-calls` send them.
 */

export type { SessionSpan };

/** What a session reads of a message: when it was posted and the run it counts as (`sessionRunOf`). */
type SessionMessage = { createdAt: string; agentRunId?: string | null; meta?: Record<string, unknown> | null };

/**
 * The run a message counts as for sessions (docs/adr/doug-0056-conversation-sessions.md, addendum 2026-12-18): the run
 * that posted it, the run a `say_now` line spoke for, or the run a notice came back for (`meta.sessionRun`). The
 * server's `sessionRunSql` reads the same.
 */
export function sessionRunOf(message: SessionMessage): string | null {
  if (message.agentRunId) return message.agentRunId;
  const sayNow = (message.meta?.sayNow as { runId?: unknown } | undefined)?.runId;
  if (typeof sayNow === "string" && sayNow) return sayNow;
  const back = message.meta?.sessionRun;
  return typeof back === "string" && back ? back : null;
}

function inside(at: string, run: string | null, span: SessionSpan): boolean {
  if (compareUtc(at, span.until) >= 0) return Boolean(run && span.late?.includes(run));
  return compareUtc(at, span.from) >= 0 && !(run && span.skip?.includes(run));
}

export function inSpan(message: SessionMessage, span: SessionSpan) {
  return inside(message.createdAt, sessionRunOf(message), span);
}

export interface ConversationSession {
  /** Null: the conversation's first session, before any "Nova sessão". */
  id: string | null;
  startedAt: string;
  endedAt: string | null;
  current: boolean;
  /** The first thing a person said in it; null while nobody wrote. */
  title: string | null;
  /** The name a person gave its tab, shown before any other (`sessionTitle`). Optional for older servers. */
  name?: string | null;
  /** Visible top-level messages in this session (its own stretch and any stretches it reopens). */
  messages: number;
  /** Top-level messages in this session's own stretch alone. Optional for older servers. */
  ownMessages?: number;
  /** What a reopened session carries from the one it reopened. */
  spans: SessionSpan[];
  /** Runs at work when it started: they and their messages stay in the session before. */
  heldRunIds: string[];
  continuesId: string | null;
  /** Who started it with the pencil; null for the first session. Optional for older servers. */
  startedBy?: { id: string; name: string } | null;
  /** A closed session's compaction ("Sessões anteriores"); null for the current one. Optional for older servers. */
  summary?: SessionSummary | null;
  /** Shown before the server answered a switch of tab (`reopenedLocally`): its id is not one the server knows. */
  pending?: boolean;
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
/** A tab's name a person gives, this long at most (the server's `SESSION_TITLE_MAX`). */
export const SESSION_TITLE_MAX = 80;

export const sessionTitle = (s: Pick<ConversationSession, "title" | "summary" | "name">) =>
  s.name || ((s.summary?.status === "done" ? s.summary.title : null) ?? s.title);

export interface SessionMessages {
  messages: Message[];
}

export type CallTarget = "me" | "other";

export type PhoneLineSource = "none" | "house" | "owner";

export type PhoneCallStatus = "calling" | "live" | "taken_over" | "wrapping_up" | "ended" | "failed";

export const isPhoneCallActive = (s: PhoneCallStatus) =>
  s === "calling" || s === "live" || s === "taken_over" || s === "wrapping_up";

export interface PhoneCallReadiness {
  /** `ready`: the Doug can call now; `no_line`: no owner connected a line and no house line exists; `not_allowed`: owners and admins ask. */
  state: "ready" | "no_line" | "not_allowed";
  /** This person can connect a custom line (an owner). */
  canSetUp: boolean;
  source?: PhoneLineSource;
  fromNumber?: string;
  myNumber: string | null;
  myNumberVerified?: boolean;
  useMyNumber?: boolean;
  canVerifyNumber?: boolean;
  canTakeOver?: boolean;
  canEndCall?: boolean;
}

export interface PhoneCallLineItem {
  who: "agent" | "person" | "owner";
  text: string;
  at?: string;
}

export interface PhoneCall {
  id: string;
  to: string;
  fromNumber?: string | null;
  name?: string | null;
  status: PhoneCallStatus;
  seconds: number | null;
  lines: PhoneCallLineItem[];
  createdAt: string;
  answeredAt?: string | null;
  takenOverBy?: string | null;
  takenOverAt?: string | null;
  hasRecording?: boolean;
  canEnd?: boolean;
  canTakeOver?: boolean;
  endedAt: string | null;
}

export interface PhoneCallerIdProfile {
  number: string | null;
  verified: boolean;
  useAsCallerId: boolean;
  pending: { number: string; code: string; expiresAt: string } | null;
}

export interface PhoneVerifyStart {
  number: string;
  code: string;
  expiresAt: string;
}

export type PhoneTakeOverResult =
  | { transport: "relay"; ticket: string; path: string; sampleRate: number; call: PhoneCall }
  | { transport: "phone"; to: string; call: PhoneCall };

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
export function sessionFilter(current: ConversationSession | null | undefined) {
  if (!current) return () => true;
  const start = current.startedAt;
  const spans = current.spans;
  const held = heldRunsOf(current);
  return (message: SessionMessage) => {
    const at = message.createdAt;
    const run = sessionRunOf(message);
    if (compareUtc(at, start) >= 0 && !(run && held.has(run))) return true;
    for (const span of spans) if (inside(at, run, span)) return true;
    return false;
  };
}

export function inCurrentSession(message: SessionMessage, current: ConversationSession | null | undefined) {
  return sessionFilter(current)(message);
}

/** Oldest stretch in a reopened session. Preserve the server's original timestamp for paging. */
export function sessionFloor(current: Pick<ConversationSession, "startedAt" | "spans"> | null | undefined) {
  if (!current) return null;
  return current.spans.reduce(
    (first, span) => (compareUtc(span.from, first) < 0 ? span.from : first),
    current.startedAt,
  );
}

/**
 * The runs that stayed in the session before the pencil (`heldRunIds`, docs/adr/doug-0056-conversation-sessions.md):
 * their working line and live text belong to that session with their reply, so the current one never draws them. The
 * web and the phone read this one set.
 */
export const heldRunsOf = (current: Pick<ConversationSession, "heldRunIds"> | null | undefined): ReadonlySet<string> =>
  new Set(current?.heldRunIds ?? []);

/** A run that stayed in an earlier session and answered after the pencil: where the current session says so. */
export interface LateReply {
  runId: string;
  /** The agent that answered (the message's author). */
  agentId: string | null;
  /** Its first message after the pencil: "Ver" opens the session there. */
  messageId: string;
  createdAt: string;
}

/**
 * The runs held in the session before that answered after the pencil (docs/adr/doug-0056-conversation-sessions.md,
 * addendum 2026-11-22): their messages are that session's, so the current one leaves them out (`inCurrentSession`) and
 * says once per run, where its first one landed, "<Agente> respondeu na sessão anterior · Ver". Oldest first.
 */
export function lateRepliesIn(
  messages: readonly (Pick<Message, "id" | "createdAt" | "threadId" | "author"> & {
    agentRunId?: string | null;
    meta?: Record<string, unknown>;
  })[],
  current: ConversationSession | null | undefined,
): LateReply[] {
  if (!current || current.heldRunIds.length === 0) return [];
  const held = heldRunsOf(current);
  const start = current.startedAt;
  const first = new Map<string, LateReply>();
  for (const m of messages) {
    const runId = m.agentRunId;
    if (!runId || m.threadId || m.author.type !== "agent" || !held.has(runId) || m.meta?.notice || m.meta?.ack)
      continue;
    const at = m.createdAt;
    const prior = first.get(runId);
    if (
      compareUtc(at, start) < 0 ||
      (prior && compareUtc(at, prior.createdAt) >= 0) ||
      current.spans.some((span) => inside(at, runId, span))
    )
      continue;
    // A replacement takes its own position in a timestamp tie.
    if (prior) first.delete(runId);
    first.set(runId, { runId, agentId: m.author.id, messageId: m.id, createdAt: m.createdAt });
  }
  return [...first.values()].sort((a, b) => compareUtc(a.createdAt, b.createdAt));
}

/**
 * The session a held run belongs to (the one it started in): the earliest session that doesn't hold it while the one
 * after it does. Null when none of the list says (the run is the current session's own).
 */
export function sessionOfRun(
  sessions: readonly Pick<ConversationSession, "id" | "startedAt" | "heldRunIds">[],
  runId: string,
): Pick<ConversationSession, "id" | "startedAt" | "heldRunIds"> | null {
  const ordered = [...sessions].sort(compareSessionStarts);
  for (const [i, s] of ordered.entries()) {
    const next = ordered[i + 1];
    if (next?.heldRunIds.includes(runId) && !s.heldRunIds.includes(runId)) return s;
  }
  return null;
}

/**
 * The sessions as threads: a session someone went on with later (reopened) is that later one now, so only the latest
 * of each chain is listed, and going back to a conversation never shows it twice.
 */
export function latestOfChains(sessions: readonly ConversationSession[]): ConversationSession[] {
  const goneOn = new Set<string>();
  for (const s of sessions) {
    if (s.continuesId) goneOn.add(s.continuesId);
    // The first session has no id: a session that carries a stretch from the beginning went on with it, also when the
    // row that reopened it first rolled past the list's end.
    if (s.spans.some((span) => new Date(span.from).getTime() === 0)) goneOn.add("first");
  }
  return sessions.filter((s) => !goneOn.has(s.id ?? "first"));
}

/**
 * The earlier sessions for "Sessões anteriores": collapses closed empty reopenings whose ancestor is still listed,
 * keeps the latest head of each continuation chain without hiding distinct non-empty branches, and leaves out the
 * current session as well as blank closed "+" sessions with no history or summary.
 */
export function earlierSessionsOf(sessions: readonly ConversationSession[]): ConversationSession[] {
  if (sessions.length === 0) return [];
  const hasFirst = sessions.some((s) => s.id === null);
  const byId = new Map<string, ConversationSession>();
  for (const s of sessions) if (s.id) byId.set(s.id, s);

  const isEmptyReopening = (s: ConversationSession): boolean => {
    if (s.current || s.spans.length === 0) return false;
    if (s.summary?.status === "done") return false;
    const own = s.ownMessages ?? s.messages;
    if (own > 0) return false;
    if (s.continuesId && byId.has(s.continuesId)) return true;
    return !s.continuesId && hasFirst && s.spans.some((span) => new Date(span.from).getTime() === 0);
  };

  const chronological = [...sessions].sort(compareSessionStarts);
  const collapsedParent = new Map<string, string | null>();
  const resolveContinues = (id: string | null): string | null => {
    const seen = new Set<string>();
    let cur = id;
    while (cur && collapsedParent.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = collapsedParent.get(cur) ?? null;
    }
    return cur;
  };

  const kept: ConversationSession[] = [];
  for (const s of chronological) {
    const continuesId = resolveContinues(s.continuesId);
    if (s.id && isEmptyReopening(s)) {
      collapsedParent.set(s.id, continuesId);
      continue;
    }
    kept.push(continuesId === s.continuesId ? s : { ...s, continuesId });
  }

  return latestOfChains(kept.reverse()).filter(
    (s) => !s.current && (s.messages > 0 || s.spans.length > 0 || s.summary?.status === "done"),
  );
}

export interface ConversationContextStatus {
  channelId: string;
  channelKind: string;
  threadId: string | null;
  agent: {
    id: string;
    name: string;
    handle: string;
    brain: string;
    model: string | null;
    autoCompact: boolean;
    contextTokens: number | null;
  } | null;
  session: {
    id: string;
    provider: string;
    compactionMode: "native" | "events" | "handoff" | "unsupported";
    usedTokens: number | null;
    windowTokens: number | null;
    effectiveWindowTokens: number | null;
    percent: number | null;
    compactionPending: boolean;
    compactionStoppedReason: "ineffective" | "failed" | null;
    compactionInstructions: string | null;
    updatedAt: string;
  } | null;
  conversation: {
    messageCount: number;
    summary: {
      id: string;
      content: string;
      coversUntil: string | null;
      updatedAt: string;
    } | null;
  };
}

export interface CompactConversationInput {
  threadId?: string | null;
  agentId?: string | null;
  instructions?: string | null;
}

export interface CompactConversationResult {
  mode: "scheduled" | "summarized" | "nothing_to_compact" | "unavailable";
  sessionId: string | null;
  provider: string | null;
  agentId: string | null;
  instructions: string | null;
  messageCount: number | null;
  summaryId: string | null;
  summaryPreview: string | null;
}
