import {
  type InfiniteData,
  mutationOptions,
  notifyManager,
  type QueryClient,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useRef, useSyncExternalStore } from "react";
import { useApiMutation, useApiQuery } from "../api/api-hooks";
import type { ApiClient } from "../api/client";
import { useApi } from "../api/context";
import type { UploadOptions } from "../api/http";
import { keys } from "../api/keys";
import { invalidateWhatsAppChat, isWhatsAppChatsListKey } from "./events";
import {
  applyLocalChatPreviews,
  clearServerWhatsAppEntry,
  dismissLocalWhatsAppSend,
  enqueueWhatsAppChatSend,
  getWhatsAppLaneVersion,
  markWhatsAppFetchStart,
  mergeWhatsAppMessagesData,
  reconcileWhatsAppPage0,
  retryLocalWhatsAppSend,
  subscribeWhatsAppLane,
} from "./send-store";
import type {
  WhatsAppAccountPatch,
  WhatsAppBrainInput,
  WhatsAppChatChecklistItem,
  WhatsAppChatDetails,
  WhatsAppChatDossier,
  WhatsAppChatFilter,
  WhatsAppDealEdit,
  WhatsAppFileInput,
  WhatsAppFunnelQuery,
  WhatsAppFunnelStagesEdit,
  WhatsAppGroupConfigInput,
  WhatsAppMediaTab,
  WhatsAppMessagePage,
  WhatsAppSendResult,
  WhatsAppSendVariables,
} from "./types";

/*
 * WhatsApp numbers in the apps. Everything a number's people see refetches on the user event `whatsapp.changed`
 * (the apps invalidate `keys.whatsapp`), so nothing here polls but the QR code, which WhatsApp renews by itself.
 */

type WhatsAppApi = NonNullable<ApiClient["whatsapp"]>;

/** The client's WhatsApp, or an error on a client without one (an older fake). */
function whatsappOf(api: ApiClient): WhatsAppApi {
  if (!api.whatsapp) throw new Error("This server has no WhatsApp");
  return api.whatsapp;
}

/** One optional method on the client's WhatsApp API, or an error on an older server or fake. */
function whatsappMethod<K extends keyof WhatsAppApi>(api: ApiClient, name: K): NonNullable<WhatsAppApi[K]> {
  const fn = whatsappOf(api)[name];
  if (!fn) throw new Error("Not supported on this server");
  return fn as NonNullable<WhatsAppApi[K]>;
}

/** Full org-wide WhatsApp refresh, reserved for instance-level connect/reconnect/remove lifecycle changes. */
function useWhatsAppRefresh(orgId: string) {
  const qc = useQueryClient();
  return useCallback(() => qc.invalidateQueries({ queryKey: keys.whatsapp(orgId) }), [qc, orgId]);
}

/** Narrow invalidation for account-level settings changes (never touches messages, media, quick replies, or other numbers). */
export function invalidateWhatsAppAccountSettings(
  qc: QueryClient,
  orgId: string,
  accountId: string,
  options: { kanbanBoardChanged?: boolean } = {},
) {
  notifyManager.batch(() => {
    void qc.invalidateQueries({ queryKey: keys.whatsappOverview(orgId), exact: true });
    void qc.invalidateQueries({ queryKey: keys.whatsappBrain(orgId, accountId), exact: true });
    void qc.invalidateQueries({
      predicate: (query) => isWhatsAppChatsListKey(query.queryKey, orgId, accountId),
    });
    if (options.kanbanBoardChanged) {
      void qc.invalidateQueries({
        queryKey: ["org", orgId, "whatsapp", accountId, "chats"],
        predicate: (query) => query.queryKey.length === 7 && query.queryKey[6] === "details",
      });
    }
  });
}

/** Narrow invalidation for quick-reply CRUD (only touches quick-reply caches). */
export function invalidateWhatsAppQuickReplies(qc: QueryClient, orgId: string) {
  void qc.invalidateQueries({ queryKey: ["org", orgId, "whatsapp", "quick-replies"] });
}

/** Narrow invalidation for sharing/unsharing a number across workspaces. */
export function invalidateWhatsAppShares(qc: QueryClient, orgId: string, accountId: string, targetOrgId: string) {
  notifyManager.batch(() => {
    void qc.invalidateQueries({ queryKey: keys.whatsappShares(orgId, accountId), exact: true });
    void qc.invalidateQueries({ queryKey: keys.whatsappOverview(orgId), exact: true });
    void qc.invalidateQueries({ queryKey: keys.whatsappOverview(targetOrgId), exact: true });
  });
}

/** Narrow invalidation for forwarding a message into one or more destination chats. */
export function invalidateWhatsAppForward(
  qc: QueryClient,
  orgId: string,
  accountId: string,
  chatIds: readonly string[],
) {
  notifyManager.batch(() => {
    void qc.invalidateQueries({ queryKey: keys.whatsappFunnel(orgId, accountId) });
    void qc.invalidateQueries({ queryKey: keys.whatsappOverview(orgId), exact: true });
    void qc.invalidateQueries({
      predicate: (query) => isWhatsAppChatsListKey(query.queryKey, orgId, accountId),
    });
    for (const chatId of chatIds) {
      void qc.invalidateQueries({ queryKey: keys.whatsappMessages(orgId, accountId, chatId), exact: true });
    }
  });
}

