import { compareUtc } from "@dougbot/ui/session-roots";
import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import type { ApiClient } from "../api/client";
import { keys } from "../api/keys";
import { newClientId } from "../api/queries";
import type { Me } from "../api/types";
import { chatLists, refreshChatKey } from "./events";
import type {
  WhatsAppChat,
  WhatsAppChatPage,
  WhatsAppMessage,
  WhatsAppMessagePage,
  WhatsAppQuote,
  WhatsAppSendInput,
  WhatsAppSendResult,
  WhatsAppSendVariables,
} from "./types";

/*
 * Per-chat optimistic send queue and local message store for WhatsApp conversations.
 *
 * Scoped per `QueryClient` via a WeakMap so it survives chat switching and component remounts within a running app
 * while staying automatically isolated between test QueryClients.
 *
 * Design invariants:
 * - Rapid Enter presses in the same chat execute strictly one at a time in FIFO order (never reordering over the wire).
 * - If one send fails (network/429/500), it turns local-failed while subsequent queued items keep draining.
 * - Refetches (`whatsapp.changed`, mobile polling) merge active local entries into page 0 (latest-first) so pending
 *   and local-failed bubbles are never erased mid-flight.
 * - Deduplication uses server `messageId` when returned and never compares message `body` text (sending "ok" twice
 *   renders two bubbles). For older servers/fakes that omit `messageId`, `"sent"` entries clear only once a refetch
 *   that started after the send completed settles.
 * - Local → server handoff keeps a stable React key (`whatsappMessageKey`) via a bounded `serverToClient` map.
 */

type LocalEntryPhase = "pending" | "sent" | "failed";

interface LocalWhatsAppEntry {
  clientId: string;
  localId: string;
  serverId: string | null;
  phase: LocalEntryPhase;
  /** Only needed for an older server that returned no message id. */
  sentAtEpoch: number | null;
  wireInput: WhatsAppSendInput & { chatId: string };
  message: WhatsAppMessage;
}

interface QueuedSendTask {
  entry: LocalWhatsAppEntry;
  api: ApiClient;
  formatError?: (error: unknown) => string;
  resolve: (result: WhatsAppSendResult) => void;
  reject: (error: unknown) => void;
}

interface ChatSendLane {
  key: string;
  orgId: string;
  accountId: string;
  chatId: string;
  /** Active entries in oldest-enqueued → newest-enqueued order. */
  entries: LocalWhatsAppEntry[];
  /** Pending HTTP sends waiting for their FIFO turn in this chat. */
  queue: QueuedSendTask[];
  draining: boolean;
  /** Incremented whenever `entries` changes so subscribed `useWhatsAppMessages` hooks re-select. */
  version: number;
  listeners: Set<() => void>;
}

interface WhatsAppSendStore {
  lanes: Map<string, ChatSendLane>;
  /** Outlives individual lanes. A delayed fetch may arrive after the chat closes and reopens. */
  epoch: number;
  /** Bounded map of recent server message UUID → clientId so React keys stay stable across handoff. */
  serverToClient: Map<string, string>;
}

const MAX_REMEMBERED_KEYS = 500;
const stores = new WeakMap<QueryClient, WhatsAppSendStore>();

const laneKey = (orgId: string, accountId: string, chatId: string) => JSON.stringify([orgId, accountId, chatId]);

function storeFor(qc: QueryClient): WhatsAppSendStore {
  let store = stores.get(qc);
  if (!store) {
    store = { epoch: 0, lanes: new Map(), serverToClient: new Map() };
    stores.set(qc, store);
  }
  return store;
}

function laneFor(store: WhatsAppSendStore, orgId: string, accountId: string, chatId: string): ChatSendLane {
  const key = laneKey(orgId, accountId, chatId);
  let lane = store.lanes.get(key);
  if (!lane) {
    lane = {
      key,
      orgId,
      accountId,
      chatId,
      entries: [],
      queue: [],
      draining: false,
      version: 0,
      listeners: new Set(),
    };
    store.lanes.set(key, lane);
  }
  return lane;
}

function rememberClientKey(store: WhatsAppSendStore, serverId: string, lane: string, clientId: string) {
  store.serverToClient.set(lane + serverId, clientId);
  if (store.serverToClient.size > MAX_REMEMBERED_KEYS) {
    const oldest = store.serverToClient.keys().next().value;
    if (oldest !== undefined) store.serverToClient.delete(oldest);
  }
}

