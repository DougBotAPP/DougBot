import { useChannels, useDms, useMembers } from "@dougbot/client";
import {
  dedupe,
  formatSearch,
  parseSearch,
  rememberSearch,
  SEARCH_OPS,
  type SearchChip,
  type SearchDirectory,
  type SearchPlace,
  type SearchSort,
  searchActors,
  searchChipKey,
  searchPlaces,
  searchSortFor,
  searchWords,
  typeSearch,
  typingOperator,
} from "@dougbot/client/lib/search-filters";
import { useSearchChips } from "@dougbot/client/lib/search-recovery";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { readValue, STORED, writeValue } from "@/lib/storage";
import { useDirectory, useOrgId } from "../shared/hooks";
import { conversationScope } from "./logic";

/** Who and where a search's filters can name (ADR 0123): the workspace's people and agents, my channels and DMs. */
function useSearchDirectory(orgId: string): SearchDirectory {
  const dir = useDirectory();
  const members = useMembers(orgId);
  const channels = useChannels(orgId);
  const dms = useDms(orgId);
  return useMemo<SearchDirectory>(
    () => ({
      actors: searchActors(members.data, dir.agents),
      places: searchPlaces(channels.data, dms.data),
    }),
    [members.data, dir.agents, channels.data, dms.data],
  );
}

/** This phone's recent searches kept under `key` in the stored value `name` (JSON by key), and their setter. */
function useRecentSearches(name: string, key: string) {
  const [byKey, setByKey] = useState<Record<string, string[]>>({});
  useEffect(() => {
    void readValue(name).then((v) => {
      try {
        const parsed = JSON.parse(v ?? "{}");
        if (parsed && typeof parsed === "object") setByKey(parsed);
      } catch {
        // Nothing kept.
      }
    });
  }, [name]);
  const save = (list: string[]) => {
    const next = { ...byKey, [key]: list };
    setByKey(next);
    void writeValue(name, JSON.stringify(next));
  };
  return [byKey[key] ?? [], save] as const;
}

/** The conversation sheet and both search bars share the same query, picker and result filters. */
export function useSearchDraft(place?: SearchPlace, setText?: (value: string) => void) {
  const { t } = useTranslation();
  const orgId = useOrgId();
  const words = useMemo(() => searchWords(t), [t]);
  const all = useSearchDirectory(orgId);
  const directory = useMemo(
    () => (!place || all.places.some((p) => p.id === place.id) ? all : { ...all, places: [...all.places, place] }),
    [all, place],
  );
  const [q, setQ] = useState("");
  const { chips, setChips, remove, undo } = useSearchChips(orgId, q, place ? [{ op: "in", place }] : []);
  const [sort, onSort] = useState<SearchSort | null>(null);
  const [recent, saveRecent] = useRecentSearches(
    place ? STORED.conversationSearchRecent : STORED.searchRecent,
    place ? `${orgId}:${place.id}` : orgId,
  );
  const { shown, searched, ops } = place
    ? conversationScope(place, chips)
    : { shown: chips, searched: chips, ops: SEARCH_OPS };
  const text = parseSearch(q, directory, words).text;
  const typing = typingOperator(q, words);
  const show = (value: string) => {
    setQ(value);
    setText?.(value);
  };
  const remember = () => {
    const s = formatSearch(shown, text);
    if (s) saveRecent(rememberSearch(recent, s));
  };
  const pickRecent = (s: string) => {
    const parsed = parseSearch(s, directory, words);
    setChips(parsed.chips);
    show(parsed.text);
    saveRecent(rememberSearch(recent, s));
  };
  const change = (value: string) => {
    const next = typeSearch(value, chips, directory, words, ops);
    setChips(next.chips);
    if (next.q === value) setQ(value);
    else show(next.q);
  };
  const onRemove = (chip: SearchChip) => setChips(chips.filter((c) => searchChipKey(c) !== searchChipKey(chip)));
  const onPick = (chip: SearchChip, rest: string) => {
    setChips(dedupe([...chips, chip]));
    show(rest);
  };
  const picker = typing && ops.includes(typing.op) ? { text: q, typing, directory, onPick } : null;
  const results = {
    chips: searched,
    remove,
    undo,
    text,
    directory,
    sort: searchSortFor(sort, text),
    onSort,
    onOpen: remember,
    ...(place?.dm ? {} : { onClear: () => setChips([]) }),
  };
  return {
    q,
    show,
    words,
    ops,
    shown,
    onRemove,
    change,
    remember,
    picker,
    results,
    recent,
    pickRecent,
    clearRecent: () => saveRecent([]),
    reset: () => {
      setQ("");
      setChips([]);
    },
  };
}