/** Finds which cached chat holds `messageId` on `accountId`, and whether that message carried media. */
function findWhatsAppMessageChat(
  qc: QueryClient,
  orgId: string,
  accountId: string,
  messageId: string,
): { chatId: string; hasMedia: boolean } | null {
  const entries = qc.getQueriesData<InfiniteData<WhatsAppMessagePage>>({
    queryKey: ["org", orgId, "whatsapp", accountId, "chats"],
    predicate: (query) => query.queryKey.length === 6 && typeof query.queryKey[5] === "string",
  });
  for (const [queryKey, data] of entries) {
    if (!data?.pages) continue;
    for (const page of data.pages) {
      const found = page.messages.find((m) => m.id === messageId);
      if (found) {
        return {
          chatId: found.chatId || (queryKey[5] as string),
          hasMedia: Boolean(found.media || found.file),
        };
      }
    }
  }
  return null;
}

/**
 * Narrow invalidation for message-id-only mutations (react, transcribe, delete): resolves the owning chat from the
 * cache so only that chat's messages (or chat scope for delete) invalidate, falling back to that number's chats only.
 */
export function invalidateWhatsAppMessageAction(
  qc: QueryClient,
  orgId: string,
  accountId: string,
  messageId: string,
  kind: "react" | "transcribe" | "delete",
) {
  const located = findWhatsAppMessageChat(qc, orgId, accountId, messageId);
  if (located) {
    if (kind === "delete") {
      notifyManager.batch(() => {
        invalidateWhatsAppChat(qc, orgId, accountId, located.chatId, located.hasMedia ? "media" : "message");
      });
      return;
    }
    void qc.invalidateQueries({ queryKey: keys.whatsappMessages(orgId, accountId, located.chatId), exact: true });
    return;
  }
  void qc.invalidateQueries({
    queryKey: ["org", orgId, "whatsapp", accountId, "chats"],
    predicate: (query) =>
      query.queryKey.length === 5 ||
      (query.queryKey.length === 6 &&
        (typeof query.queryKey[5] === "string" ||
          (typeof query.queryKey[5] === "object" && query.queryKey[5] !== null))),
  });
}

/** The numbers this person may use (every number for someone who manages connectors), and whether the server has a gateway. */
export function useWhatsApp(orgId: string, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.whatsappOverview(orgId),
    queryFn: () => whatsappOf(api).overview(orgId),
    enabled: enabled && Boolean(orgId) && Boolean(api.whatsapp),
    // A number waiting for its code to be read is asked again while it waits: the code changes about every 20 s.
    refetchInterval: (query) =>
      query.state.data?.accounts.some((a) => a.manage && (a.status === "pending" || a.status === "qr")) ? 5_000 : false,
  });
}

export function useWhatsAppFunnel(orgId: string, accountId: string, options: WhatsAppFunnelQuery) {
  const api = useApi();
  return useQuery({
    queryKey: [...keys.whatsappFunnel(orgId, accountId), options],
    queryFn: () => whatsappMethod(api, "funnel")(orgId, accountId, options),
    // A follow-up becomes due even if this number received no messages.
    refetchInterval: options.chatId ? false : 60000,
  });
}

export function useSaveWhatsAppDeal(orgId: string, accountId: string, chatId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: WhatsAppDealEdit) => whatsappMethod(api, "saveDeal")(orgId, accountId, chatId, input),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.whatsappFunnel(orgId, accountId) }),
  });
}

export function useSaveWhatsAppFunnelStages(orgId: string, accountId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: WhatsAppFunnelStagesEdit) => whatsappMethod(api, "saveFunnelStages")(orgId, accountId, input),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.whatsappFunnel(orgId, accountId) }),
  });
}

/** A number's conversations, the latest first, a page at a time. */
export function useWhatsAppChats(
  orgId: string,
  accountId: string | null | undefined,
  options?: { q?: string; filter?: WhatsAppChatFilter },
) {
  const api = useApi();
  const qc = useQueryClient();
  const acc = accountId ?? "";
  const q = options?.q?.trim() || undefined;
  const filter = options?.filter && options.filter !== "all" ? options.filter : undefined;
  const queryOptions = q || filter ? { ...(q ? { q } : {}), ...(filter ? { filter } : {}) } : undefined;
  return useInfiniteQuery({
    queryKey: keys.whatsappChats(orgId, acc, queryOptions),
    queryFn: async ({ pageParam }) => {
      const page = await whatsappOf(api).chats(orgId, acc, pageParam, queryOptions);
      return applyLocalChatPreviews(qc, orgId, acc, page);
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next ?? undefined,
    enabled: Boolean(orgId) && Boolean(accountId) && Boolean(api.whatsapp),
  });
}

/** A conversation's messages, the latest first, a page at a time. Merges active optimistic/local messages into page 0. */
export function useWhatsAppMessages(
  orgId: string,
  accountId: string | null | undefined,
  chatId: string | null | undefined,
) {
  const api = useApi();
  const qc = useQueryClient();
  const acc = accountId ?? "";
  const chat = chatId ?? "";
  const subscribe = useCallback(
    (listener: () => void) => subscribeWhatsAppLane(qc, orgId, acc, chat, listener),
    [qc, orgId, acc, chat],
  );
  const getSnapshot = useCallback(() => getWhatsAppLaneVersion(qc, orgId, acc, chat), [qc, orgId, acc, chat]);
  const version = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const select = useCallback(
    (data: InfiniteData<WhatsAppMessagePage, string | undefined>) => {
      void version;
      return mergeWhatsAppMessagesData(qc, orgId, acc, chat, data);
    },
    [qc, orgId, acc, chat, version],
  );
  return useInfiniteQuery({
    queryKey: keys.whatsappMessages(orgId, acc, chat),
    queryFn: async ({ pageParam, signal }) => {
      const fetchStart = !pageParam ? markWhatsAppFetchStart(qc, orgId, acc, chat) : 0;
      const page = await whatsappOf(api).messages(orgId, acc, chat, pageParam);
      if (!pageParam) {
        return reconcileWhatsAppPage0(qc, orgId, acc, chat, page, fetchStart, signal?.aborted ?? false);
      }
      return page;
    },
    select,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next ?? undefined,
    enabled: Boolean(orgId) && Boolean(accountId) && Boolean(chatId) && Boolean(api.whatsapp),
  });
}

export function useConnectWhatsApp(orgId: string) {
  const api = useApi();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: (label: string) => whatsappOf(api).connect(orgId, label),
    meta: { silent: true },
    onSuccess: () => void refresh(),
  });
}

