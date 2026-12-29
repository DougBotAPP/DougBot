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

const WHATSAPP_BURST_MS = 200;
const NO_CANCEL = { cancelRefetch: false } as const;

const SCOPE_MESSAGE = 1;
const SCOPE_META = 2;
const SCOPE_GROUP = 4;
const SCOPE_MEDIA = 8;
const SCOPE_ACCOUNT = 16;

function scopeMask(scope: WhatsAppChangedScope): number {
  switch (scope) {
    case "account":
      return SCOPE_ACCOUNT;
    case "media":
      return SCOPE_MESSAGE | SCOPE_META | SCOPE_MEDIA;
    case "group":
      return SCOPE_MESSAGE | SCOPE_META | SCOPE_GROUP;
    case "meta":
      return SCOPE_MESSAGE | SCOPE_META;
    default:
      return SCOPE_MESSAGE;
  }
}

interface WhatsAppBurstEntry {
  lastAt: number;
  pendingMask: number;
  timer: ReturnType<typeof setTimeout> | null;
}

const burstsByClient = new WeakMap<QueryClient, Map<string, WhatsAppBurstEntry>>();

function burstsOf(qc: QueryClient): Map<string, WhatsAppBurstEntry> {
  let map = burstsByClient.get(qc);
  if (!map) {
    map = new Map<string, WhatsAppBurstEntry>();
    burstsByClient.set(qc, map);
  }
  return map;
}

function flushWhatsAppAccount(qc: QueryClient, orgId: string): void {
  // Full account invalidation covers every chat in `orgId`; drop any queued per-chat trailing flushes.
  const bursts = burstsOf(qc);
  const chatPrefix = `${orgId}:chat:`;
  for (const [key, entry] of bursts) {
    if (!key.startsWith(chatPrefix)) continue;
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.pendingMask = 0;
  }
  void qc.invalidateQueries({ queryKey: keys.whatsapp(orgId) }, NO_CANCEL);
}

function flushWhatsAppChatMask(qc: QueryClient, orgId: string, accountId: string, chatId: string, mask: number): void {
  if (mask & SCOPE_ACCOUNT) {
    flushWhatsAppAccount(qc, orgId);
    return;
  }
  void qc.invalidateQueries({ queryKey: keys.whatsappFunnel(orgId, accountId) }, NO_CANCEL);
  void qc.invalidateQueries({ queryKey: keys.whatsappOverview(orgId), exact: true }, NO_CANCEL);
  void qc.invalidateQueries(
    {
      predicate: (query) => isWhatsAppChatsListKey(query.queryKey, orgId, accountId),
    },
    NO_CANCEL,
  );
  void qc.invalidateQueries({ queryKey: keys.whatsappMessages(orgId, accountId, chatId), exact: true }, NO_CANCEL);
  if (mask & (SCOPE_META | SCOPE_MEDIA | SCOPE_GROUP)) {
    void qc.invalidateQueries({ queryKey: keys.whatsappChatDetails(orgId, accountId, chatId), exact: true }, NO_CANCEL);
  }
  if (mask & SCOPE_MEDIA) {
    void qc.invalidateQueries({ queryKey: ["org", orgId, "whatsapp", accountId, "chats", chatId, "media"] }, NO_CANCEL);
    void qc.invalidateQueries({ queryKey: ["org", orgId, "whatsapp", accountId, "files"] }, NO_CANCEL);
    void qc.invalidateQueries({ queryKey: keys.whatsappStickers(orgId, accountId), exact: true }, NO_CANCEL);
  }
  if (mask & SCOPE_GROUP) {
    void qc.invalidateQueries({ queryKey: keys.whatsappGroupConfig(orgId, chatId), exact: true }, NO_CANCEL);
    void qc.invalidateQueries({ queryKey: keys.whatsappGroupInfo(orgId, chatId), exact: true }, NO_CANCEL);
  }
}

function paceWhatsApp(qc: QueryClient, key: string, mask: number, flush: (mergedMask: number) => void): void {
  const bursts = burstsOf(qc);
  const now = Date.now();
  let entry = bursts.get(key);
  if (entry && (entry.timer !== null || now - entry.lastAt < WHATSAPP_BURST_MS)) {
    entry.pendingMask |= mask;
    if (entry.timer === null) {
      const wait = Math.max(1, entry.lastAt + WHATSAPP_BURST_MS - now);
      const current = entry;
      current.timer = setTimeout(() => {
        current.timer = null;
        const merged = current.pendingMask;
        current.pendingMask = 0;
        if (merged !== 0) {
          current.lastAt = Date.now();
          flush(merged);
        }
      }, wait);
    }
    return;
  }
  if (!entry) {
    if (bursts.size > 256) {
      for (const [k, v] of bursts) {
        if (v.timer === null && now - v.lastAt >= WHATSAPP_BURST_MS) bursts.delete(k);
      }
    }
    entry = { lastAt: now, pendingMask: 0, timer: null };
    bursts.set(key, entry);
  } else {
    entry.lastAt = now;
  }
  flush(mask);
}

/** Invalidates only the React Query caches affected by a change in one WhatsApp conversation (coalesced per burst). */
export function invalidateWhatsAppChat(
  qc: QueryClient,
  orgId: string,
  accountId: string,
  chatId: string,
  scope: WhatsAppChangedScope = "message",
): void {
  if (scope === "account") {
    paceWhatsApp(qc, `${orgId}:account`, SCOPE_ACCOUNT, () => flushWhatsAppAccount(qc, orgId));
    return;
  }
  const mask = scopeMask(scope);
  paceWhatsApp(qc, `${orgId}:chat:${accountId}:${chatId}`, mask, (merged) =>
    flushWhatsAppChatMask(qc, orgId, accountId, chatId, merged),
  );
}

/**
 * Applies a `whatsapp.changed` realtime user event to React Query.
 * - With `accountId` and `chatId`: scoped invalidation by `scope` (default `"message"`), coalesced per burst.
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
    paceWhatsApp(qc, `${orgId}:account`, SCOPE_ACCOUNT, () => flushWhatsAppAccount(qc, orgId));
    return true;
  }
  invalidateWhatsAppChat(qc, orgId, accountId, chatId, scope);
  return true;
}
