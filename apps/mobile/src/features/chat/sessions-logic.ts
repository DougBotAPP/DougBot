import { type ConversationSession, type DmTab, heldRunsOf, inCurrentSession } from "@dougbot/client";
import { FIRST_SESSION_KEY, latestOfTab } from "@dougbot/client/lib/session-tabs";

/**
 * Nova sessão (the pencil at the conversation's top right, docs/adr/doug-0057-redesign-vidro-celular.md): a fresh session with
 * the conversation's agent, the earlier ones kept under "···" › "Sessões anteriores". The server's routes are the
 * web's part of the redesign; until a server has them (`routeMissing`), each conversation keeps its boundaries on the
 * phone, so the pencil still clears the screen and the list still reopens them. The agent's own context is reset only
 * by the server: the local boundary is a view. Pure, so it is unit-tested; the calls are in `sessions.ts`.
 */
export interface ChatSession {
  id: string;
  title: string | null;
  /** The name a person gave its tab, before any other. Absent on older servers and the phone's own. */
  name?: string | null;
  startedAt: string;
  lastAt: string | null;
  current: boolean;
  /** Who started it with the pencil; null for the first session. Absent on older servers and the phone's own. */
  startedBy?: { id: string; name: string } | null;
  /** A closed session's compaction ("Sessões anteriores"); null for the current one. Absent on older servers. */
  summary?: SessionSummary | null;
}

/**
 * What a closed session left (docs/adr/doug-0056-conversation-sessions.md, addendum 2026-11-21): its summary, decisions,
 * what is still open and its files; `pending` while the job writes it, `empty` when nothing was said.
 */
export interface SessionSummary {
  status: "pending" | "done" | "empty" | "failed";
  title: string | null;
  text: string | null;
  decisions: string[];
  openItems: string[];
  files: string[];
}

/** The server's first session has no id (`null`); its routes take `first` for it. */
export const FIRST_ID = "first";

/** The server's sessions (`@dougbot/client`'s `ConversationSession`) as the phone keeps them: every one with an id. */
export const fromServer = (sessions: readonly ConversationSession[]): ChatSession[] =>
  sessions.map((s) => ({
    id: s.id ?? FIRST_ID,
    title: s.title,
    name: s.name ?? null,
    startedAt: s.startedAt,
    lastAt: s.endedAt,
    current: s.current,
    startedBy: s.startedBy ?? null,
    summary: s.summary ?? null,
  }));

/**
 * A session's name in the list: the one a person gave its tab, else its summary's title once written, else the first
 * thing a person said in it.
 */
export const sessionTitle = (s: Pick<ChatSession, "title" | "summary" | "name">) =>
  s.name || ((s.summary?.status === "done" ? s.summary.title : null) ?? s.title);

/** The latest session of the conversation's main (`first`) branch, so returning to it continues instead of forking. */
export function mainSessionTarget(sessions: readonly ConversationSession[]): { id: string; current: boolean } | null {
  if (sessions.length === 0) return { id: FIRST_ID, current: true };
  const head = latestOfTab(sessions, FIRST_SESSION_KEY);
  return head ? { id: head.id ?? FIRST_ID, current: head.current } : null;
}

export interface SessionsView {
  sessions: ChatSession[];
  /** The server has no sessions yet: these are the phone's own boundaries. */
  local: boolean;
  /**
   * The server's current session as it sent it: its stretches (`spans`, a reopened session's earlier ones) and the runs
   * that stayed in the session before (`heldRunIds`). Null on the phone's own boundaries.
   */
  current?: ConversationSession | null;
  /** The head to reopen when returning to the main (`first`) conversation, avoiding a duplicate fork from `first`. */
  main?: { id: string; current: boolean } | null;
}

/** The whole conversation, before any boundary: the first of the local list, to go back to everything. */
export const ALL_ID = "local-all";
const EPOCH = new Date(0).toISOString();

export interface LocalSessions {
  starts: { id: string; startedAt: string }[];
  current: string | null;
}

const keyOf = (orgId: string, channelId: string) => `${orgId}:${channelId}`;