export function useReconnectWhatsApp(orgId: string) {
  const api = useApi();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: (accountId: string) => whatsappOf(api).reconnect(orgId, accountId),
    meta: { silent: true },
    onSuccess: () => void refresh(),
  });
}

export function useUpdateWhatsApp(orgId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ accountId, ...patch }: WhatsAppAccountPatch & { accountId: string }) =>
      whatsappOf(api).update(orgId, accountId, patch),
    meta: { silent: true },
    onSuccess: (_account, { accountId, kanbanBoardId }) =>
      invalidateWhatsAppAccountSettings(qc, orgId, accountId, { kanbanBoardChanged: kanbanBoardId !== undefined }),
  });
}

export function useRemoveWhatsApp(orgId: string) {
  const api = useApi();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: (accountId: string) => whatsappOf(api).remove(orgId, accountId),
    meta: { silent: true },
    onSuccess: () => void refresh(),
  });
}

/** Maps each `useSendWhatsApp` mutation execution's context from synchronous `onMutate` to `mutationFn`. */
const pendingWhatsAppSends = new WeakMap<object, Promise<WhatsAppSendResult>>();

/** Options for `useSendWhatsApp` / `sendWhatsAppMutation`. */
export interface SendWhatsAppOptions {
  /** Formats an HTTP/network error into user-facing text for a local-failed bubble. */
  formatError?: (error: unknown) => string;
}

/** `useSendWhatsApp`'s mutation, usable outside React (tests) with `MutationObserver`. */
export function sendWhatsAppMutation(
  api: ApiClient,
  qc: QueryClient,
  orgId: string,
  accountId: string,
  options?: SendWhatsAppOptions,
) {
  return mutationOptions({
    meta: { silent: true },
    networkMode: "always",
    onMutate: (input: WhatsAppSendVariables, ctx) => {
      if (!input.chatId) return undefined;
      const promise = enqueueWhatsAppChatSend(
        qc,
        api,
        orgId,
        accountId,
        input as WhatsAppSendVariables & { chatId: string },
        options,
      );
      // Avoid unhandledRejection before `mutationFn` attaches to `promise`.
      promise.catch(() => {});
      pendingWhatsAppSends.set(ctx, promise);
      return { chatId: input.chatId };
    },
    mutationFn: async (input: WhatsAppSendVariables, ctx): Promise<WhatsAppSendResult> => {
      const queued = pendingWhatsAppSends.get(ctx);
      if (queued) {
        pendingWhatsAppSends.delete(ctx);
        return queued;
      }
      if (input.chatId) {
        return enqueueWhatsAppChatSend(
          qc,
          api,
          orgId,
          accountId,
          input as WhatsAppSendVariables & { chatId: string },
          options,
        );
      }
      // Starting a conversation by phone (`NewChatDialog` / `WhatsAppNewChatScreen`): unchanged non-optimistic path.
      const { quote: _quote, ...wire } = input;
      const res = await whatsappOf(api).send(orgId, accountId, wire);
      notifyManager.batch(() => {
        invalidateWhatsAppChat(qc, orgId, accountId, res.chatId, "message");
      });
      return res;
    },
  });
}

export function useSendWhatsApp(orgId: string, accountId: string, options?: SendWhatsAppOptions) {
  const api = useApi();
  const qc = useQueryClient();
  const formatRef = useRef(options?.formatError);
  formatRef.current = options?.formatError;
  return useMutation(
    sendWhatsAppMutation(api, qc, orgId, accountId, {
      formatError: (error) => formatRef.current?.(error) ?? (error instanceof Error ? error.message : String(error)),
    }),
  );
}

