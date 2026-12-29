import { type QueryFunctionContext, queryOptions, useQuery } from "@tanstack/react-query";
import { shareMessagePage, withLiveWork, withLocalCopies } from "../lib/message-order";
import { SIDEBAR_VIEW_DEFAULT } from "../lib/sidebar-view";
import { usePreference } from "./api-hooks";
import { BACK_TO_TAB, channelsQuery, unlessBooting } from "./boot-queries";
import { cardsInto } from "./cards-seed";
import type { ApiClient } from "./client";
import { useApi } from "./context";
import { keepWithin, keys } from "./keys";
import { outbox } from "./outbox";
import { CHAT_KEPT_MS } from "./snapshot";
import type { Agent, Message, SearchFilterInput, SearchKind, SidebarLayout, SidebarView } from "./types";

export { channelsQuery };

/** The workspace's people, for the directories and the member lists. */
export const membersQuery = (api: ApiClient, orgId: string) =>
  queryOptions({
    queryKey: keys.members(orgId),
    queryFn: () => api.orgs.members(orgId),
    staleTime: 30_000,
    refetchOnMount: unlessBooting,
    ...BACK_TO_TAB,
  });

/** The workspace's roles, top first, and the permission areas (ADR 0085). */
export const rolesQuery = (api: ApiClient, orgId: string) =>
  queryOptions({
    queryKey: keys.roles(orgId),
    queryFn: () => api.roles.list(orgId),
    staleTime: 30_000,
    refetchOnMount: unlessBooting,
  });

/**
 * Every agent of the team the server sent, unlisted ones too (`listed: false`): only for the directories, which name a
 * message's author and open a link to its public card. A list or picker reads `useAgents`.
 */
export const allAgentsQuery = (api: ApiClient, orgId: string) =>
  queryOptions({
    queryKey: keys.agents(orgId),
    queryFn: () => api.agents.list(orgId),
    staleTime: 30_000,
    refetchOnMount: unlessBooting,
    ...BACK_TO_TAB,
  });

/** Agents no longer in the team: the directories name their old messages with these (fresh with `useAgents`). */
export const formerAgentsQuery = (api: ApiClient, orgId: string) =>
  queryOptions({
    queryKey: keys.formerAgents(orgId),
    queryFn: () => api.agents.former(orgId),
    staleTime: 30_000,
    refetchOnMount: unlessBooting,
  });

export const useMembers = (orgId: string) => useQuery(membersQuery(useApi(), orgId));

export const useRoles = (orgId: string) => useQuery(rolesQuery(useApi(), orgId));

export const useAllAgents = (orgId: string, enabled = true) =>
  useQuery({ ...allAgentsQuery(useApi(), orgId), enabled });

export const useFormerAgents = (orgId: string, enabled = true) =>
  useQuery({ ...formerAgentsQuery(useApi(), orgId), enabled });

export const useChannels = (orgId: string) => useQuery(channelsQuery(useApi(), orgId));

/** The agents my lists and pickers name: a private agent (`listed: false`) stays out for whom it is unlisted. */
const listedAgents = (list: Agent[]) => list.filter((a) => a.listed !== false);

/** The team's agents my lists name (`listed`); the directories resolve every agent's name and face (`useAllAgents`). */
export const useAgents = (orgId: string, enabled = true) =>
  useQuery({ ...allAgentsQuery(useApi(), orgId), enabled, select: listedAgents });

/** A search; with `filters` (ADR 0123) it runs with no words too, as long as one filter is set. */
export const useSearch = (orgId: string, q: string, kinds: SearchKind[], filters?: SearchFilterInput) => {
  const api = useApi();
  const text = q.trim();
  const filtered = Object.keys(filters ?? {}).some((k) => k !== "sort");
  return useQuery({
    queryKey: [...keys.search(orgId, text, kinds.join(",")), filters ?? null],
    queryFn: () => api.search.query(orgId, { q: text, kinds, limit: filters ? 100 : 50, filters }),
    enabled: text.length > 0 || filtered,
    // Recheck access and the count after changing or restoring a filter, even on a phone with a warm cache.
    ...(filters ? { staleTime: 0 } : {}),
    placeholderData: keepWithin(keys.org(orgId)),
  });
};

export const dmsQuery = (api: ApiClient, orgId: string) =>
  queryOptions({
    queryKey: keys.dms(orgId),
    queryFn: () => api.dms.list(orgId),
    staleTime: 30_000,
    refetchOnMount: unlessBooting,
    ...BACK_TO_TAB,
  });

export const useDms = (orgId: string) => {
  const api = useApi();
  return useQuery(dmsQuery(api, orgId));
};

/** How my sidebar shows the agents, and what I pinned, in this workspace (the default until it loads). */
export const useSidebarView = (orgId: string): SidebarView => {
  const api = useApi();
  return (
    useQuery({
      queryKey: keys.sidebarView(orgId),
      queryFn: () => api.orgs.sidebarView(orgId),
      staleTime: 60_000,
      refetchOnMount: unlessBooting,
    }).data ?? SIDEBAR_VIEW_DEFAULT
  );
};

/** Messages per page: the latest page, then older pages on scroll-up. */
export const MESSAGES_PAGE = 100;
/** A thread's root and replies, in one read. */
export const THREAD_PAGE = 200;

/** Preserve queued sends and any live work that advanced while a complete page was in flight. */
async function readMessagePage(
  { client, queryKey }: QueryFunctionContext,
  api: ApiClient,
  orgId: string,
  channelId: string,
  threadId?: string,
) {
  const start = client.getQueryData<Message[]>(queryKey);
  const read = await api.chat.messages(orgId, channelId, {
    ...(threadId === undefined ? { limit: MESSAGES_PAGE } : { threadId, limit: THREAD_PAGE }),
    onCards: cardsInto(client, orgId, queryKey),
  });
  const now = client.getQueryData<Message[]>(queryKey);
  return withLocalCopies(withLiveWork(read, start, now), now, outbox.has, start);
}

/**
 * Initial fast channel message query sharing `keys.messages(orgId, channelId)` and `index.html`'s
 * `?limit=100&include=cards` early fetch URL without importing the full `queries.ts` module graph.
 */
export const fastMessagesQuery = (api: ApiClient, orgId: string, channelId: string) =>
  queryOptions({
    queryKey: keys.messages(orgId, channelId),
    structuralSharing: shareMessagePage,
    queryFn: (ctx) => readMessagePage(ctx, api, orgId, channelId),
    staleTime: 30_000,
    gcTime: CHAT_KEPT_MS,
    retryDelay: 300,
  });

/**
 * A thread's root and replies (the same cache the channel uses for agent replies). Until they are read, the root
 * the channel already holds stands in (`isPlaceholderData`): only the replies are still unknown.
 */
export const threadMessagesQuery = (api: ApiClient, orgId: string, channelId: string, rootId: string) =>
  queryOptions({
    queryKey: keys.thread(orgId, channelId, rootId),
    structuralSharing: shareMessagePage,
    queryFn: (ctx) => readMessagePage(ctx, api, orgId, channelId, rootId),
    staleTime: 30_000,
    refetchOnMount: "always",
  });

/** Resizing and explicit saves share the sidebar's write queue. Only a resize previews in the shared cache. */
export function usePatchSidebarLayout(orgId: string) {
  return usePreference(
    keys.sidebarView(orgId),
    (api, { layout }: { layout: SidebarLayout; resize?: boolean }) => api.orgs.patchSidebarLayout(orgId, layout),
    (view, { resize, layout }) => (resize && view ? { ...view, ...layout } : view),
  );
}
