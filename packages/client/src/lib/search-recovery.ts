import { useQuery } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useState } from "react";
import type { ApiClient } from "../api/client";
import { useApi } from "../api/context";
import { keys } from "../api/keys";
import type { SearchKind } from "../api/types";
import { periodLabel, type SearchChip, type SearchSort, searchChipLabel, searchFilterInput } from "./search-filters";

export const SEARCH_PAGE = 100;
const MAX_TRIES = 3;
const isDate = (chip: SearchChip) => chip.op === "during" || chip.op === "before" || chip.op === "after";

export function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Try dates first, and widening the conversation last. Repeated from/in/mentions are alternatives:
 * removing just one can only narrow the search. A private conversation always keeps its scope. */
export async function findSearchAlternative(
  search: ApiClient["search"],
  orgId: string,
  text: string,
  chips: readonly SearchChip[],
  sort: SearchSort,
  signal: AbortSignal,
) {
  if (signal.aborted) return null;
  const q = text.trim();
  if (!q && chips.length < 2) return null;
  let inCount = 0;
  let fromCount = 0;
  let mentionsCount = 0;
  for (const chip of chips) {
    if (chip.op === "in") inCount++;
    else if (chip.op === "from") fromCount++;
    else if (chip.op === "mentions") mentionsCount++;
  }
  const priority = (chip: SearchChip) => (isDate(chip) ? 0 : chip.op === "in" ? 2 : 1);
  const candidates: { chip: SearchChip; index: number }[] = [];
  for (let index = 0; index < chips.length; index++) {
    const chip = chips[index] as SearchChip;
    if (chip.op === "in" && (chip.place.dm || inCount > 1)) continue;
    if (chip.op === "from" && fromCount > 1) continue;
    if (chip.op === "mentions" && mentionsCount > 1) continue;
    candidates.push({ chip, index });
  }
  candidates.sort((a, b) => priority(a.chip) - priority(b.chip));
  const original = searchFilterInput(chips, sort);
  let tries = 0;
  for (const { chip, index } of candidates) {
    if (signal.aborted || tries === MAX_TRIES) break;
    const filters = searchFilterInput(
      chips.filter((_, i) => i !== index),
      sort,
    );
    // A later date can override an earlier one.
    if (isDate(chip) && filters.after === original.after && filters.before === original.before) continue;
    tries++;
    const hits = await search.query(orgId, { q, kinds: ["message"], limit: SEARCH_PAGE, filters }, signal);
    if (signal.aborted) return null;
    if (hits.length) return { index, count: hits.length };
  }
  return null;
}

export function alternativeLabel(
  t: TFunction,
  count: number,
  limit = Infinity,
  filter = t("searchPage.recovery.kind"),
) {
  const results = count >= limit ? t("searchPage.countMore", { count: limit }) : t("searchPage.count", { count });
  return t("searchPage.recovery.show", { results, filter });
}

export function emptySearchLabel(t: TFunction, locale: string, chips: readonly SearchChip[], text: string) {
  const during = chips.find((chip) => chip.op === "during");
  if (during?.op === "during") return t("searchPage.recovery.during", { period: periodLabel(during.value, locale) });
  if (text.trim() && chips.every((chip) => chip.op === "in" && chip.place.dm))
    return t("searchPage.empty", { q: text.trim() });
  return t("searchPage.recovery.empty");
}

/** Mounted for a settled empty result only. Keep the count alone and ask again when the person opens it. */
export function useSearchAlternative(
  t: TFunction,
  locale: string,
  orgId: string,
  text: string,
  scope: { chips: readonly SearchChip[]; sort: SearchSort } | { kinds: SearchKind[]; sort: SearchSort | null },
) {
  const api = useApi();
  const limit = scope.sort ? SEARCH_PAGE : 50;
  const result = useQuery({
    queryKey: [...keys.org(orgId), "search-alternative", text, scope],
    queryFn: async ({ signal }) => {
      // Let typing and filter picks settle, including on the phone where search runs on every key.
      await sleepAbortable(250, signal);
      if (signal.aborted) return null;
      if ("kinds" in scope) {
        const filters = scope.sort ? { sort: scope.sort } : undefined;
        const hits = await api.search.query(orgId, { q: text.trim(), kinds: scope.kinds, limit, filters }, signal);
        return hits.length ? { count: hits.length, index: null } : null;
      }
      return findSearchAlternative(api.search, orgId, text, scope.chips, scope.sort, signal);
    },
    meta: { quiet: true },
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    staleTime: 15_000,
    gcTime: 30_000,
  });
  if (!result.isSuccess || result.fetchStatus !== "idle" || !result.data) return null;
  const { index, count } = result.data;
  if (index === null) return { chip: null, label: alternativeLabel(t, count, limit) };
  if (!("chips" in scope)) return null;
  const { chips } = scope;
  const chip = chips[index];
  if (!chip) return null;
  const filter =
    isDate(chip) && chips.filter(isDate).length === 1
      ? t("searchPage.recovery.date")
      : t("searchPage.recovery.filter", { filter: searchChipLabel(t, locale, chip) });
  return { chip, label: alternativeLabel(t, count, SEARCH_PAGE, filter) };
}

/** A suggested removal is reversible only while the same search is still on the screen. */
export function useSearchChange<T>(
  orgId: string,
  input: string,
  value: T,
  setValue: (next: T) => void,
  enabled = true,
) {
  const [last, setLast] = useState<{
    orgId: string;
    input: string;
    chip?: SearchChip;
    before: T;
    after: T;
  } | null>(null);
  if (last && (!enabled || last.orgId !== orgId || last.input !== input || last.after !== value)) setLast(null);
  const apply = (after: T, chip?: SearchChip) => {
    setLast({ orgId, input, chip, before: value, after });
    setValue(after);
  };
  const undo = last ? { chip: last.chip, restore: () => setValue(last.before) } : null;
  return { apply, undo };
}

export function useSearchChips(orgId: string, input: string, initial: SearchChip[] | (() => SearchChip[])) {
  const [chips, setChips] = useState(initial);
  const { apply, undo } = useSearchChange(orgId, input, chips, setChips);
  const remove = (chip: SearchChip) => {
    if (!chips.includes(chip)) return;
    apply(
      chips.filter((c) => c !== chip),
      chip,
    );
  };
  return { chips, setChips, remove, undo };
}