function maybePruneLane(store: WhatsAppSendStore, lane: ChatSendLane) {
  if (lane.entries.length === 0 && lane.queue.length === 0 && !lane.draining && lane.listeners.size === 0) {
    store.lanes.delete(lane.key);
  }
}

function bumpLane(store: WhatsAppSendStore, lane: ChatSendLane) {
  lane.version += 1;
  for (const listener of lane.listeners) listener();
  maybePruneLane(store, lane);
}

/** True for an optimistic/local message that does not yet have a server message UUID. */
export const isLocalWhatsAppMessage = (m: Pick<WhatsAppMessage, "id" | "local">): boolean =>
  Boolean(m.local) || m.id.startsWith("local-");

/** Stable React key across optimistic → server handoff (`c:<clientId>` when sent from this client). */
export const whatsappMessageKey = (m: Pick<WhatsAppMessage, "id" | "clientId">): string =>
  m.clientId ? `c:${m.clientId}` : m.id;

export { isWhatsAppChatsListKey as isWhatsAppChatsListQueryKey } from "./events";

/** Invalidates only this conversation's messages and the number's chat-list queries (never details/media/overview). */
export function invalidateWhatsAppChatSend(qc: QueryClient, orgId: string, accountId: string, chatId: string) {
  refreshChatKey(qc, keys.whatsappMessages(orgId, accountId, chatId));
  void qc.invalidateQueries(chatLists(orgId, accountId));
}

function errorMessageOf(error: unknown, formatError?: (error: unknown) => string): string | null {
  if (formatError) {
    const formatted = formatError(error);
    if (formatted) return formatted;
  }
  if (error instanceof Error) return error.message || null;
  const text = String(error ?? "").trim();
  return text || null;
}

function lookupQuoteFromCache(
  qc: QueryClient,
  orgId: string,
  accountId: string,
  chatId: string,
  replyToId: string | null | undefined,
): WhatsAppQuote | null {
  if (!replyToId) return null;
  const cached = qc.getQueryData<InfiniteData<WhatsAppMessagePage>>(keys.whatsappMessages(orgId, accountId, chatId));
  if (!cached) return null;
  for (const page of cached.pages) {
    const found = page.messages.find((m) => m.id === replyToId);
    if (found) {
      return {
        id: found.id,
        fromMe: found.fromMe,
        senderName: found.senderName,
        senderPhone: found.senderPhone,
        kind: found.kind,
        body: found.body.slice(0, 300),
      };
    }
  }
  return null;
}

function patchChatWithLane(chat: WhatsAppChat, lane: ChatSendLane | undefined): WhatsAppChat {
  const newest = lane?.entries.at(-1);
  if (!newest) return chat;
  // A pending send is always the newest activity; a failed/sent local copy only leads if no newer inbound arrived.
  if (newest.phase !== "pending" && chat.lastAt && !chat.lastFromMe && compareUtc(chat.lastAt, newest.message.at) > 0) {
    return chat;
  }
  const lastText = newest.message.body.slice(0, 200);
  const lastAt = newest.message.at;
  const lastStatus = newest.message.status;
  if (
    chat.lastText === lastText &&
    chat.lastAt === lastAt &&
    chat.lastKind === "text" &&
    chat.lastFromMe === true &&
    chat.lastStatus === lastStatus
  ) {
    return chat;
  }
  return {
    ...chat,
    lastAt,
    lastText,
    lastKind: "text",
    lastFromMe: true,
    lastStatus,
  };
}

function mergePage0(store: WhatsAppSendStore, key: string, page: WhatsAppMessagePage): WhatsAppMessagePage {
  const lane = store.lanes.get(key);
  const entries = lane?.entries ?? [];
  const activeIds = new Set<string>();
  for (const entry of entries) {
    activeIds.add(entry.localId);
    if (entry.serverId) activeIds.add(entry.serverId);
  }
  const base: WhatsAppMessage[] = [];
  for (const m of page.messages) {
    if (isLocalWhatsAppMessage(m) || activeIds.has(m.id)) continue;
    const mapped = !m.clientId && store.serverToClient.get(key + m.id);
    base.push(mapped ? { ...m, clientId: mapped } : m);
  }
  // Prepend active local entries in reverse enqueue order (newest at index 0) so latest-first pages render FIFO.
  const prepended = entries.length > 0 ? [...entries].reverse().map((e) => e.message) : [];
  const nextMessages = prepended.length > 0 ? [...prepended, ...base] : base;
  const nextChat = patchChatWithLane(page.chat, lane);
  if (
    nextChat === page.chat &&
    nextMessages.length === page.messages.length &&
    nextMessages.every((m, i) => m === page.messages[i])
  ) {
    return page;
  }
  return {
    ...page,
    chat: nextChat,
    messages: nextMessages,
  };
}