/** Retries a local-failed WhatsApp message (`local: "failed"`, no server DB row) through the per-chat FIFO queue. */
export function useRetryLocalWhatsAppMessage(orgId: string, accountId: string, options?: SendWhatsAppOptions) {
  const api = useApi();
  const qc = useQueryClient();
  const formatRef = useRef(options?.formatError);
  formatRef.current = options?.formatError;
  return useCallback(
    (chatId: string, localId: string) =>
      retryLocalWhatsAppSend(qc, api, orgId, accountId, chatId, localId, {
        formatError: (error) => formatRef.current?.(error) ?? (error instanceof Error ? error.message : String(error)),
      }),
    [api, qc, orgId, accountId],
  );
}

/** Dismisses a local-failed WhatsApp message (`local: "failed"`, no server DB row) from the conversation. */
export function useDismissLocalWhatsAppMessage(orgId: string, accountId: string) {
  const qc = useQueryClient();
  return useCallback(
    (chatId: string, localId: string) => dismissLocalWhatsAppSend(qc, orgId, accountId, chatId, localId),
    [qc, orgId, accountId],
  );
}

/** The person opened the conversation: nothing in it is unread, and the other side sees it read. */
export function useReadWhatsAppChat(orgId: string, accountId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: (chatId: string) => whatsappOf(api).read(orgId, accountId, chatId),
    meta: { silent: true },
    onSuccess: (done, chatId) => {
      if (done.read > 0) invalidateWhatsAppChat(qc, orgId, accountId, chatId, "message");
    },
  }));
}

/** Sends a file or a recording into a conversation. */
export function useSendWhatsAppFile(orgId: string, accountId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: WhatsAppFileInput) => whatsappOf(api).sendFile(orgId, accountId, input),
    meta: { silent: true },
    onSuccess: (sent, input) => {
      notifyManager.batch(() => {
        invalidateWhatsAppChat(qc, orgId, accountId, sent.chatId || input.chatId, "media");
      });
    },
  });
}

/**
 * Sends a file with its progress and its cancel (`upload`): each send is its own call, as several go at once (an
 * album), so this is a function rather than one mutation's state.
 */
export function useWhatsAppUpload(orgId: string, accountId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useCallback(
    async (input: WhatsAppFileInput, upload?: UploadOptions) => {
      const sent = await whatsappOf(api).sendFile(orgId, accountId, input, upload);
      notifyManager.batch(() => {
        invalidateWhatsAppChat(qc, orgId, accountId, sent.chatId || input.chatId, "media");
      });
      return sent;
    },
    [api, qc, orgId, accountId],
  );
}

/** Reacts to a message as the number; an empty emoji takes it back. */
export function useReactWhatsApp(orgId: string, accountId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { messageId: string; emoji: string }) =>
      whatsappOf(api).react(orgId, accountId, input.messageId, input.emoji),
    meta: { silent: true },
    onSuccess: (_res, input) => invalidateWhatsAppMessageAction(qc, orgId, accountId, input.messageId, "react"),
  });
}

/** Deletes one of the number's own messages for everyone. */
export function useDeleteWhatsAppMessage(orgId: string, accountId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (messageId: string) => whatsappOf(api).deleteMessage(orgId, accountId, messageId),
    meta: { silent: true },
    onSuccess: (_res, messageId) => invalidateWhatsAppMessageAction(qc, orgId, accountId, messageId, "delete"),
  });
}

/** Forwards a message to some of the number's conversations. */
export function useForwardWhatsApp(orgId: string, accountId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { messageId: string; chatIds: string[] }) =>
      whatsappOf(api).forward(orgId, accountId, input.messageId, input.chatIds),
    meta: { silent: true },
    onSuccess: (res, input) =>
      invalidateWhatsAppForward(qc, orgId, accountId, res.chatIds.length ? res.chatIds : input.chatIds),
  });
}

/** The number's latest stickers, read when the picker's tab opens (`enabled`). */
export function useWhatsAppStickers(orgId: string, accountId: string, enabled: boolean) {
  return useApiQuery(keys.whatsappStickers(orgId, accountId), (api) => whatsappOf(api).stickers(orgId, accountId), {
    enabled,
  });
}

/** Sends a sticker the number already has. */
export function useSendWhatsAppSticker(orgId: string, accountId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { chatId: string; messageId: string }) => whatsappOf(api).sendSticker(orgId, accountId, input),
    meta: { silent: true },
    onSuccess: (res, input) => {
      notifyManager.batch(() => {
        invalidateWhatsAppChat(qc, orgId, accountId, res.chatId || input.chatId, "message");
        void qc.invalidateQueries({ queryKey: keys.whatsappStickers(orgId, accountId), exact: true });
      });
    },
  });
}

/** Asks the phone for a conversation's older messages; what comes arrives by itself (`whatsapp.changed`). */
export function useWhatsAppOlderHistory(orgId: string, accountId: string) {
  const api = useApi();
  return useMutation({
    mutationFn: (chatId: string) => whatsappOf(api).olderHistory(orgId, accountId, chatId),
    meta: { silent: true },
  });
}

/** The number's agent on or off in one conversation (with an optional timed pause). */
export function useWhatsAppChatAgent(orgId: string, accountId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { chatId: string; on: boolean; pauseMinutes?: number | null }) =>
      whatsappOf(api).chatAgent(orgId, accountId, input.chatId, input.on, input.pauseMinutes),
    meta: { silent: true },
    onSuccess: (_res, input) => {
      notifyManager.batch(() => {
        invalidateWhatsAppChat(qc, orgId, accountId, input.chatId, "meta");
      });
    },
  });
}

