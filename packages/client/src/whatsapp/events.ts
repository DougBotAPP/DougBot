import type { InfiniteData, InvalidateQueryFilters, Query, QueryClient } from "@tanstack/react-query";
import { keys } from "../api/keys";
import type { WhatsAppMessage, WhatsAppMessageStatus } from "./types";

/**
 * Scope carried by `whatsapp.changed` realtime user events so the apps only refetch what actually changed instead
 * of invalidating the entire `keys.whatsapp(orgId)` prefix (which would trigger full-chat regex scans on `details`
 * and refetch `quickReplies`, `stickers`, `groupInfo`, `voices`, and `clients` on every text or receipt).
 */
export type WhatsAppChangedScope = "message" | "media" | "meta" | "group" | "account";

export interface WhatsAppChangedEvent {
  type: "whatsapp.changed";
  accountId?: string;
  chatId?: string;
  scope?: WhatsAppChangedScope;
  /** Optional inline message payload for zero-GET page-0 patching when provided by the server. */
  message?: WhatsAppMessage;
  /** Optional inline delivery/read receipt update for zero-GET page-0 patching. */
  receipt?: { messageId: string; status: WhatsAppMessageStatus };
}

interface SavedTail {
  pages: unknown[];
  pageParams: unknown[];
  itemField: "messages" | "chats" | null;
}

const savedTails = new WeakMap<QueryClient, Map<string, SavedTail>>();

const isMultiPageInfinite = (data: unknown): data is InfiniteData<unknown, unknown> =>
  typeof data === "object" &&
  data !== null &&
  Array.isArray((data as InfiniteData<unknown>).pages) &&
  Array.isArray((data as InfiniteData<unknown>).pageParams) &&
  (data as InfiniteData<unknown>).pages.length > 1;

function detectItemField(page: unknown): "messages" | "chats" | null {
  if (typeof page !== "object" || page === null) return null;
  if (Array.isArray((page as { messages?: unknown }).messages)) return "messages";
  if (Array.isArray((page as { chats?: unknown }).chats)) return "chats";
  return null;
}

