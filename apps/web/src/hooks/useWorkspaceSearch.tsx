import type { SearchHit, SearchKind, SearchSort } from "@dougbot/client";
import { useChannels, useDms, useSearch } from "@dougbot/client/core-queries";
import { dmLookup } from "@dougbot/client/lib/dm-tabs";
import { rowLookup } from "@dougbot/client/lib/row-lookup";
import {
  formatSearch,
  hasSearch,
  parseSearch,
  rememberSearch,
  replyThread,
  type SearchChip,
  type SearchDirectory,
  type SearchPlace,
  type SearchWords,
  searchActors,
  searchFilterInput,
  searchPlaces,
  searchSortFor,
  searchWords,
} from "@dougbot/client/lib/search-filters";
import { SEARCH_PAGE, useSearchChange, useSearchChips } from "@dougbot/client/lib/search-recovery";
import { groupBy } from "@dougbot/ui/groups";
import { linkOptions } from "@tanstack/react-router";
import { memo, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { type CarriedSearch, type HeaderSearch, useHeaderSearch } from "@/hooks/header-search-context";
import { useDirectory } from "@/hooks/useDirectory";
import { STORAGE_KEYS, storage, storedStrings } from "@/lib/storage";

export type SearchFilter = "all" | "message" | "context_item" | "action";
const KINDS: Record<SearchFilter, SearchKind[]> = {
  all: ["action", "message", "context_item"],
  message: ["message"],
  context_item: ["context_item"],
  action: ["action"],
};
/** The team's outside actions (ADR 0064) come first: "has anyone already…?" is what they answer. */
const ORDER: SearchKind[] = ["action", "message", "context_item"];

/** Hits grouped by kind (the team's actions first), each group in the order the server ranked it. */
export function groupHits(hits: SearchHit[]) {
  const groups = groupBy(hits, (h) => h.kind);
  const rank = (k: SearchKind) => (ORDER.includes(k) ? ORDER.indexOf(k) : ORDER.length);
  return [...groups.entries()].sort(([a], [b]) => rank(a) - rank(b));
}

/**
 * Where a hit opens, at its message: a reply in its thread, a DM with tabs through its channel
 * so ChannelPage selects the conversation before opening the agent. Null when its place isn't one the person is in.
 */
export function hitLink(
  orgId: string,
  hit: SearchHit,
  channelId?: string,
  dm?: { type: "person" | "agent"; id: string; tabbed?: boolean },
) {
  if (!channelId) return null;
  const m = hit.kind === "message" ? (hit.messageId ?? undefined) : undefined;
  const search = m ? { m } : {};
  const threadId = replyThread(hit);
  if (m && threadId) return linkOptions({ to: "/org/$orgId/threads/$threadId", params: { orgId, threadId }, search });
  if (dm?.type === "agent" && !dm.tabbed)
    return linkOptions({ to: "/org/$orgId/dm/agent/$agentId", params: { orgId, agentId: dm.id }, search });
  if (dm?.type === "person")
    return linkOptions({ to: "/org/$orgId/dm/person/$userId", params: { orgId, userId: dm.id }, search });
  return linkOptions({ to: "/org/$orgId/c/$channelId", params: { orgId, channelId }, search });
}

// Several DM tabs share a name. Keep their channel ids outside the visible query.
// Ordinary and existing searches remain plain text.
export function recentKeyFor(chips: readonly SearchChip[], text: string) {
  const ids: string[] = [];
  const rest = chips.filter((c) => {
    if (c.op !== "in" || !c.place.dm) return true;
    ids.push(c.place.id);
    return false;
  });
  const query = formatSearch(rest, text);
  return ids.length ? ["", ...ids, query].join("\0") : query;
}
export function readRecent(
  key: string,
  directory: SearchDirectory,
  words: SearchWords,
  placeOf: (id: string) => SearchPlace | undefined,
) {
  const parts = key.startsWith("\0") ? key.slice(1).split("\0") : [key];
  const parsed = parseSearch(parts.pop() ?? "", directory, words);
  for (const id of parts.reverse()) {
    const place = placeOf(id);
    if (!place?.dm) return [];
    parsed.chips.unshift({ op: "in", place });
  }
  return [{ key, ...parsed, label: parts.length ? formatSearch(parsed.chips, parsed.text) : key }];
}
export type RecentQuery = ReturnType<typeof readRecent>[number];

const placeById = rowLookup<SearchPlace>((p) => p.id, "last");

/**
 * The workspace search (`GET …/search`, ADR 0123): words and filter chips, recent searches, the kind and sort, the
 * search as you type and its hits. The search page and the channel header's field each hold one.
 */
export function useWorkspaceSearch(lazy = false, initial?: { q?: string; filter?: SearchFilter; sort?: SearchSort }) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const channels = useChannels(org.id);
  const dms = useDms(org.id);
  const dir = useDirectory(org.id);
  const words = useMemo(() => searchWords(t), [t]);
  const places = useMemo(() => searchPlaces(channels.data, dms.data, true), [channels.data, dms.data]);
  // Keep the suggestions at one row per DM. A result can name any tab in that row.
  const lookup = useMemo(() => dmLookup(dms.data), [dms.data]);
  const placeOf = useMemo(() => {
    return (id: string | undefined): SearchPlace | undefined => {
      if (!id) return undefined;
      const place = placeById(places, id);
      if (place) return place;
      const dm = lookup(id);
      return dm ? { id, name: dm.with.name, dm: true } : undefined;
    };
  }, [places, lookup]);
  const directory = useMemo<SearchDirectory>(
    () => ({
      actors: searchActors(dir.members, dir.agents),
      places,
    }),
    [dir.members, dir.agents, places],
  );

  const recentKey = `${STORAGE_KEYS.searchRecent}.${me.user.id}.${org.id}`;
  const [saved, setSaved] = useState(() => ({ key: recentKey, list: storedStrings(recentKey) }));
  if (saved.key !== recentKey) setSaved({ key: recentKey, list: storedStrings(recentKey) });
  const recent = useMemo(
    () => saved.list.flatMap((key) => readRecent(key, directory, words, placeOf)),
    [saved, directory, words, placeOf],
  );
  const saveRecent = (list: string[]) => {
    setSaved({ key: recentKey, list });
    if (list.length) storage.set(recentKey, JSON.stringify(list));
    else storage.remove(recentKey);
  };

  const [initialSearch] = useState(() => parseSearch(initial?.q ?? "", directory, words));
  const [input, setInput] = useState(initialSearch.text);
  const { chips, setChips, remove, undo } = useSearchChips(org.id, input, initialSearch.chips);
  const [q, setQ] = useState(input);
  const [filter, setFilter] = useState<SearchFilter>(() => initial?.filter ?? "all");
  const [sort, setSort] = useState<SearchSort | null>(() => initial?.sort ?? null);
  // Search as you type, a beat after the last key; an operator still being typed isn't searched as words.
  useEffect(() => {
    const timer = setTimeout(() => setQ(parseSearch(input, directory, words).text), 250);
    return () => clearTimeout(timer);
  }, [input, directory, words]);
  // Removing the last chip through the suggestion still shows the messages it counted.
  const filtered = chips.length > 0 || !!undo;
  const kindChange = useSearchChange(org.id, input, filter, setFilter, !filtered);
  const effectiveSort = searchSortFor(sort, q);
  // `lazy` (the header's field, which starts with its channel's chip): filters alone wait for the results to show,
  // so arriving in a channel runs no search.
  const [shown, setShown] = useState(false);
  const held = lazy && !shown && !q.trim();
  const requestFilters = !held && (filtered || sort) ? searchFilterInput(chips, effectiveSort) : undefined;
  const limit = requestFilters ? SEARCH_PAGE : 50;
  const search = useSearch(org.id, q, filtered ? ["message"] : KINDS[filter], requestFilters);
  const pending =
    search.isLoading || search.isPlaceholderData || ((filtered || !!kindChange.undo) && search.isFetching);
  const hits = pending || search.isError ? [] : (search.data ?? []);
  const empty =
    search.isSuccess &&
    !search.isPlaceholderData &&
    search.fetchStatus === "idle" &&
    !hits.length &&
    parseSearch(input, directory, words).text === q;
  return {
    words,
    places,
    directory,
    recent,
    saveRecent,
    chips,
    setChips,
    remove,
    undo: undo ?? kindChange.undo,
    allKinds: KINDS.all,
    removeKind: () => kindChange.apply("all"),
    input,
    setInput,
    q,
    filter,
    setFilter,
    sort: effectiveSort,
    rawSort: sort,
    setSort,
    limit,
    search,
    pending,
    empty,
    hits,
    active: hasSearch(chips, q),
    filtered,
    setShown,
    placeOf,
    dmWith: (id: string | undefined) => {
      const dm = id ? lookup(id) : undefined;
      return dm?.tabs?.length ? { ...dm.with, tabbed: true } : dm?.with;
    },
    /** The search as typed, kept with the recent ones. */
    remember: () => {
      const text = recentKeyFor(chips, parseSearch(input, directory, words).text);
      if (text) saveRecent(rememberSearch(saved.list, text));
    },
    pickRecent: ({ chips, text, key }: RecentQuery) => {
      setChips(chips);
      setInput(text);
      saveRecent(rememberSearch(saved.list, key));
    },
    clear: () => {
      setChips([]);
      setInput("");
      setQ("");
    },
  };
}