/** Who a contact is: a member of the workspace, a portal client, or neither. */
export function useWhatsAppChatContact(orgId: string, accountId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { chatId: string; member: string | null; client: string | null }) =>
      whatsappOf(api).chatContact(orgId, accountId, input.chatId, { member: input.member, client: input.client }),
    onSuccess: (_res, input) => {
      notifyManager.batch(() => {
        invalidateWhatsAppChat(qc, orgId, accountId, input.chatId, "meta");
      });
    },
  });
}

/** A group's subject, description and participants (contact/profile names, numbers, and linked workspace members). */
export function useWhatsAppGroupInfo(orgId: string, chatId: string | null | undefined, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.whatsappGroupInfo(orgId, chatId ?? ""),
    queryFn: () => whatsappMethod(api, "groupInfo")(orgId, chatId as string),
    enabled: enabled && Boolean(orgId) && Boolean(chatId) && Boolean(api.whatsapp?.groupInfo),
    staleTime: 2 * 60_000,
  });
}

/** Recent file attachments across this WhatsApp number's conversations. */
export function useWhatsAppAccountFiles(
  orgId: string,
  accountId: string | null | undefined,
  options?: { q?: string; limit?: number; enabled?: boolean },
) {
  const api = useApi();
  const q = options?.q?.trim() || "";
  return useQuery({
    queryKey: keys.whatsappAccountFiles(orgId, accountId ?? "", q),
    queryFn: () =>
      whatsappMethod(api, "accountFiles")(orgId, accountId ?? "", {
        ...(q ? { q } : {}),
        ...(options?.limit ? { limit: options.limit } : {}),
      }),
    enabled: (options?.enabled ?? true) && Boolean(orgId) && Boolean(accountId) && Boolean(api.whatsapp?.accountFiles),
    staleTime: 30_000,
  });
}

/** A group's autopilot settings (docs/adr/doug-0161-whatsapp-group-autopilot.md); off for a one-to-one chat. */
export function useWhatsAppGroupConfig(orgId: string, chatId: string | null, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.whatsappGroupConfig(orgId, chatId ?? ""),
    queryFn: () => whatsappMethod(api, "groupConfig")(orgId, chatId as string),
    enabled: enabled && !!chatId && !!api.whatsapp?.groupConfig,
  });
}

/** Sets a group's autopilot (who manages connectors). */
export function useSetWhatsAppGroupConfig(orgId: string) {
  return useApiMutation((api: ApiClient, qc: QueryClient) => ({
    mutationFn: (input: { chatId: string } & WhatsAppGroupConfigInput) => {
      const { chatId, ...rest } = input;
      return whatsappMethod(api, "setGroupConfig")(orgId, chatId, rest);
    },
    onSuccess: (config) => {
      qc.setQueryData(keys.whatsappGroupConfig(orgId, config.chatId), config);
      void qc.invalidateQueries({ queryKey: keys.whatsappGroupInfo(orgId, config.chatId) });
    },
  }));
}

/** The approval portal's clients a contact may be. */
export function useWhatsAppVoices(orgId: string, enabled = true) {
  return useApiQuery(keys.whatsappVoices(orgId), (api) => whatsappOf(api).voices(orgId), {
    enabled,
    staleTime: 10 * 60_000,
  });
}

/** The approval portal's clients a contact may be. */
export function useWhatsAppClients(orgId: string, enabled = true) {
  return useApiQuery(keys.whatsappClients(orgId), (api) => whatsappOf(api).clients(orgId), { enabled });
}

/** How often "typing…" is told again while the person keeps writing: WhatsApp drops it after about 10 s. */
const TYPING_EVERY_MS = 5_000;

/**
 * "Typing…" for the other side while the person writes: `typing()` on every keystroke tells it at most every few
 * seconds, `stopped()` ends it (sent, cleared, left). Nothing waits on it and a failure says nothing.
 */
export function useWhatsAppTyping(orgId: string, accountId: string, chatId: string) {
  const api = useApi();
  const last = useRef(0);
  const tell = (on: boolean, recording = false) =>
    void api.whatsapp?.typing(orgId, accountId, chatId, on, recording || undefined).catch(() => {});
  return {
    typing: () => {
      const now = Date.now();
      if (now - last.current < TYPING_EVERY_MS) return;
      last.current = now;
      tell(true);
    },
    /** A voice message is being held: "recording audio…" on the other side, told again like typing. */
    recording: () => {
      const now = Date.now();
      if (now - last.current < TYPING_EVERY_MS) return;
      last.current = now;
      tell(true, true);
    },
    stopped: () => {
      if (last.current === 0) return;
      last.current = 0;
      tell(false);
    },
  };
}

/** What thinks on a number, for its settings (managers who may choose its agent's AI). */
export function useWhatsAppBrain(orgId: string, accountId: string, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.whatsappBrain(orgId, accountId),
    queryFn: () => whatsappOf(api).brain(orgId, accountId),
    enabled: enabled && Boolean(orgId && accountId) && Boolean(api.whatsapp),
    retry: false,
  });
}

