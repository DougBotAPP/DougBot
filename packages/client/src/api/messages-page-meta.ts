import type { QueryClient } from "@tanstack/react-query";

/** Messages per page: the latest page, then older pages on scroll-up. */
export const MESSAGES_PAGE = 100;

interface MessagesPageMeta {
  pageLimit: number;
  hasMore: boolean;
}

const metaMaps = new WeakMap<QueryClient, Map<string, MessagesPageMeta>>();
const subscribedClients = new WeakSet<QueryClient>();

function ensureMetaMap(qc: QueryClient): Map<string, MessagesPageMeta> {
  let map = metaMaps.get(qc);
  if (!map) {
    map = new Map<string, MessagesPageMeta>();
    metaMaps.set(qc, map);
  }
  if (!subscribedClients.has(qc)) {
    subscribedClients.add(qc);
    qc.getQueryCache().subscribe((event) => {
      if (event.type !== "removed") return;
      const key = event.query.queryKey;
      if (
        key[0] === "org" &&
        typeof key[1] === "string" &&
        key[2] === "channel" &&
        typeof key[3] === "string" &&
        key[4] === "messages" &&
        key.length === 5
      ) {
        map?.delete(`${key[1]}:${key[3]}`);
      }
    });
  }
  return map;
}

/**
 * Records that a channel's latest message list in `qc` came from the server (not a disk snapshot).
 * Pass `pageLimit` and `hasMore` on a full-page read; omit them on an incremental `after` catch-up so the prior page
 * limit and `hasMore` flag stay intact.
 */
export function markMessagesServed(
  qc: QueryClient,
  orgId: string,
  channelId: string,
  pageLimit?: number,
  hasMore?: boolean,
): void {
  const map = ensureMetaMap(qc);
  const id = `${orgId}:${channelId}`;
  const prev = map.get(id);
  map.set(id, {
    pageLimit: pageLimit ?? prev?.pageLimit ?? MESSAGES_PAGE,
    hasMore: hasMore ?? prev?.hasMore ?? false,
  });
}

/** Whether a channel's latest page in the cache was read from the server rather than hydrated from disk. */
export function messagesServed(qc: QueryClient, orgId: string, channelId: string): boolean {
  return metaMaps.get(qc)?.has(`${orgId}:${channelId}`) ?? false;
}

/** Page size of the latest server-fetched page for a channel (`PREFETCH_MESSAGES_PAGE` when prefetched, else `MESSAGES_PAGE`). */
export function messagesPageLimit(qc: QueryClient, orgId: string, channelId: string): number {
  return metaMaps.get(qc)?.get(`${orgId}:${channelId}`)?.pageLimit ?? MESSAGES_PAGE;
}

/**
 * True when the latest server-fetched page for a channel filled its requested `limit`, meaning older messages may still
 * exist on the server even if local deletions shrink the cached array below `pageLimit`.
 */
export function messagesPageHasMore(qc: QueryClient, orgId: string, channelId: string): boolean {
  return metaMaps.get(qc)?.get(`${orgId}:${channelId}`)?.hasMore ?? false;
}
