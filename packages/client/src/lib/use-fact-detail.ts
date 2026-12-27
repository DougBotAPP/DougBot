import { hashKey, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import { useApiQuery } from "../api/api-hooks";
import { onQueryEvent } from "../api/boot-queries";
import { useApi } from "../api/context";
import { ApiError } from "../api/http";
import { keys } from "../api/keys";
import type { Message } from "../api/types";
import { documentExcerpt, excerpt, type PickedFact } from "./origins";

const NO_MESSAGES: readonly Message[] = [];

const orNothing = <T>(ask: Promise<T>): Promise<T | null> =>
  ask.catch((e: unknown) => {
    if (e instanceof ApiError && (e.status === 403 || e.status === 404)) return null;
    throw e;
  });

function useCachedMessage(
  orgId: string,
  channelId: string,
  threadId: string | null | undefined,
  messageId: string | null,
): readonly Message[] {
  const cache = useQueryClient().getQueryCache();
  const hashes = useMemo(
    () => [
      hashKey(keys.messages(orgId, channelId)),
      ...(threadId ? [hashKey(keys.thread(orgId, channelId, threadId))] : []),
    ],
    [orgId, channelId, threadId],
  );
  const subscribe = useCallback(
    (changed: () => void) => {
      if (!messageId) return () => {};
      const stops = hashes.map((h) => onQueryEvent(cache, h, ["added", "updated", "removed"], changed));
      return () => {
        for (const stop of stops) stop();
      };
    },
    [cache, hashes, messageId],
  );
  const last = useRef(NO_MESSAGES);
  const read = () => {
    if (!messageId) return NO_MESSAGES;
    const found = hashes.flatMap((h) => (cache.get<Message[]>(h)?.state.data ?? []).filter((m) => m.id === messageId));
    const before = last.current;
    if (found.length === before.length && found.every((m, i) => m === before[i])) return before;
    last.current = found;
    return found;
  };
  return useSyncExternalStore(subscribe, read, read);
}

export function useFactDetail(orgId: string, m: Message, fact: PickedFact) {
  const api = useApi();
  const o = fact.origin;
  const chat = o?.kind === "chat" ? { orgId, messageId: o.id, threadId: m.threadId, channelId: m.channelId } : null;
  const file = o?.kind === "document" ? { orgId, artifactId: o.id, version: o.version ?? null } : null;
  const cardId = chat?.messageId ?? "";
  const card = useApiQuery(keys.messageCard(orgId, cardId), (c) => orNothing(c.chat.messageCard(orgId, cardId)), {
    enabled: Boolean(cardId),
    staleTime: 60_000,
    retry: false,
  });
  const cached = useCachedMessage(orgId, m.channelId, m.threadId, chat?.messageId ?? null);
  const artifactId = file?.artifactId ?? null;
  const artifactVersion = file?.version ?? undefined;
  const artifact = useQuery({
    queryKey: keys.artifact(orgId, artifactId ?? "", artifactVersion),
    queryFn: () => api.artifacts.get(orgId, artifactId ?? "", artifactVersion),
    enabled: Boolean(artifactId),
    staleTime: artifactVersion ? Number.POSITIVE_INFINITY : 0,
  });
  const original =
    card.data?.channelId === m.channelId &&
    cached.find((x) => x.channelId === m.channelId && x.author.type === "person");
  const quote = original
    ? excerpt(original.body, fact.text)
    : o?.kind === "document" && artifact.isSuccess
      ? documentExcerpt(artifact.data, fact.text, o.page)
      : "";
  const url = o?.kind === "web" ? o.url : null;
  const detail =
    o?.kind === "integration" ? o.label : o?.kind === "memory" ? o.date : url ? new URL(url).hostname : undefined;
  return {
    chat,
    file,
    quote,
    url,
    detail,
    kind: o?.kind ?? ("unknown" as const),
    page: o?.kind === "document" && artifact.isSuccess ? o.page : undefined,
  };
}
