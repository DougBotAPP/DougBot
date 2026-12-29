import {
  compareSessionStarts,
  FIRST_SESSION_KEY,
  reopenedSpans,
  SPANS_KEPT,
  tabResolver,
} from "@dougbot/ui/session-roots";
import { type ConversationSession, latestOfChains } from "../conversation/types";

/*
 * A conversation's sessions as a browser's tabs (docs/adr/doug-0056-conversation-sessions.md, addendum 2026-12-10).
 * A tab is a chain of sessions: reopening one makes a new session that continues it, so a tab is named by its chain's
 * root, which never changes while the person goes back and forth. Which tabs are open is the person's own (kept on
 * their device); the server only says which session is current, and that one is always open. Pure, for every app.
 */

/** The conversation's first session's key (it has no id). */
export { FIRST_SESSION_KEY };
/** How many tabs stay open at most: past it the oldest tabs not in front close. */
export const MAX_OPEN_TABS = 12;

type SessionKeyNode = Pick<ConversationSession, "id" | "continuesId" | "spans"> & {
  startedAt?: string;
  pending?: boolean;
};

/**
 * The stable key of the tab a session belongs to: its branch's root, `first` for the primary chain of the
 * conversation's first session. When an earlier session (including `first`) is reopened into independent branches,
 * the earliest continuation keeps the parent's key and each sibling branch keeps its fork session's id. A root no
 * longer listed is named by the id the chain points at.
 */
export function sessionRootKey(session: SessionKeyNode, allSessions: readonly SessionKeyNode[]): string {
  return tabResolver(allSessions, session)(session);
}

export interface SessionTab {
  rootKey: string;
  /** The chain's latest session; null only for a conversation that never had a boundary. */
  session: ConversationSession | null;
  /** The tab the conversation shows now. */
  current: boolean;
  /** Nothing was said in it yet (a tab "+" opened). */
  isEmpty: boolean;
}

export interface SessionTabs {
  tabs: SessionTab[];
  /** The chains with something in them that no tab shows, newest first: "⌄" lists them. */
  closed: ConversationSession[];
  /** The open tabs' keys in their order, what the device keeps. */
  openKeys: string[];
  currentRoot: string;
}

const hasContent = (s: Pick<ConversationSession, "messages" | "spans">) => s.messages > 0 || s.spans.length > 0;

/**
 * The tabs to show: the kept order of the tabs still on the server, the current one always among them (put at the end
 * when it is new here: a "+", a reopening from "⌄", another device), at most `MAX_OPEN_TABS`. `closing`: a current
 * tab being closed while the switch away from it is on its way, left out instead of put back.
 */