/** Gives the number an AI of its own (`input`), or back its agent's (`null`). */
export function useSetWhatsAppBrain(orgId: string, accountId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: WhatsAppBrainInput | null) =>
      input ? whatsappOf(api).setBrain(orgId, accountId, input) : whatsappOf(api).clearBrain(orgId, accountId),
    meta: { silent: true },
    onSuccess: (brain) => {
      notifyManager.batch(() => {
        qc.setQueryData(keys.whatsappBrain(orgId, accountId), brain);
        void qc.invalidateQueries({ queryKey: keys.whatsappOverview(orgId), exact: true });
      });
    },
  });
}

/** Rewrites the number's instructions with a direction typed or recorded; answers the draft, saving nothing. */
export function useDraftWhatsAppInstructions(orgId: string, accountId: string) {
  const api = useApi();
  return useMutation({
    mutationFn: (input: {
      text?: string;
      audio?: { file: Blob; fileName: string; seconds?: number };
      current?: string;
    }) => whatsappOf(api).draftInstructions(orgId, accountId, input),
    meta: { silent: true },
  });
}

/** Connects a number of Meta's WhatsApp Cloud API. */
export function useConnectMetaWhatsApp(orgId: string) {
  const api = useApi();
  const refresh = useWhatsAppRefresh(orgId);
  return useMutation({
    mutationFn: (input: {
      label: string;
      phoneNumberId: string;
      accessToken: string;
      verifyToken?: string;
      appSecret?: string;
    }) => whatsappMethod(api, "connectMeta")(orgId, input),
    meta: { silent: true },
    onSuccess: () => void refresh(),
  });
}

/** A conversation's side panel: internal details, its portal client's work, its Kanban card and media counts. */
export function useWhatsAppChatDetails(
  orgId: string,
  accountId: string | null | undefined,
  chatId: string | null | undefined,
  enabled = true,
) {
  const api = useApi();
  return useQuery({
    queryKey: keys.whatsappChatDetails(orgId, accountId ?? "", chatId ?? ""),
    queryFn: () => whatsappMethod(api, "chatDetails")(orgId, accountId ?? "", chatId ?? ""),
    enabled: enabled && Boolean(orgId) && Boolean(accountId) && Boolean(chatId) && Boolean(api.whatsapp?.chatDetails),
  });
}

/**
 * Updates internal details kept on a conversation (tags, notes, checklist, dossier, Kanban card link). Tags, notes and
 * the checklist show at once: each is sent whole, so a second edit made before the first comes back builds on it.
 */
export function useUpdateWhatsAppChatMeta(orgId: string, accountId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      chatId,
      ...patch
    }: {
      chatId: string;
      ignored?: boolean;
      tags?: string[];
      notes?: string;
      checklist?: WhatsAppChatChecklistItem[];
      dossier?: WhatsAppChatDossier | null;
      kanbanCardId?: string | null;
    }) => whatsappMethod(api, "updateChatMeta")(orgId, accountId, chatId, patch),
    meta: { silent: true },
    onMutate: async ({ chatId, tags, notes, checklist }) => {
      const key = keys.whatsappChatDetails(orgId, accountId, chatId);
      await qc.cancelQueries({ queryKey: key, exact: true });
      const before = qc.getQueryData<WhatsAppChatDetails>(key);
      if (before) {
        const typed = {
          ...(tags ? { tags } : {}),
          ...(notes !== undefined ? { notes } : {}),
          ...(checklist ? { checklist } : {}),
        };
        qc.setQueryData<WhatsAppChatDetails>(key, { ...before, chat: { ...before.chat, ...typed } });
      }
      return { key, before };
    },
    onError: (_error, _input, context) => {
      if (context?.before) qc.setQueryData(context.key, context.before);
    },
    onSettled: (_data, _error, { chatId }) => {
      notifyManager.batch(() => {
        invalidateWhatsAppChat(qc, orgId, accountId, chatId, "meta");
      });
    },
  });
}

/** A conversation's media, documents or links (latest 100, newest first). */
export function useWhatsAppChatMedia(
  orgId: string,
  accountId: string | null | undefined,
  chatId: string | null | undefined,
  tab: WhatsAppMediaTab,
  enabled = true,
) {
  const api = useApi();
  return useQuery({
    queryKey: keys.whatsappChatMedia(orgId, accountId ?? "", chatId ?? "", tab),
    queryFn: () => whatsappMethod(api, "chatMedia")(orgId, accountId ?? "", chatId ?? "", tab),
    enabled: enabled && Boolean(orgId) && Boolean(accountId) && Boolean(chatId) && Boolean(api.whatsapp?.chatMedia),
  });
}

/** Creates a Kanban card linked to a conversation and refreshes both WhatsApp and Kanban caches. */
export function useCreateKanbanCardFromWhatsApp(orgId: string, accountId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      chatId,
      ...input
    }: {
      chatId: string;
      boardId: string;
      listId: string;
      title?: string;
      description?: string;
    }) => whatsappMethod(api, "createKanbanCard")(orgId, accountId, chatId, input),
    meta: { silent: true },
    onSuccess: (_res, { chatId }) => {
      notifyManager.batch(() => {
        invalidateWhatsAppChat(qc, orgId, accountId, chatId, "meta");
        void qc.invalidateQueries({ queryKey: ["org", orgId, "kanban"] });
      });
    },
  });
}