function parseAll(raw: string | null): Record<string, LocalSessions> {
  if (!raw) return {};
  try {
    const all = JSON.parse(raw) as unknown;
    return all && typeof all === "object" && !Array.isArray(all) ? (all as Record<string, LocalSessions>) : {};
  } catch {
    return {};
  }
}

/** A conversation's local boundaries, as stored (an unreadable or missing value: none). */
export function localOf(raw: string | null, orgId: string, channelId: string): LocalSessions {
  const one = parseAll(raw)[keyOf(orgId, channelId)];
  if (!one || !Array.isArray(one.starts)) return { starts: [], current: null };
  return {
    starts: one.starts.filter((s) => typeof s?.id === "string" && typeof s?.startedAt === "string"),
    current: typeof one.current === "string" ? one.current : null,
  };
}

/** The stored value with one conversation's boundaries replaced. */
export function withLocal(raw: string | null, orgId: string, channelId: string, value: LocalSessions): string {
  return JSON.stringify({ ...parseAll(raw), [keyOf(orgId, channelId)]: value });
}

/** A new boundary, now: it becomes the current session. */
export function withLocalStart(local: LocalSessions, now: Date): LocalSessions {
  const id = `local-${now.getTime()}`;
  return { starts: [...local.starts, { id, startedAt: now.toISOString() }], current: id };
}

/**
 * The local boundaries as the list shows them, newest first: the whole conversation first of all (oldest), then each
 * boundary, the current one marked (the latest when none was chosen; the whole conversation when there is none).
 */
export function localSessions(local: LocalSessions): ChatSession[] {
  const current = local.current ?? local.starts.at(-1)?.id ?? ALL_ID;
  const all: ChatSession[] = [
    { id: ALL_ID, title: null, startedAt: EPOCH, lastAt: null, current: current === ALL_ID },
    ...local.starts.map((s) => ({
      id: s.id,
      title: null,
      startedAt: s.startedAt,
      lastAt: null,
      current: s.id === current,
    })),
  ];
  return all.reverse();
}

/** Where the screen starts: the current session's start; null shows the whole conversation. */
export function sessionStart(sessions: readonly ChatSession[]): string | null {
  const current = sessions.find((s) => s.current);
  return current && current.startedAt !== EPOCH ? current.startedAt : null;
}

/**
 * The messages of the current session: from its start, and every message of mine still being sent (it belongs to
 * now). Works whether or not the server already filters.
 */
export function afterSession<M extends { createdAt: string; local?: unknown }>(
  messages: readonly M[],
  start: string | null,
): readonly M[] {
  if (!start) return messages;
  const at = Date.parse(start);
  if (!Number.isFinite(at)) return messages;
  return messages.filter((m) => Boolean(m.local) || Date.parse(m.createdAt) >= at);
}

/**
 * What the conversation shows in its current session: with the server's session, the shared rule the web uses
 * (`inCurrentSession`: a reopened session comes back whole, a run that stayed in the session before keeps its replies
 * there); on a server from before sessions, from the phone's own boundary (`afterSession`). A message of mine still
 * being sent always belongs to now.
 */
export function inSessionView<M extends { createdAt: string; agentRunId?: string | null; local?: unknown }>(
  messages: readonly M[],
  view: Pick<SessionsView, "sessions" | "current"> | null | undefined,
): readonly M[] {
  if (view?.current) {
    const current = view.current;
    return messages.filter((m) => Boolean(m.local) || inCurrentSession(m, current));
  }
  return afterSession(messages, sessionStart(view?.sessions ?? []));
}

/** The earliest moment the current session reaches (its start or a stretch it carries): older pages stop there. */
export function sessionFloor(current: Pick<ConversationSession, "startedAt" | "spans"> | null | undefined) {
  if (!current) return null;
  return [current.startedAt, ...current.spans.map((s) => s.from)].reduce((a, b) => (b < a ? b : a));
}

/** The runs that stayed in the session before the pencil: their working lines don't follow into the new one. */
export const heldRuns = heldRunsOf;

