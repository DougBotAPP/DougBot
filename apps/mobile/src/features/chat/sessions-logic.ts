/**
 * Nova sessão (the pencil at the conversation's top right, docs/adr/doug-0056-redesign-vidro-celular.md): a fresh session with
 * the conversation's agent, the earlier ones kept under "···" › "Sessões anteriores". The server's routes are the
 * web's part of the redesign; until a server has them (`routeMissing`), each conversation keeps its boundaries on the
 * phone, so the pencil still clears the screen and the list still reopens them. The agent's own context is reset only
 * by the server: the local boundary is a view. Pure, so it is unit-tested; the calls are in `sessions.ts`.
 */
export interface ChatSession {
  id: string;
  title: string | null;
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

/** The server's sessions as the phone keeps them: every one with an id. */
export const fromServer = (sessions: readonly (Omit<ChatSession, "id"> & { id: string | null })[]): ChatSession[] =>
  sessions.map((s) => ({ ...s, id: s.id ?? FIRST_ID }));

/**
 * Back to an earlier session on the server: `PUT …/sessions/current`, or `POST …/sessions/{id}/reopen` on a server from
 * before that route (`missing` says the first wasn't there). Never the phone's own boundaries: these are the server's.
 */
export async function reopenOnServer(
  request: (path: string, init: { method: string; json: unknown }) => Promise<unknown>,
  missing: (e: unknown) => boolean,
  base: string,
  id: string,
): Promise<void> {
  try {
    await request(`${base}/current`, { method: "PUT", json: { id } });
  } catch (e) {
    if (!missing(e)) throw e;
    await request(`${base}/${encodeURIComponent(id)}/reopen`, { method: "POST", json: {} });
  }
}

/** A session's name in the list: its summary's title once written, else the first thing a person said in it. */
export const sessionTitle = (s: Pick<ChatSession, "title" | "summary">) =>
  (s.summary?.status === "done" ? s.summary.title : null) ?? s.title;

export interface SessionsView {
  sessions: ChatSession[];
  /** The server has no sessions yet: these are the phone's own boundaries. */
  local: boolean;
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

/** The earlier sessions, for "Sessões anteriores": every one but the current, newest first. */
export const earlierSessions = (sessions: readonly ChatSession[]) =>
  [...sessions].filter((s) => !s.current).sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));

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