/** Suggests a reply or follow-up message for a person to send (nothing is sent). */
export function useSuggestWhatsAppReply(orgId: string, accountId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      chatId,
      ...input
    }: {
      chatId: string;
      kind: "reply" | "followup";
      direction?: string;
      save?: boolean;
      agentId?: string;
    }) => whatsappMethod(api, "suggestReply")(orgId, accountId, chatId, input),
    meta: { silent: true },
    onSuccess: (res, { chatId }) => {
      if (res.suggestion) {
        notifyManager.batch(() => {
          invalidateWhatsAppChat(qc, orgId, accountId, chatId, "meta");
        });
      }
    },
  });
}

/** Sends the conversation's pending reply suggestion as the logged-in user and clears it. */
export function useSendWhatsAppSuggestion(orgId: string, accountId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      chatId,
      ...input
    }: {
      chatId: string;
      suggestionId?: string;
      messages?: string[];
      asVoice?: boolean;
      voice?: string | null;
      keepFailed?: boolean;
    }) => whatsappMethod(api, "sendSuggestion")(orgId, accountId, chatId, input),
    meta: { silent: true },
    onSuccess: (res, { chatId }) => {
      notifyManager.batch(() => {
        invalidateWhatsAppChat(qc, orgId, accountId, res.chatId || chatId, "meta");
      });
    },
  });
}

/** Discards the conversation's pending reply suggestion without sending anything. */
export function useDismissWhatsAppSuggestion(orgId: string, accountId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (chatId: string) => whatsappMethod(api, "dismissSuggestion")(orgId, accountId, chatId),
    meta: { silent: true },
    onSuccess: (_res, chatId) => {
      notifyManager.batch(() => {
        invalidateWhatsAppChat(qc, orgId, accountId, chatId, "meta");
      });
    },
  });
}

/** Generates and saves a contact's dossier from the conversation. */
export function useGenerateWhatsAppDossier(orgId: string, accountId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (chatId: string) => whatsappMethod(api, "generateDossier")(orgId, accountId, chatId),
    meta: { silent: true },
    onSuccess: (_res, chatId) => {
      notifyManager.batch(() => {
        invalidateWhatsAppChat(qc, orgId, accountId, chatId, "meta");
      });
    },
  });
}

/** Sends a Pix charge ("copia e cola") into a conversation. */
export function useSendWhatsAppPix(orgId: string, accountId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      chatId,
      ...input
    }: {
      chatId: string;
      amount: number;
      description?: string;
      key?: string;
      merchantName?: string;
      city?: string;
    }) => whatsappMethod(api, "sendPix")(orgId, accountId, chatId, input),
    meta: { silent: true },
    onSuccess: (res, { chatId }) => {
      notifyManager.batch(() => {
        invalidateWhatsAppChat(qc, orgId, accountId, res.chatId || chatId, "message");
      });
    },
  });
}

/** Sends an existing Drive file into a conversation. */
export function useSendWhatsAppDriveFile(orgId: string, accountId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      chatId,
      ...input
    }: {
      chatId: string;
      artifactId: string;
      caption?: string;
      replyToId?: string | null;
      mentions?: string[];
    }) => whatsappMethod(api, "sendDriveFile")(orgId, accountId, chatId, input),
    meta: { silent: true },
    onSuccess: (res, { chatId }) => {
      notifyManager.batch(() => {
        invalidateWhatsAppChat(qc, orgId, accountId, res.chatId || chatId, "media");
      });
    },
  });
}

/** Re-sends an attachment from another WhatsApp message on this number into the conversation. */
export function useSendWhatsAppMessageFile(orgId: string, accountId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      chatId,
      ...input
    }: {
      chatId: string;
      sourceMessageId: string;
      caption?: string;
      replyToId?: string | null;
      mentions?: string[];
    }) => whatsappMethod(api, "sendMessageFile")(orgId, accountId, chatId, input),
    meta: { silent: true },
    onSuccess: (res, { chatId }) => {
      notifyManager.batch(() => {
        invalidateWhatsAppChat(qc, orgId, accountId, res.chatId || chatId, "media");
      });
    },
  });
}

/** Hands a WhatsApp conversation to a workspace colleague (sends nothing to WhatsApp). */
export function useHandoffWhatsAppChat(orgId: string, accountId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ chatId, ...input }: { chatId: string; toUserId: string; note?: string }) =>
      whatsappMethod(api, "handoff")(orgId, accountId, chatId, input),
    meta: { silent: true },
    onSuccess: (res, { chatId }) => {
      notifyManager.batch(() => {
        invalidateWhatsAppChat(qc, orgId, accountId, res.chatId || chatId, "meta");
      });
    },
  });
}

/** Synthesizes text as a voice message and sends it into a conversation. */
export function useSendWhatsAppVoiceText(orgId: string, accountId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ chatId, ...input }: { chatId: string; text: string; voice?: string | null }) =>
      whatsappMethod(api, "sendVoiceText")(orgId, accountId, chatId, input),
    meta: { silent: true },
    onSuccess: (res, { chatId }) => {
      notifyManager.batch(() => {
        invalidateWhatsAppChat(qc, orgId, accountId, res.chatId || chatId, "media");
      });
    },
  });
}