function stitchTailPages(fresh: InfiniteData<unknown, unknown>, tail: SavedTail): InfiniteData<unknown, unknown> {
  if (fresh.pages.length !== 1) return fresh;
  const page0 = fresh.pages[0];
  if (typeof page0 === "object" && page0 !== null && (page0 as { next?: unknown }).next == null) {
    return fresh;
  }
  const field = tail.itemField ?? detectItemField(page0);
  if (!field) {
    return {
      pages: [page0, ...tail.pages],
      pageParams: [fresh.pageParams[0], ...tail.pageParams],
    };
  }
  const seen = new Set<string>();
  const firstItems = (page0 as Record<string, unknown>)[field];
  if (Array.isArray(firstItems)) {
    for (const item of firstItems) {
      if (typeof item === "object" && item !== null && typeof (item as { id?: unknown }).id === "string") {
        seen.add((item as { id: string }).id);
      }
    }
  }
  const nextPages: unknown[] = [page0];
  const nextParams: unknown[] = [fresh.pageParams[0]];
  for (let i = 0; i < tail.pages.length; i++) {
    const p = tail.pages[i];
    if (typeof p !== "object" || p === null) continue;
    const list = (p as Record<string, unknown>)[field];
    if (!Array.isArray(list)) {
      nextPages.push(p);
      nextParams.push(tail.pageParams[i]);
      continue;
    }
    const deduped = list.filter((item) => {
      if (typeof item !== "object" || item === null || typeof (item as { id?: unknown }).id !== "string") return true;
      const id = (item as { id: string }).id;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    if (deduped.length > 0) {
      nextPages.push({ ...(p as Record<string, unknown>), [field]: deduped });
      nextParams.push(tail.pageParams[i]);
    }
  }
  return { pages: nextPages, pageParams: nextParams };
}

/**
 * Invalidates infinite queries by refreshing ONLY page 0 instead of replaying every scrolled page sequentially.
 * Active queries stitch their older pages back (deduplicated) once page 0 settles so scrolled history stays intact;
 * inactive queries collapse to page 0 so reopening fetches 1 page instead of N.
 */
function invalidateInfiniteFirstPage(qc: QueryClient, filters: InvalidateQueryFilters): void {
  const matched = qc.getQueryCache().findAll(filters);
  if (matched.length === 0) {
    void qc.invalidateQueries(filters);
    return;
  }
  let tails = savedTails.get(qc);
  for (const query of matched) {
    const data = query.state.data;
    if (!isMultiPageInfinite(data)) {
      void qc.invalidateQueries({ queryKey: query.queryKey, exact: true });
      continue;
    }
    const active = query.isActive();
    if (active) {
      if (!tails) {
        tails = new Map();
        savedTails.set(qc, tails);
      }
      if (!tails.has(query.queryHash)) {
        tails.set(query.queryHash, {
          pages: data.pages.slice(1),
          pageParams: data.pageParams.slice(1),
          itemField: detectItemField(data.pages[0]),
        });
      }
    }
    qc.setQueryData<InfiniteData<unknown, unknown>>(query.queryKey, {
      pages: [data.pages[0]],
      pageParams: [data.pageParams[0]],
    });
    const pending = qc.invalidateQueries({ queryKey: query.queryKey, exact: true });
    if (active && tails) {
      const hash = query.queryHash;
      const key = query.queryKey;
      const map = tails;
      void pending.then(() => {
        const live = qc.getQueryCache().get(hash) as Query | undefined;
        if (!live || live.state.fetchStatus !== "idle") return;
        const saved = map.get(hash);
        if (!saved) return;
        map.delete(hash);
        qc.setQueryData<InfiniteData<unknown, unknown>>(key, (curr) =>
          curr && Array.isArray(curr.pages) && curr.pages.length === 1 ? stitchTailPages(curr, saved) : curr,
        );
      });
    }
  }
}

/** Patches a WhatsApp receipt or message directly into cached page 0 without issuing an HTTP refetch. */
function patchWhatsAppMessagesPage0(
  qc: QueryClient,
  orgId: string,
  accountId: string,
  chatId: string,
  event: Partial<WhatsAppChangedEvent>,
): boolean {
  const key = keys.whatsappMessages(orgId, accountId, chatId);
  const current = qc.getQueryData<InfiniteData<{ messages: WhatsAppMessage[]; next: string | null }>>(key);
  if (!current || !Array.isArray(current.pages) || current.pages.length === 0) return false;
  const page0 = current.pages[0];
  if (!page0 || !Array.isArray(page0.messages)) return false;

  if (event.receipt && typeof event.receipt.messageId === "string" && typeof event.receipt.status === "string") {
    const { messageId, status } = event.receipt;
    let found = false;
    const pages = current.pages.map((page) => {
      if (!Array.isArray(page.messages)) return page;
      let pageChanged = false;
      const messages = page.messages.map((m) => {
        if (m.id !== messageId) return m;
        found = true;
        if (m.status === status) return m;
        pageChanged = true;
        return { ...m, status };
      });
      return pageChanged ? { ...page, messages } : page;
    });
    if (found) {
      qc.setQueryData(key, { ...current, pages });
      return true;
    }
  }

  if (event.message && typeof event.message.id === "string") {
    const incoming = event.message;
    const exists = page0.messages.some((m) => m.id === incoming.id);
    const messages = exists
      ? page0.messages.map((m) => (m.id === incoming.id ? { ...m, ...incoming } : m))
      : [incoming, ...page0.messages];
    qc.setQueryData(key, {
      ...current,
      pages: [{ ...page0, messages }, ...current.pages.slice(1)],
    });
    return true;
  }

  return false;
}

/**
 * Matches only `keys.whatsappChats(orgId, accountId, ...)` list queries:
 * - `["org", orgId, "whatsapp", accountId, "chats"]` (length 5)
 * - `["org", orgId, "whatsapp", accountId, "chats", { q, filter }]` (length 6 with an object filter)
 * Never matches nested `whatsappMessages`, `whatsappChatDetails`, or `whatsappChatMedia` queries whose index 5 is
 * a string `chatId`.
 */
export function isWhatsAppChatsListKey(queryKey: readonly unknown[], orgId: string, accountId: string): boolean {
  return (
    queryKey[0] === "org" &&
    queryKey[1] === orgId &&
    queryKey[2] === "whatsapp" &&
    queryKey[3] === accountId &&
    queryKey[4] === "chats" &&
    (queryKey.length === 5 || (queryKey.length === 6 && typeof queryKey[5] === "object" && queryKey[5] !== null))
  );
}

/** Invalidates only the React Query caches affected by a change in one WhatsApp conversation. */
export function invalidateWhatsAppChat(
  qc: QueryClient,
  orgId: string,
  accountId: string,
  chatId: string,
  scope: WhatsAppChangedScope = "message",
): void {
  if (scope === "account") {
    void qc.invalidateQueries({ queryKey: keys.whatsapp(orgId) });
    return;
  }
  void qc.invalidateQueries({ queryKey: keys.whatsappFunnel(orgId, accountId) });
  void qc.invalidateQueries({ queryKey: keys.whatsappOverview(orgId), exact: true });
  invalidateInfiniteFirstPage(qc, {
    predicate: (query) => isWhatsAppChatsListKey(query.queryKey, orgId, accountId),
  });
  invalidateInfiniteFirstPage(qc, { queryKey: keys.whatsappMessages(orgId, accountId, chatId), exact: true });
  if (scope === "media") {
    void qc.invalidateQueries({ queryKey: keys.whatsappChatDetails(orgId, accountId, chatId), exact: true });
    void qc.invalidateQueries({ queryKey: ["org", orgId, "whatsapp", accountId, "chats", chatId, "media"] });
    void qc.invalidateQueries({ queryKey: ["org", orgId, "whatsapp", accountId, "files"] });
    void qc.invalidateQueries({ queryKey: keys.whatsappStickers(orgId, accountId), exact: true });
  } else if (scope === "meta") {
    void qc.invalidateQueries({ queryKey: keys.whatsappChatDetails(orgId, accountId, chatId), exact: true });
  } else if (scope === "group") {
    void qc.invalidateQueries({ queryKey: keys.whatsappChatDetails(orgId, accountId, chatId), exact: true });
    void qc.invalidateQueries({ queryKey: keys.whatsappGroupConfig(orgId, chatId), exact: true });
    void qc.invalidateQueries({ queryKey: keys.whatsappGroupInfo(orgId, chatId), exact: true });
  }
}

/**
 * Applies a `whatsapp.changed` realtime user event to React Query.
 * - With `accountId` and `chatId`: patches page 0 in-place when inline `receipt`/`message` data is carried, or
 *   refreshes only page 0 of infinite lists (eliminating multi-page sequential waterfalls).
 * - Without `accountId` or `chatId`, or with `scope: "account"`: invalidates the full `keys.whatsapp(orgId)` prefix.
 */
export function applyWhatsAppEvent(
  qc: QueryClient,
  orgId: string,
  event: { type: string } | WhatsAppChangedEvent,
): boolean {
  if (event.type !== "whatsapp.changed") return false;
  const e = event as Partial<WhatsAppChangedEvent>;
  const accountId = typeof e.accountId === "string" && e.accountId ? e.accountId : null;
  const chatId = typeof e.chatId === "string" && e.chatId ? e.chatId : null;
  const scope: WhatsAppChangedScope =
    e.scope === "message" || e.scope === "media" || e.scope === "meta" || e.scope === "group" || e.scope === "account"
      ? e.scope
      : "message";
  if (!accountId || !chatId || scope === "account") {
    void qc.invalidateQueries({ queryKey: keys.whatsapp(orgId) });
    return true;
  }
  if (scope === "message" && (e.receipt || e.message) && patchWhatsAppMessagesPage0(qc, orgId, accountId, chatId, e)) {
    if (e.message) {
      void qc.invalidateQueries({ queryKey: keys.whatsappOverview(orgId), exact: true });
      invalidateInfiniteFirstPage(qc, {
        predicate: (query) => isWhatsAppChatsListKey(query.queryKey, orgId, accountId),
      });
    }
    return true;
  }
  invalidateWhatsAppChat(qc, orgId, accountId, chatId, scope);
  return true;
}