export type WorkspaceSearch = ReturnType<typeof useWorkspaceSearch>;

export type { CarriedSearch };
export { useHeaderSearch };

/** Mounted lazily inside `DeferredHeaderSearchProvider` so heavy search hooks stay out of `org.$orgId`. */
export const HeaderSearchBridge = memo(function HeaderSearchBridge({
  fieldRef,
  carryRef,
  onSync,
}: {
  fieldRef: { current: { focus: () => void } | null };
  carryRef: { current: CarriedSearch | null };
  onSync: (value: HeaderSearch) => void;
}) {
  const search = useWorkspaceSearch(true);
  // biome-ignore lint/correctness/useExhaustiveDependencies: sync on reactive search values without infinite loops
  const next = useMemo<HeaderSearch>(
    () => ({ ...search, field: fieldRef, carry: carryRef }),
    [
      search.words,
      search.places,
      search.directory,
      search.recent,
      search.chips,
      search.undo?.chip,
      search.input,
      search.q,
      search.filter,
      search.sort,
      search.rawSort,
      search.limit,
      search.search.data,
      search.search.isLoading,
      search.search.isFetching,
      search.pending,
      search.empty,
      search.active,
      search.filtered,
      fieldRef,
      carryRef,
    ],
  );
  useEffect(() => {
    onSync(next);
  }, [onSync, next]);
  return null;
});