function hasServerMessageInCache(qc: QueryClient, lane: ChatSendLane, serverId: string) {
  const cached = qc.getQueryData<InfiniteData<WhatsAppMessagePage>>(
    keys.whatsappMessages(lane.orgId, lane.accountId, lane.chatId),
  );
  return cached?.pages.some((page) => page.messages.some((m) => m.id === serverId && !isLocalWhatsAppMessage(m)));
}

function previewFromMessage(
  m: WhatsAppMessage,
): Pick<WhatsAppChat, "lastAt" | "lastText" | "lastKind" | "lastFromMe" | "lastStatus"> {
  return {
    lastAt: m.at,
    lastText: m.body.slice(0, 200),
    lastKind: m.kind,
    lastFromMe: m.fromMe,
    lastStatus: m.status,
  };
}

function syncLaneCaches(qc: QueryClient, store: WhatsAppSendStore, lane: ChatSendLane) {
  const msgKey = keys.whatsappMessages(lane.orgId, lane.accountId, lane.chatId);
  qc.setQueryData<MessageData>(msgKey, (data) => data && mergeMessages(store, lane.key, data));

  // Update sidebar preview across all cached `whatsappChats` queries for this number.
  const latestAfter =
    lane.entries.length === 0
      ? qc.getQueryData<InfiniteData<WhatsAppMessagePage>>(msgKey)?.pages[0]?.messages[0]
      : undefined;
  qc.setQueriesData<InfiniteData<WhatsAppChatPage, string | undefined>>(
    chatLists(lane.orgId, lane.accountId),
    (data) => {
      if (!data) return data;
      let changed = false;
      const pages = data.pages.map((page) => {
        const idx = page.chats.findIndex((c) => c.id === lane.chatId);
        if (idx === -1) return page;
        const current = page.chats[idx] as WhatsAppChat;
        const next =
          lane.entries.length > 0
            ? patchChatWithLane(current, lane)
            : latestAfter
              ? { ...current, ...previewFromMessage(latestAfter) }
              : current;
        if (next === current) return page;
        changed = true;
        const nextChats = page.chats.slice();
        nextChats[idx] = next;
        return { ...page, chats: nextChats };
      });
      return changed ? { ...data, pages } : data;
    },
  );

  bumpLane(store, lane);
}

async function drainLane(qc: QueryClient, store: WhatsAppSendStore, lane: ChatSendLane) {
  if (lane.draining) return;
  lane.draining = true;
  try {
    while (lane.queue.length > 0) {
      const task = lane.queue.shift() as QueuedSendTask;
      const { entry, api, formatError } = task;
      try {
        if (!api.whatsapp) throw new Error("This server has no WhatsApp");
        const res = await api.whatsapp.send(lane.orgId, lane.accountId, entry.wireInput);
        const { messageId, failed } = res;
        if (messageId) rememberClientKey(store, messageId, lane.key, entry.clientId);
        if (messageId && hasServerMessageInCache(qc, lane, messageId)) {
          // A webhook refetch beat the send response. Keep only the real row.
          lane.entries = lane.entries.filter((e) => e !== entry);
        } else {
          entry.phase = failed ? "failed" : "sent";
          entry.serverId = messageId ?? null;
          if (!failed && !messageId) entry.sentAtEpoch = ++store.epoch;
          entry.message = {
            ...entry.message,
            id: messageId ?? entry.localId,
            local: failed && !messageId ? "failed" : undefined,
            status: entry.phase,
            errorText: failed ? (res.error ?? null) : null,
          };
        }
        syncLaneCaches(qc, store, lane);
        invalidateWhatsAppChatSend(qc, lane.orgId, lane.accountId, lane.chatId);
        task.resolve(res);
      } catch (error) {
        entry.phase = "failed";
        entry.message = {
          ...entry.message,
          local: "failed",
          status: "failed",
          errorText: errorMessageOf(error, formatError),
        };
        syncLaneCaches(qc, store, lane);
        task.reject(error);
      }
    }
  } finally {
    lane.draining = false;
    maybePruneLane(store, lane);
  }
}

