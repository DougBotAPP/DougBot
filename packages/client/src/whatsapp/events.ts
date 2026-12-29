import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { invalidate, keys } from "../api/keys";
import { chatList, overview } from "./cache";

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
}

export function isWhatsAppChatsListKey(queryKey: QueryKey, orgId: string, accountId: string): boolean {
  return chatList({ queryKey }) && keys.whatsappChats(orgId, accountId).every((part, i) => part === queryKey[i]);
}

export const chatLists = (orgId: string, accountId: string) => ({
  queryKey: keys.whatsappChats(orgId, accountId),
  predicate: chatList,
});

// Match the logical key, even for custom hashes. Do not refresh nested details or media on a text receipt.
export function refreshChatKey(qc: QueryClient, queryKey: QueryKey) {
  void qc.invalidateQueries({ queryKey, predicate: (q) => q.queryKey.length === queryKey.length });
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
  invalidate(qc, keys.whatsappFunnel(orgId, accountId));
  void qc.invalidateQueries({ queryKey: keys.whatsappOverview(orgId), predicate: overview });
  void qc.invalidateQueries(chatLists(orgId, accountId));
  refreshChatKey(qc, keys.whatsappMessages(orgId, accountId, chatId));
  if (scope === "message") return;
  refreshChatKey(qc, keys.whatsappChatDetails(orgId, accountId, chatId));
  if (scope === "media") {
    invalidate(
      qc,
      [...keys.whatsappMessages(orgId, accountId, chatId), "media"],
      keys.whatsappAccountFiles(orgId, accountId),
    );
    refreshChatKey(qc, keys.whatsappStickers(orgId, accountId));
  } else if (scope === "group") {
    refreshChatKey(qc, keys.whatsappGroupConfig(orgId, chatId));
    refreshChatKey(qc, keys.whatsappGroupInfo(orgId, chatId));
  }
}

/**
 * Applies a `whatsapp.changed` realtime user event to React Query.
 * - With `accountId` and `chatId`: scoped invalidation by `scope` (default `"message"`).
 * - Without `accountId` or `chatId`, or with `scope: "account"`: invalidates the full `keys.whatsapp(orgId)` prefix.
 */
export function applyWhatsAppEvent(qc: QueryClient, orgId: string, event: { type: string }): boolean {
  if (event.type !== "whatsapp.changed") return false;
  const e = event as Partial<WhatsAppChangedEvent>;
  const accountId = typeof e.accountId === "string" && e.accountId ? e.accountId : null;
  const chatId = typeof e.chatId === "string" && e.chatId ? e.chatId : null;
  const scope: WhatsAppChangedScope =
    e.scope === "message" || e.scope === "media" || e.scope === "meta" || e.scope === "group" || e.scope === "account"
      ? e.scope
      : "message";
  if (accountId && chatId) invalidateWhatsAppChat(qc, orgId, accountId, chatId, scope);
  else invalidate(qc, keys.whatsapp(orgId));
  return true;
}