/** Schwarzian transform: parses each `startedAt` once in O(N) instead of O(N log N) inside `.sort()`. */
function sortNewestByStartedAt<T extends { startedAt: string }>(items: readonly T[]): T[] {
  const n = items.length;
  if (n <= 1) return [...items];
  const keyed = new Array<{ item: T; ts: number }>(n);
  for (let i = 0; i < n; i++) {
    const item = items[i] as T;
    keyed[i] = { item, ts: Date.parse(item.startedAt) };
  }
  keyed.sort((a, b) => b.ts - a.ts);
  const out = new Array<T>(n);
  for (let i = 0; i < n; i++) out[i] = (keyed[i] as { item: T }).item;
  return out;
}

/** The earlier sessions, for "Sessões anteriores": every one but the current, newest first. */
export function earlierSessions(sessions: readonly ChatSession[]): ChatSession[] {
  const filtered: ChatSession[] = [];
  for (let i = 0; i < sessions.length; i++) {
    const s = sessions[i] as ChatSession;
    if (!s.current) filtered.push(s);
  }
  return sortNewestByStartedAt(filtered);
}

/**
 * A session the person started with the pencil (or reopened), not the conversation's first: it opens empty, with no
 * greeting, checklist or first-day message. True when an earlier session exists before the current one, the
 * server's or the phone's own boundaries alike (the phone's "whole conversation" counts as the earliest).
 */
export function freshSession(sessions: readonly ChatSession[]): boolean {
  const current = sessions.find((s) => s.current);
  if (!current) return false;
  const at = Date.parse(current.startedAt);
  if (!Number.isFinite(at)) return false;
  return sessions.some((s) => s !== current && Date.parse(s.startedAt) < at);
}

/**
 * What the conversation's header says of the session on show (the lab's session tab, docs/adr/doug-0070-native-chrome.md):
 * its title, or `null` with `fresh` for one just started with "+". Nothing while the conversation has one session only.
 */
export function headerSession(sessions: readonly ChatSession[]): { title: string | null; fresh: boolean } | null {
  if (sessions.length < 2) return null;
  const current = sessions.find((s) => s.current);
  if (!current) return null;
  return { title: sessionTitle(current), fresh: freshSession(sessions) };
}

/** A tab's name: the one a person gave it, else the first thing said in it; null with nothing yet. */
const tabTitle = (tab: Pick<DmTab, "name" | "title">) => tab.name || tab.title;

/** The header's line in a tab opened on a computer: its name, or a new one's; nothing until its name is known. */
export function tabHeader(tabs: readonly DmTab[], channelId: string): { title: string | null; fresh: boolean } | null {
  const tab = tabs.find((one) => one.id === channelId);
  return tab ? { title: tabTitle(tab), fresh: !tab.used } : null;
}

/** A row of "Sessões anteriores": an earlier session of the DM, or another conversation (`open`: a channel to go to). */
export interface EarlierRow extends ChatSession {
  open?: string;
}

/**
 * "Sessões anteriores" with an agent's tabs among them, newest first: the DM's earlier sessions and the tabs with
 * something said in them, never the conversation on show. From a tab, the DM's current session is one to go back to.
 */
export function earlierRows(input: {
  sessions: readonly ChatSession[];
  tabs: readonly DmTab[];
  baseId: string;
  channelId: string;
}): EarlierRow[] {
  const { sessions, tabs, baseId, channelId } = input;
  const combined: EarlierRow[] = [];
  if (channelId === baseId) {
    for (let i = 0; i < sessions.length; i++) {
      const s = sessions[i] as ChatSession;
      if (!s.current) combined.push(s);
    }
  } else {
    for (let i = 0; i < sessions.length; i++) {
      const s = sessions[i] as ChatSession;
      combined.push(s.current ? { ...s, open: baseId } : s);
    }
  }
  for (let i = 0; i < tabs.length; i++) {
    const tab = tabs[i] as DmTab;
    // The DM itself is its sessions, once it has any.
    if (tab.used && tab.id !== channelId && !(tab.id === baseId && sessions.length > 0)) {
      combined.push({
        id: tab.id,
        title: tabTitle(tab),
        startedAt: tab.startedAt,
        lastAt: tab.lastAt ?? null,
        current: false,
        open: tab.id,
      });
    }
  }
  return sortNewestByStartedAt(combined);
}
