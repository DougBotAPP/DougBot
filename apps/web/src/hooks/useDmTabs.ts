import { type ConversationSession, type DirectMessage, type DmTab, keys } from "@dougbot/client";
import { latestTab } from "@dougbot/client/lib/dm-tabs";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { useApi } from "@/api/context";
import { STORAGE_KEYS, sessionStore, storage } from "@/lib/storage";

type Directory = { tabs: DmTab[] };
export interface DmTabs {
  active: string;
  entries: Directory["tabs"];
  select: (id: string) => void;
  create: (initial?: string) => Promise<void>;
  takeInitial: (id: string) => string | undefined;
  rename: (id: string, title: string) => Promise<void>;
  refresh: () => void;
  busy: boolean;
  /** Known only from the list of DMs, its directory still on its way: which one is in front, not yet what each is. */
  partial?: true;
}

// The original channel keeps its historical chains. Each new tab is a whole DM, addressed by channel id.
export function tabSessions(legacy: ConversationSession[], base: string, tabs: DmTabs): ConversationSession[] {
  const list: ConversationSession[] = [];
  for (const entry of tabs.entries) {
    const original = entry.id === base;
    if (original && legacy.length) continue;
    list.push({
      id: original ? null : entry.id,
      startedAt: entry.startedAt,
      endedAt: null,
      current: entry.id === tabs.active,
      title: entry.title,
      name: entry.name,
      messages: entry.used ? 1 : 0,
      spans: [],
      heldRunIds: [],
      continuesId: null,
    });
  }
  return [...legacy.map((s) => (tabs.active === base ? s : { ...s, current: false })), ...list];
}

/** Where this browser keeps the tab in front of a DM (`base`: the agent's own conversation). */
const frontKey = (userId: string, orgId: string, base: string | undefined) =>
  `${STORAGE_KEYS.sessionTabs}.active.${userId}.${orgId}.${base}`;

/** An agent's tabs as the list of DMs already here knows them, until the directory answers. */
const listedTabs = (dm: DirectMessage | undefined): Directory | undefined =>
  dm && {
    tabs: [dm, ...(dm.tabs ?? [])].map((c) => ({
      id: c.channelId,
      startedAt: c.openedAt ?? c.lastMessage?.createdAt ?? "",
      name: null,
      title: null,
      used: Boolean(c.lastMessage),
      lastAt: c.lastMessage?.createdAt ?? null,
    })),
  };

/** The tab picked in this window where the browser keeps no storage, and per-key caches/listeners while mounted. */
const picked = new Map<string, string>();
const sessionCache = new Map<string, string | null>();
const localCache = new Map<string, string | null>();
const watchers = new Map<string, Set<() => void>>();
const ACTIVE_PREFIX = `${STORAGE_KEYS.sessionTabs}.active.`;
let storageListenerInstalled = false;

function notifyKey(key: string) {
  const list = watchers.get(key);
  if (!list) return;
  for (const told of list) told();
}

function ensureStorageListener() {
  if (storageListenerInstalled || typeof window === "undefined") return;
  storageListenerInstalled = true;
  window.addEventListener("storage", (event: StorageEvent) => {
    if (event.key === null) {
      localCache.clear();
      for (const list of watchers.values()) for (const told of list) told();
      return;
    }
    if (!event.key.startsWith(ACTIVE_PREFIX)) return;
    if (watchers.has(event.key)) {
      localCache.set(event.key, event.newValue);
      notifyKey(event.key);
    } else {
      localCache.delete(event.key);
    }
  });
}

function readCachedSession(key: string): string | null {
  if (sessionCache.has(key)) return sessionCache.get(key) ?? null;
  return sessionStore.get(key);
}

function readCachedLocal(key: string): string | null {
  if (localCache.has(key)) return localCache.get(key) ?? null;
  return storage.get(key);
}

function watchFrontKey(
  key: string,
  told: () => void,
  sessionSeed: { current: { key: string; value: string | null } | null },
  localSeed: { current: { key: string; value: string | null } | null },
) {
  ensureStorageListener();
  let list = watchers.get(key);
  if (!list) {
    list = new Set();
    watchers.set(key, list);
    if (!sessionCache.has(key)) {
      const value = sessionSeed.current?.key === key ? sessionSeed.current.value : sessionStore.get(key);
      sessionCache.set(key, value);
    }
    if (!localCache.has(key) && localSeed.current?.key === key) {
      localCache.set(key, localSeed.current.value);
    }
  }
  sessionSeed.current = null;
  localSeed.current = null;
  list.add(told);
  return () => {
    list.delete(told);
    if (list.size === 0) {
      watchers.delete(key);
      sessionCache.delete(key);
      localCache.delete(key);
    }
  };
}

function setFront(key: string, id: string) {
  const prevSession = readCachedSession(key);
  const prevLocal = readCachedLocal(key);
  if (prevSession === id && prevLocal === id && !picked.has(key)) return;
  if (prevSession !== id) sessionStore.set(key, id);
  if (prevLocal !== id) storage.set(key, id);
  const persisted = sessionStore.get(key) === id;
  if (persisted) {
    picked.delete(key);
    if (watchers.has(key)) sessionCache.set(key, id);
  } else {
    picked.set(key, id);
    if (watchers.has(key)) sessionCache.set(key, null);
  }
  if (watchers.has(key)) localCache.set(key, prevLocal === id ? id : storage.get(key));
  notifyKey(key);
}

