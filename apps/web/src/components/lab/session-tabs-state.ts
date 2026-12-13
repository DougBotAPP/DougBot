import { type ConversationSession, latestOfChains } from "@dougbot/client";

export const FIRST_SESSION_KEY = "first";
export const DEFAULT_SEED_TABS = 4;

export function sessionKey(id: string | null): string {
  return id ?? FIRST_SESSION_KEY;
}

export function sessionStorageKey(orgId: string, channelId: string): string {
  return `dougbot.sessionTabs:${orgId}:${channelId}`;
}

export function readOpenTabKeys(storageKey: string): string[] | null {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string" && item.length > 0)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function writeOpenTabKeys(storageKey: string, keys: readonly string[]): void {
  try {
    localStorage.setItem(storageKey, JSON.stringify(keys));
  } catch {
    // Storage full or unavailable in restricted browser contexts.
  }
}

export function sameTabKeys(a: readonly string[] | null, b: readonly string[]): boolean {
  return a !== null && a.length === b.length && a.every((v, i) => v === b[i]);
}

function buildChainForwardMap(sessions: readonly ConversationSession[]): Map<string, string> {
  const direct = new Map<string, string>();
  for (const s of sessions) {
    const k = sessionKey(s.id);
    if (s.continuesId) {
      direct.set(s.continuesId, k);
    } else if (s.spans.some((span) => new Date(span.from).getTime() === 0)) {
      direct.set(FIRST_SESSION_KEY, k);
    }
  }
  const resolved = new Map<string, string>();
  for (const key of direct.keys()) {
    let cur = key;
    const seen = new Set<string>([cur]);
    while (direct.has(cur)) {
      const next = direct.get(cur) as string;
      if (seen.has(next)) break;
      seen.add(next);
      cur = next;
    }
    resolved.set(key, cur);
  }
  return resolved;
}

/**
 * Reconciles the persisted list of open Chrome-like session tabs against the server's latest chains:
 * - First visit seeds up to `DEFAULT_SEED_TABS` recent non-empty sessions chronologically with current on the right.
 * - Reopening an earlier session forwards its old key in-place so tabs keep their horizontal position.
 * - Any newly created or activated current session not yet in `storedKeys` opens at the right.
 */
export function resolveSessionTabs(
  sessions: readonly ConversationSession[],
  storedKeys: readonly string[] | null,
): { open: ConversationSession[]; closed: ConversationSession[]; keys: string[] } {
  const chains = latestOfChains(sessions).filter((s) => s.current || s.messages > 0 || s.spans.length > 0);
  if (chains.length === 0) {
    return { open: [], closed: [], keys: [] };
  }

  const byKey = new Map(chains.map((s) => [sessionKey(s.id), s] as const));
  const current = chains.find((s) => s.current) ?? null;

  if (storedKeys === null) {
    const earlier = chains.filter((s) => !s.current).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    const seedEarlier = earlier.slice(0, DEFAULT_SEED_TABS - (current ? 1 : 0)).reverse();
    const open = current ? [...seedEarlier, current] : seedEarlier;
    const openSet = new Set(open.map((s) => sessionKey(s.id)));
    const closed = earlier.filter((s) => !openSet.has(sessionKey(s.id)));
    return { open, closed, keys: open.map((s) => sessionKey(s.id)) };
  }

  const forwarded = buildChainForwardMap(sessions);
  const open: ConversationSession[] = [];
  const openSet = new Set<string>();

  for (const rawKey of storedKeys) {
    const targetKey = forwarded.get(rawKey) ?? rawKey;
    const session = byKey.get(targetKey);
    if (!session || openSet.has(targetKey)) continue;
    openSet.add(targetKey);
    open.push(session);
  }

  if (current) {
    const curKey = sessionKey(current.id);
    if (!openSet.has(curKey)) {
      openSet.add(curKey);
      open.push(current);
    }
  }

  const closed = chains
    .filter((s) => !openSet.has(sessionKey(s.id)))
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));

  return { open, closed, keys: open.map((s) => sessionKey(s.id)) };
}

/**
 * Computes next open keys and which session (if any) must become active when closing `closingKey`:
 * - Closing an inactive tab leaves the active conversation untouched.
 * - Closing the active tab picks its right neighbor, or left neighbor if rightmost.
 * - Closing the only open tab replaces it with the newest closed session when available.
 */
export function closeTabTarget(
  open: readonly ConversationSession[],
  closed: readonly ConversationSession[],
  closingKey: string,
): { nextKeys: string[]; reopenId: string | null | undefined } {
  const index = open.findIndex((s) => sessionKey(s.id) === closingKey);
  if (index < 0) {
    return { nextKeys: open.map((s) => sessionKey(s.id)), reopenId: undefined };
  }

  const closing = open[index] as ConversationSession;
  const remaining = open.filter((_, i) => i !== index);

  if (remaining.length > 0) {
    const nextKeys = remaining.map((s) => sessionKey(s.id));
    if (!closing.current) return { nextKeys, reopenId: undefined };
    const neighbor = remaining[Math.min(index, remaining.length - 1)] as ConversationSession;
    return { nextKeys, reopenId: neighbor.id };
  }

  const fallback = closed[0];
  if (!fallback) {
    return { nextKeys: [closingKey], reopenId: undefined };
  }
  return { nextKeys: [sessionKey(fallback.id)], reopenId: fallback.id };
}