function enqueue(
  qc: QueryClient,
  store: WhatsAppSendStore,
  lane: ChatSendLane,
  task: Omit<QueuedSendTask, "resolve" | "reject">,
) {
  return new Promise<WhatsAppSendResult>((resolve, reject) => {
    // A listener can send again synchronously when the optimistic preview changes.
    lane.queue.push({ ...task, resolve, reject });
    lane.entries.push(task.entry);
    syncLaneCaches(qc, store, lane);
    void drainLane(qc, store, lane);
  });
}

function takeFailed(lane: ChatSendLane, id: string) {
  const index = lane.entries.findIndex(
    (e) => (e.localId === id || e.clientId === id) && e.phase === "failed" && !e.serverId,
  );
  return index < 0 ? undefined : lane.entries.splice(index, 1)[0];
}

/**
 * Synchronously inserts an optimistic WhatsApp message into the chat's cache & sidebar preview and enqueues its
 * HTTP send in the per-chat FIFO lane.
 */
export function enqueueWhatsAppChatSend(
  qc: QueryClient,
  api: ApiClient,
  orgId: string,
  accountId: string,
  input: WhatsAppSendVariables & { chatId: string },
  options?: { formatError?: (error: unknown) => string },
): Promise<WhatsAppSendResult> {
  const { quote: givenQuote, ...wireInput } = input;
  const chatId = wireInput.chatId;
  const store = storeFor(qc);
  const lane = laneFor(store, orgId, accountId, chatId);
  const clientId = newClientId();
  const localId = `local-${clientId}`;
  const currentUserId = qc.getQueryData<Me | null>(keys.me)?.user.id ?? null;
  const quote = givenQuote ?? lookupQuoteFromCache(qc, orgId, accountId, chatId, wireInput.replyToId);
  const body = wireInput.text.trim();
  const message: WhatsAppMessage = {
    id: localId,
    clientId,
    local: "pending",
    chatId,
    fromMe: true,
    senderName: "",
    senderPhone: null,
    kind: "text",
    body,
    replyToId: wireInput.replyToId ?? null,
    media: null,
    file: false,
    status: "sending",
    errorText: null,
    sentByUserId: currentUserId,
    sentByAgentId: null,
    at: new Date().toISOString(),
    ...(quote ? { quote } : {}),
  };
  const entry: LocalWhatsAppEntry = {
    clientId,
    localId,
    serverId: null,
    phase: "pending",
    sentAtEpoch: null,
    wireInput,
    message,
  };
  return enqueue(qc, store, lane, { entry, api, formatError: options?.formatError });
}

/** Re-enqueues a local-failed message (`local: "failed"`, no server row) with its saved `WhatsAppSendInput`. */
export function retryLocalWhatsAppSend(
  qc: QueryClient,
  api: ApiClient,
  orgId: string,
  accountId: string,
  chatId: string,
  localId: string,
  options?: { formatError?: (error: unknown) => string },
): Promise<WhatsAppSendResult | undefined> {
  const store = stores.get(qc);
  const lane = store?.lanes.get(laneKey(orgId, accountId, chatId));
  if (!store || !lane) return Promise.resolve(undefined);
  const entry = takeFailed(lane, localId);
  if (!entry) return Promise.resolve(undefined);
  entry.phase = "pending";
  entry.sentAtEpoch = null;
  entry.message = {
    ...entry.message,
    local: "pending",
    status: "sending",
    errorText: null,
    at: new Date().toISOString(),
  };
  return enqueue(qc, store, lane, { entry, api, formatError: options?.formatError });
}

/** Removes a local-failed message (`local: "failed"`, no server row) from the conversation. */
export function dismissLocalWhatsAppSend(
  qc: QueryClient,
  orgId: string,
  accountId: string,
  chatId: string,
  localId: string,
): boolean {
  const store = stores.get(qc);
  const lane = store?.lanes.get(laneKey(orgId, accountId, chatId));
  if (!store || !lane || !takeFailed(lane, localId)) return false;
  syncLaneCaches(qc, store, lane);
  if (!lane.entries.length) void qc.invalidateQueries(chatLists(orgId, accountId));
  return true;
}

/** Clears a failed server entry once the server retry succeeds (avoids a stale frame before refetch). */
export function clearServerWhatsAppEntry(
  qc: QueryClient,
  orgId: string,
  accountId: string,
  chatId: string,
  serverId: string,
) {
  const store = stores.get(qc);
  const lane = store?.lanes.get(laneKey(orgId, accountId, chatId));
  if (!store || !lane) return;
  const before = lane.entries.length;
  lane.entries = lane.entries.filter((e) => e.serverId !== serverId);
  if (lane.entries.length !== before) syncLaneCaches(qc, store, lane);
}

