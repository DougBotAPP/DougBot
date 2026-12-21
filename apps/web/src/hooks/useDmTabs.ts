import { type ConversationSession, type DmTab, keys } from "@dougbot/client";
import { latestTab } from "@dougbot/client/lib/dm-tabs";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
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

/** Puts a DM's tab in front before its page opens: a link that names that conversation (`/c/<channel>`). */
export function frontDmTab(userId: string, orgId: string, base: string, id: string) {
  const key = frontKey(userId, orgId, base);
  sessionStore.set(key, id);
  storage.set(key, id);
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
  const [picked, setPicked] = useState<{ local: string; id: string }>();
  const initialPost = useRef<{ id: string; body: string } | null>(null);
  const directory = useQuery({
    queryKey: key,
    enabled: Boolean(base && agentId && api.dms.tabs),
    queryFn: async () => {
      if (!agentId || !api.dms.tabs) throw new Error("Missing DM");
      return api.dms.tabs(orgId, agentId);
    },
    retry: false,
  });
  // This window's own choice; a window just opened goes to the conversation said to last, wherever that was (another
  // window, the desktop app, the phone), else, from a server that doesn't say when, to this browser's last choice.
  const chosen = picked?.local === local ? picked.id : sessionStore.get(local);
  const wanted = chosen ?? latestTab(directory.data?.tabs ?? [])?.id ?? storage.get(local);
  const ready = Boolean(base && agentId && directory.data);
  // Kept for this window, so a message in another conversation never takes the screen from under the person.
  useEffect(() => {
    if (ready && base && !sessionStore.get(local)) sessionStore.set(local, wanted ?? base);
  }, [ready, base, local, wanted]);
  const select = (id: string) => {
    sessionStore.set(local, id);
    storage.set(local, id);
    setPicked({ local, id });
  };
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
  if (base && agentId && api.dms.tabs && directory.isPending) return null;
  if (!base || !agentId || !api.dms.tabs) return;
  if (!directory.data?.tabs.some((t) => t.id === base))
    return { error: directory.error ?? new Error("Missing DM"), retry: () => void directory.refetch() };
  const entries = directory.data.tabs;
  return {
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