/**
 * Puts a DM's tab in front: a row or a link that names that conversation (`/c/<channel>`). Its page may already be
 * there, kept hidden (chat/channel-keep-alive.tsx): it shows this tab when it comes back.
 */
export function frontDmTab(userId: string, orgId: string, base: string, id: string) {
  setFront(frontKey(userId, orgId, base), id);
}

export function useDmTabs(
  userId: string,
  orgId: string,
  agentId: string | undefined,
  base: string | undefined,
): DmTabs | undefined | null | { error: unknown; retry: () => void } {
  const api = useApi();
  const qc = useQueryClient();
  const key = keys.dmTabs(orgId, userId, base);
  const local = frontKey(userId, orgId, base);
  const initialPost = useRef<{ id: string; body: string } | null>(null);
  const sessionSeed = useRef<{ key: string; value: string | null } | null>(null);
  const localSeed = useRef<{ key: string; value: string | null } | null>(null);
  const directory = useQuery({
    queryKey: key,
    enabled: Boolean(base && agentId && api.dms.tabs),
    queryFn: async () => {
      if (!agentId || !api.dms.tabs) throw new Error("Missing DM");
      return api.dms.tabs(orgId, agentId);
    },
    retry: false,
  });
  const subscribe = useCallback(
    (told: () => void) => (base ? watchFrontKey(local, told, sessionSeed, localSeed) : () => {}),
    [base, local],
  );
  const getSnapshot = useCallback(() => {
    if (!base) return null;
    if (sessionCache.has(local)) return sessionCache.get(local) ?? picked.get(local) ?? null;
    if (sessionSeed.current?.key === local) return sessionSeed.current.value ?? picked.get(local) ?? null;
    const saved = sessionStore.get(local);
    sessionSeed.current = { key: local, value: saved };
    return saved ?? picked.get(local) ?? null;
  }, [base, local]);
  // This window's own choice; a window just opened goes to the conversation said to last, wherever that was (another
  // window, the desktop app, the phone), else, from a server that doesn't say when, to this browser's last choice.
  const chosen = useSyncExternalStore(subscribe, getSnapshot);
  // Until the directory answers, a round trip later, the list of DMs says which conversation is in front: its messages
  // show at once. Never in the place of one picked here that the list doesn't have.
  const listed = directory.isPending
    ? listedTabs(qc.getQueryData<DirectMessage[]>(keys.dms(orgId))?.find((d) => d.channelId === base))
    : undefined;
  const partial = Boolean(listed && (!chosen || listed.tabs.some((t) => t.id === chosen)));
  const known = directory.data ?? (partial ? listed : undefined);
  let fallbackLocal: string | null = null;
  const latestId = chosen ?? latestTab(known?.tabs ?? [])?.id;
  if (!latestId && base) {
    if (localCache.has(local)) {
      fallbackLocal = localCache.get(local) ?? null;
    } else {
      fallbackLocal = storage.get(local);
      if (watchers.has(local)) localCache.set(local, fallbackLocal);
      else localSeed.current = { key: local, value: fallbackLocal };
    }
  }
  const wanted = latestId ?? fallbackLocal;
  const ready = Boolean(base && agentId && directory.data);
  // Kept for this window, so a message in another conversation never takes the screen from under the person.
  useEffect(() => {
    if (ready && base && !readCachedSession(local)) {
      const next = wanted ?? base;
      sessionStore.set(local, next);
      if (watchers.has(local)) sessionCache.set(local, sessionStore.get(local));
    }
  }, [ready, base, local, wanted]);
  const select = (id: string) => setFront(local, id);
  const create = useMutation({
    mutationFn: async (initial?: string) => {
      if (!agentId) throw new Error("Missing agent");
      const { channelId } = await api.dms.open(orgId, { agentId }, crypto.randomUUID());
      if (channelId === base) throw new Error("This server cannot open independent tabs");
      await qc.cancelQueries({ queryKey: key });
      qc.setQueryData<Directory>(key, (old) => ({
        tabs: [
          { id: channelId, startedAt: new Date().toISOString(), used: false, name: null, title: null },
          ...(old?.tabs ?? []).filter((t) => t.id !== channelId),
        ],
      }));
      if (initial) initialPost.current = { id: channelId, body: initial };
      select(channelId);
    },
  });
  if (base && agentId && api.dms.tabs && !known && directory.isPending) return null;
  if (!base || !agentId || !api.dms.tabs) return;
  if (!known?.tabs.some((t) => t.id === base))
    return { error: directory.error ?? new Error("Missing DM"), retry: () => void directory.refetch() };
  const entries = known.tabs;
  return {
    ...(partial && { partial }),
    entries,
    active: entries.find((t) => t.id === wanted)?.id ?? base,
    select,
    create: create.mutateAsync,
    takeInitial: (id) => {
      if (initialPost.current?.id !== id) return;
      const { body } = initialPost.current;
      initialPost.current = null;
      return body;
    },
    busy: create.isPending,
    refresh: () => void directory.refetch(),
    rename: async (id, title) => {
      if (!api.sessions?.rename) throw new Error("This server cannot rename tabs");
      await api.sessions.rename(orgId, id, "first", title);
      await directory.refetch();
    },
  };
}