/** Marks the start of a page-0 server fetch for this chat so stale refetches never drop newly sent local entries. */
export function markWhatsAppFetchStart(qc: QueryClient, orgId: string, accountId: string, chatId: string): number {
  const store = stores.get(qc);
  const lane = store?.lanes.get(laneKey(orgId, accountId, chatId));
  return store && lane ? ++store.epoch : 0;
}

/**
 * Reconciles a freshly fetched server page 0 against active local entries, pruning confirmed server rows (and
 * post-send entries without `messageId` on older servers) while keeping every still-pending or local-failed bubble.
 */
export function reconcileWhatsAppPage0(
  qc: QueryClient,
  orgId: string,
  accountId: string,
  chatId: string,
  serverPage: WhatsAppMessagePage,
  fetchStart: number,
  aborted: boolean,
): WhatsAppMessagePage {
  const store = stores.get(qc);
  if (!store) return serverPage;
  const key = laneKey(orgId, accountId, chatId);
  const lane = store.lanes.get(key);
  if (lane && lane.entries.length > 0 && !aborted) {
    const serverIds = new Set(serverPage.messages.map((m) => m.id));
    const before = lane.entries.length;
    lane.entries = lane.entries.filter((entry) => {
      if (entry.serverId !== null && serverIds.has(entry.serverId)) return false;
      if (
        entry.phase === "sent" &&
        entry.serverId === null &&
        entry.sentAtEpoch !== null &&
        fetchStart > entry.sentAtEpoch
      ) {
        return false;
      }
      return true;
    });
    if (lane.entries.length !== before) maybePruneLane(store, lane);
  }
  return mergePage0(store, key, serverPage);
}

/**
 * Idempotently merges active local entries into `InfiniteData<WhatsAppMessagePage>` (protects against multi-page
 * `useInfiniteQuery` refetches where a send arrives while page 1+ is fetching).
 */
export function mergeWhatsAppMessagesData(
  qc: QueryClient,
  orgId: string,
  accountId: string,
  chatId: string,
  data: MessageData,
): MessageData {
  const store = stores.get(qc);
  if (!store) return data;
  const key = laneKey(orgId, accountId, chatId);
  const lane = store.lanes.get(key);
  if ((!lane || lane.entries.length === 0) && store.serverToClient.size === 0) return data;
  return mergeMessages(store, key, data);
}

type MessageData = InfiniteData<WhatsAppMessagePage, string | undefined>;

function mergeMessages(store: WhatsAppSendStore, key: string, data: MessageData) {
  const first = data.pages[0];
  if (!first) return data;
  const nextFirst = mergePage0(store, key, first);
  if (nextFirst === first) return data;
  return { ...data, pages: [nextFirst, ...data.pages.slice(1)] };
}

/** Applies active optimistic chat previews onto a freshly fetched `whatsappChats` page. */
export function applyLocalChatPreviews(
  qc: QueryClient,
  orgId: string,
  accountId: string,
  page: WhatsAppChatPage,
): WhatsAppChatPage {
  const store = stores.get(qc);
  if (!store || store.lanes.size === 0) return page;
  let changed = false;
  const nextChats = page.chats.map((chat) => {
    const lane = store.lanes.get(laneKey(orgId, accountId, chat.id));
    if (!lane || lane.entries.length === 0) return chat;
    const next = patchChatWithLane(chat, lane);
    if (next !== chat) changed = true;
    return next;
  });
  return changed ? { ...page, chats: nextChats } : page;
}

/** Subscribes to a chat lane's version counter (used by `useWhatsAppMessages` via `useSyncExternalStore`). */
export function subscribeWhatsAppLane(
  qc: QueryClient,
  orgId: string,
  accountId: string,
  chatId: string,
  listener: () => void,
): () => void {
  if (!orgId || !accountId || !chatId) return () => {};
  const store = storeFor(qc);
  const lane = laneFor(store, orgId, accountId, chatId);
  lane.listeners.add(listener);
  return () => {
    lane.listeners.delete(listener);
    maybePruneLane(store, lane);
  };
}

export function getWhatsAppLaneVersion(qc: QueryClient, orgId: string, accountId: string, chatId: string): number {
  if (!orgId || !accountId || !chatId) return 0;
  return stores.get(qc)?.lanes.get(laneKey(orgId, accountId, chatId))?.version ?? 0;
}
