import type { QueryClient } from "@tanstack/react-query";
import { keys } from "../api/keys";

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
  void qc.invalidateQueries({
    predicate: (query) => isWhatsAppChatsListKey(query.queryKey, orgId, accountId),
  });
  void qc.invalidateQueries({ queryKey: keys.whatsappMessages(orgId, accountId, chatId), exact: true });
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
  if (!accountId || !chatId || scope === "account") {
    void qc.invalidateQueries({ queryKey: keys.whatsapp(orgId) });
    return true;
  }
  invalidateWhatsAppChat(qc, orgId, accountId, chatId, scope);
  return true;
}
