import { useQuery } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useState } from "react";
import { useApi } from "../api/context";
import { keys } from "../api/keys";
import type { SearchHit } from "../api/types";
import { searchHitText } from "./message-body";
import { shownName } from "./shown-name";

/** Keep the original result, with its marks, between the two plain previews. */
export function searchNeighbours(hit: SearchHit, rows: SearchHit[]) {
  const threadOf = (row: SearchHit) => (row.threadId === row.messageId ? null : (row.threadId ?? null));
  const thread = threadOf(hit);
  const here = (row: SearchHit) =>
    row.kind === "message" &&
    row.channelIds[0] === hit.channelIds[0] &&
    (threadOf(row) === thread || (thread && row.messageId === thread));
  const index = rows.findIndex((r) => r.messageId === hit.messageId);
  // An older server may ignore `around` and return a regular page of results.
  if (index < 0 || index > 1 || rows.length - index > 2 || !rows.every(here)) return null;
  return { before: rows[index - 1], after: rows[index + 1] };
}

function line(t: TFunction, hit?: SearchHit) {
  if (!hit) return null;
  const name = hit.author?.name || hit.title;
  return {
    name: hit.author?.type === "agent" ? shownName(name) : name,
    text: searchHitText(t, hit) || t("channel.quoteNoWords"),
  };
}

/** A read only while expanded. Opening again checks access before showing any cached words. */
export function useSearchContext(t: TFunction, orgId: string, hit: SearchHit, initialExpanded = false) {
  const api = useApi();
  const channelId = hit.channelIds[0] ?? "";
  const messageId = hit.messageId ?? "";
  const [expanded, setExpanded] = useState(initialExpanded);
  const context = useQuery({
    queryKey: [...keys.org(orgId), "search-context", channelId, messageId, hit.threadId],
    queryFn: async () =>
      searchNeighbours(
        hit,
        await api.search.query(orgId, {
          q: "",
          kinds: ["message"],
          limit: 3,
          filters: { in: [channelId], around: messageId, sort: "oldest" },
        }),
      ),
    enabled: expanded && !!channelId && !!messageId,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  const pending = context.isPending || context.fetchStatus !== "idle";
  const data = expanded && !pending && !context.isError ? context.data : null;
  const status = () => {
    if (!expanded) return null;
    if (pending) return t("common.loading");
    if (context.isError) return t("searchPage.context.failed");
    if (!data) return t("searchPage.context.unavailable");
    return data.before || data.after ? null : t("searchPage.context.empty");
  };
  return {
    expanded,
    toggle: () => setExpanded(!expanded),
    before: line(t, data?.before),
    after: line(t, data?.after),
    status: status(),
    retry: expanded && context.isError && !pending ? () => void context.refetch() : null,
  };
}
