import { STORAGE_KEYS, storage } from "./storage";

/*
 * The session tabs a person keeps open in each conversation, on this device (docs/adr/doug-0056-conversation-sessions.md,
 * addendum 2026-12-10): the server knows only which session is current, the tabs around it are the person's own.
 */

/** How many conversations keep their tabs: the ones used least recently are forgotten first. */
export const SESSION_TABS_CHANNELS = 60;

const keyOf = (userId: string, orgId: string) => `${STORAGE_KEYS.sessionTabs}.${userId}.${orgId}`;

interface TabsCacheEntry {
  raw: string;
  value: Readonly<Record<string, readonly string[]>>;
  lastKey: string | null;
  size: number;
}

const EMPTY_TABS: TabsCacheEntry = {
  raw: "",
  value: Object.freeze({}),
  lastKey: null,
  size: 0,
};
const CACHE_LIMIT = 16;
const tabsCache = new Map<string, TabsCacheEntry>();

function setCachedTabs(key: string, entry: TabsCacheEntry) {
  tabsCache.delete(key);
  tabsCache.set(key, entry);
  if (tabsCache.size > CACHE_LIMIT) {
    const oldest = tabsCache.keys().next().value;
    if (oldest !== undefined) tabsCache.delete(oldest);
  }
}

function readRawTabs(key: string): string | null {
  try {
    if (localStorage.length === 0) {
      tabsCache.clear();
      return null;
    }
  } catch {
    tabsCache.clear();
    return null;
  }
  return storage.get(key);
}

function readAll(key: string): TabsCacheEntry {
  const raw = readRawTabs(key);
  if (raw === null) {
    tabsCache.delete(key);
    return EMPTY_TABS;
  }
  const cached = tabsCache.get(key);
  if (cached && cached.raw === raw) return cached;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      const entry: TabsCacheEntry = { raw, value: EMPTY_TABS.value, lastKey: null, size: 0 };
      setCachedTabs(key, entry);
      return entry;
    }
    const out: Record<string, readonly string[]> = {};
    let lastKey: string | null = null;
    let size = 0;
    for (const [channelId, keys] of Object.entries(value)) {
      if (Array.isArray(keys)) {
        out[channelId] = keys.filter((k): k is string => typeof k === "string");
        lastKey = channelId;
        size++;
      }
    }
    const entry: TabsCacheEntry = { raw, value: out, lastKey, size };
    setCachedTabs(key, entry);
    return entry;
  } catch {
    const entry: TabsCacheEntry = { raw, value: EMPTY_TABS.value, lastKey: null, size: 0 };
    setCachedTabs(key, entry);
    return entry;
  }
}

function sameKeys(a: readonly string[] | undefined, b: readonly string[]): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** The open tabs kept for a conversation, or null when none were kept. */
export function storedSessionTabs(userId: string, orgId: string, channelId: string): string[] | null {
  const value = readAll(keyOf(userId, orgId)).value;
  const tabs = Object.hasOwn(value, channelId) ? value[channelId] : undefined;
  return tabs ? [...tabs] : null;
}

/** Keeps a conversation's open tabs, as the most recently used conversation. */
export function storeSessionTabs(userId: string, orgId: string, channelId: string, keys: readonly string[]) {
  const key = keyOf(userId, orgId);
  const current = readAll(key);
  if (
    current.lastKey === channelId &&
    current.size <= SESSION_TABS_CHANNELS &&
    Object.hasOwn(current.value, channelId) &&
    sameKeys(current.value[channelId], keys)
  ) {
    return;
  }
  const ordered: string[] = [];
  for (const existing of Object.keys(current.value)) if (existing !== channelId) ordered.push(existing);
  ordered.push(channelId);
  const start = Math.max(0, ordered.length - SESSION_TABS_CHANNELS);
  const next: Record<string, readonly string[]> = {};
  const copy = [...keys];
  for (let i = start; i < ordered.length; i++) {
    const id = ordered[i] as string;
    next[id] = id === channelId ? copy : (current.value[id] as readonly string[]);
  }
  const raw = JSON.stringify(next);
  storage.set(key, raw);
  setCachedTabs(key, { raw, value: next, lastKey: channelId, size: ordered.length - start });
}