export function resolveSessionTabs({
  sessions,
  storedKeys,
  closing = null,
}: {
  sessions: readonly ConversationSession[];
  storedKeys: readonly string[] | null | undefined;
  closing?: string | null;
}): SessionTabs {
  if (sessions.length === 0)
    return {
      tabs: [{ rootKey: FIRST_SESSION_KEY, session: null, current: true, isEmpty: false }],
      closed: [],
      openKeys: [FIRST_SESSION_KEY],
      currentRoot: FIRST_SESSION_KEY,
    };
  const rootOf = tabResolver(sessions);
  const latestByRoot = new Map<string, ConversationSession>();
  for (const head of latestOfChains(sessions)) {
    const key = rootOf(head);
    const kept = latestByRoot.get(key);
    // Distinct branches have distinct keys; only a pending local preview and its server session can share one.
    if (!kept || (!kept.current && (head.current || head.startedAt > kept.startedAt))) latestByRoot.set(key, head);
  }
  const current = sessions.find((s) => s.current) ?? null;
  const currentRoot = current ? rootOf(current) : ([...latestByRoot.keys()][0] ?? FIRST_SESSION_KEY);

  const seen = new Set<string>();
  let openKeys = (storedKeys ?? [currentRoot]).filter((key) => {
    if (seen.has(key) || !latestByRoot.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (!seen.has(currentRoot) && closing !== currentRoot) openKeys.push(currentRoot);
  while (openKeys.length > MAX_OPEN_TABS) {
    const inactive = openKeys.filter((key) => key !== currentRoot);
    const oldest = inactive.reduce((a, b) =>
      (latestByRoot.get(b)?.startedAt ?? "") < (latestByRoot.get(a)?.startedAt ?? "") ? b : a,
    );
    openKeys = openKeys.filter((key) => key !== oldest);
  }

  const tabs = openKeys.map((rootKey) => {
    const session = latestByRoot.get(rootKey) ?? null;
    return {
      rootKey,
      session,
      current: rootKey === currentRoot,
      isEmpty: session ? !hasContent(session) : false,
    };
  });
  const open = new Set(openKeys);
  const closed = [...latestByRoot.entries()]
    .filter(([key, s]) => !open.has(key) && key !== currentRoot && hasContent(s))
    .map(([, s]) => s)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return { tabs, closed, openKeys, currentRoot };
}

/** A tab opened (from "⌄", or one the person went to): at the end, unless already open. */
export function openSessionTab(openKeys: readonly string[], rootKey: string): string[] {
  return openKeys.includes(rootKey) ? [...openKeys] : [...openKeys, rootKey];
}

/**
 * A tab closed as a browser closes one: closing the tab in front brings the one to its right forward, else the one to
 * its left, else none; closing another keeps the one in front.
 */
export function closeSessionTab(
  openKeys: readonly string[],
  closingRootKey: string,
  currentRootKey: string,
): { openKeys: string[]; next: string | null } {
  const at = openKeys.indexOf(closingRootKey);
  const rest = openKeys.filter((key) => key !== closingRootKey);
  if (closingRootKey !== currentRootKey) return { openKeys: rest, next: currentRootKey };
  const next = at < 0 ? null : (openKeys[at + 1] ?? openKeys[at - 1] ?? null);
  return { openKeys: rest, next };
}

/** The tab's latest session in a list: the current one when it is the tab in front, else the newest of its heads. */
export function latestOfTab(sessions: readonly ConversationSession[], rootKey: string): ConversationSession | null {
  const rootOf = tabResolver(sessions);
  let best: ConversationSession | null = null;
  for (const head of latestOfChains(sessions)) {
    if (rootOf(head) !== rootKey) continue;
    if (!best || (!best.current && (head.current || head.startedAt > best.startedAt))) best = head;
  }
  return best;
}

/**
 * The session a switch to `target`'s tab opens, as the server will make it, shown at once while it does
 * (docs/adr/doug-0056-conversation-sessions.md, addendum 2026-12-11): the same stretches (`reopenSession`'s spans), current
 * from `now`, marked `pending` with an id of its own. The server's answer takes its place.
 */
export function reopenedLocally(
  sessions: readonly ConversationSession[],
  target: ConversationSession,
  now: string,
): ConversationSession {
  const next = sessions
    .filter((s) => s.startedAt === target.endedAt && compareSessionStarts(s, target) > 0)
    .sort(compareSessionStarts)[0];
  const late = (next?.heldRunIds ?? []).filter((id) => !target.heldRunIds.includes(id));
  const spans = reopenedSpans(target, late, now);
  // A reopened session with nothing new yet is named after the oldest stretch it carries: its chain's first session.
  let root = target;
  const byId = new Map(sessions.flatMap((s) => (s.id ? [[s.id, s] as const] : [])));
  for (let hops = 0; root.continuesId && hops < sessions.length; hops++) {
    const parent = byId.get(root.continuesId);
    if (!parent) break;
    root = parent;
  }
  return {
    ...target,
    id: `pending:${sessionRootKey(target, sessions)}`,
    startedAt: now,
    endedAt: null,
    current: true,
    title: root.title ?? target.title,
    messages: 0,
    ownMessages: 0,
    spans: spans.slice(-SPANS_KEPT),
    heldRunIds: [],
    continuesId: target.id,
    summary: null,
    pending: true,
  };
}