/** Retries sending a previously failed text message. */
export function useRetryWhatsAppMessage(orgId: string, accountId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (messageId: string) => whatsappMethod(api, "retryMessage")(orgId, accountId, messageId),
    meta: { silent: true },
    onSuccess: (res) => {
      notifyManager.batch(() => {
        clearServerWhatsAppEntry(qc, orgId, accountId, res.chatId, res.id);
        invalidateWhatsAppChat(qc, orgId, accountId, res.chatId, "message");
      });
    },
  });
}

/** Transcribes a voice message and stores its text on the message. */
export function useTranscribeWhatsAppMessage(orgId: string, accountId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (messageId: string) => whatsappMethod(api, "transcribeMessage")(orgId, accountId, messageId),
    meta: { silent: true },
    onSuccess: (_res, messageId) => invalidateWhatsAppMessageAction(qc, orgId, accountId, messageId, "transcribe"),
  });
}

/** Simulates what the number (rules or agent) would answer to a sample message without sending or saving. */
export function useSimulateWhatsApp(orgId: string, accountId: string) {
  const api = useApi();
  return useMutation({
    mutationFn: (input: {
      text: string;
      contactName?: string;
      isNew?: boolean;
      portalClient?: string | null;
      simulateOutsideHours?: boolean;
    }) => whatsappMethod(api, "simulate")(orgId, accountId, input),
    meta: { silent: true },
  });
}

/** Lists the workspace's quick replies and optionally a specific number's quick replies. */
export function useWhatsAppQuickReplies(orgId: string, accountId?: string | null, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.whatsappQuickReplies(orgId, accountId),
    queryFn: () => whatsappMethod(api, "quickReplies")(orgId, accountId ?? undefined),
    enabled: enabled && Boolean(orgId) && Boolean(api.whatsapp?.quickReplies),
  });
}

/** Creates a quick reply for one number or the whole workspace. */
export function useCreateWhatsAppQuickReply(orgId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { accountId?: string | null; shortcut: string; title?: string; body: string }) =>
      whatsappMethod(api, "createQuickReply")(orgId, input),
    meta: { silent: true },
    onSuccess: () => invalidateWhatsAppQuickReplies(qc, orgId),
  });
}

/** Updates a quick reply. */
export function useUpdateWhatsAppQuickReply(orgId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ replyId, ...patch }: { replyId: string; shortcut?: string; title?: string; body?: string }) =>
      whatsappMethod(api, "updateQuickReply")(orgId, replyId, patch),
    meta: { silent: true },
    onSuccess: () => invalidateWhatsAppQuickReplies(qc, orgId),
  });
}

/** Deletes a quick reply. */
export function useDeleteWhatsAppQuickReply(orgId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (replyId: string) => whatsappMethod(api, "deleteQuickReply")(orgId, replyId),
    meta: { silent: true },
    onSuccess: () => invalidateWhatsAppQuickReplies(qc, orgId),
  });
}

/** Workspaces a WhatsApp number is shared with and other workspaces the caller manages (`doug-0172`). */
export function useWhatsAppShares(orgId: string, accountId: string | null | undefined, enabled = true) {
  const api = useApi();
  return useQuery({
    queryKey: keys.whatsappShares(orgId, accountId ?? ""),
    queryFn: () => whatsappMethod(api, "shares")(orgId, accountId ?? ""),
    enabled: enabled && Boolean(orgId) && Boolean(accountId) && Boolean(api.whatsapp?.shares),
  });
}

/** Shares an owned WhatsApp number with another workspace managed by the caller. */
export function useShareWhatsAppAccount(orgId: string, accountId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (targetOrgId: string) => whatsappMethod(api, "shareAccount")(orgId, accountId, targetOrgId),
    meta: { silent: true },
    onSuccess: (_, targetOrgId) => invalidateWhatsAppShares(qc, orgId, accountId, targetOrgId),
  });
}

/** Removes a workspace from a shared WhatsApp number. */
export function useUnshareWhatsAppAccount(orgId: string, accountId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (targetOrgId: string) => whatsappMethod(api, "unshareAccount")(orgId, accountId, targetOrgId),
    meta: { silent: true },
    onSuccess: (_, targetOrgId) => invalidateWhatsAppShares(qc, orgId, accountId, targetOrgId),
  });
}

/** Binds a WhatsApp group on a shared number to a specific workspace. */
export function useSetWhatsAppGroupWorkspace(orgId: string, accountId: string, chatId: string) {
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (targetOrgId: string) =>
      whatsappMethod(api, "setGroupWorkspace")(orgId, accountId, chatId, targetOrgId),
    meta: { silent: true },
    onSuccess: () => {
      notifyManager.batch(() => {
        invalidateWhatsAppChat(qc, orgId, accountId, chatId, "group");
      });
    },
  });
}

/** Generates a one-use code (`DOUG-XXXXXX`) to link the caller's WhatsApp phone to this workspace. */
export function useWhatsAppLinkCode(orgId: string) {
  const api = useApi();
  return useMutation({
    mutationFn: () => whatsappMethod(api, "linkCode")(orgId),
    meta: { silent: true },
  });
}
