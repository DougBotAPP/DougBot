import type { WhatsAppGateway, WhatsAppJid } from "@dougbot/adapters";
import { and, desc, eq, gt, schema, sql } from "@dougbot/db";
import { rightHandId } from "../right-hand";
import { accountToken, gatewayOrNull, teamDougHere, type WhatsAppDeps } from "./accounts";
import { whatsappGroupMetaOf } from "./group-line";
import { groupAgentState, groupAnswerer, groupConfigOf, groupConfigOfChannel } from "./groups";
import { isAccountAvailableToOrg } from "./shared";

/**
 * WhatsApp typing presence (`composing` / `paused`) while an agent is processing a message and preparing a response.
 * WhatsApp clients automatically expire a typing indicator after ~10–25 s, so long agent runs periodically refresh
 * `composing` and always send `paused` when done, silent, failed, parked, or cancelled.
 */

/** Refresh interval for an active WhatsApp typing indicator (ms). */
export const WHATSAPP_TYPING_REFRESH_MS = 10_000;

/** Mirroring window matching `WHATSAPP_MIRROR_MS` in `contacts.ts` (kept here to avoid a module cycle). */
const MIRROR_WINDOW_MS = 2 * 60 * 60_000;

export type WhatsAppTypingDeps = Pick<WhatsAppDeps, "db" | "gateway" | "metaGateway" | "keyWrappers"> & {
  now?: () => Date;
  typingRefreshMs?: number;
};

export interface WhatsAppTypingTarget {
  chat: WhatsAppJid;
  recording?: boolean;
  messageId?: string;
}

export interface WhatsAppTypingHandle {
  /** Whether the typing session is still active. */
  readonly active: boolean;
  /** Re-sends `composing` (optionally toggling `recording` for voice notes) immediately. */
  refresh(options?: { recording?: boolean }): Promise<void>;
  /** Stops the refresh timer and clears typing (`paused`) unless `{ clear: false }`. Idempotent. */
  stop(options?: { clear?: boolean }): Promise<void>;
}

/**
 * Starts a WhatsApp typing indicator (`composing`) and refreshes it on an interval until `stop()` is called or
 * `signal` aborts. Presence calls are serialized so a late `composing` can never land after `paused`, and gateway
 * failures are swallowed so typing issues never interrupt agent processing or message delivery.
 */
export function startWhatsAppTyping(
  gateway: Pick<WhatsAppGateway, "setTyping">,
  token: string,
  target: WhatsAppTypingTarget,
  options: { refreshMs?: number; signal?: AbortSignal } = {},
): WhatsAppTypingHandle {
  const signal = options.signal;
  if (signal?.aborted) {
    return {
      get active() {
        return false;
      },
      async refresh() {},
      async stop() {},
    };
  }

  let active = true;
  let recording = target.recording === true;
  let inFlight = false;
  let stopped: Promise<void> | null = null;

  const invokeComposing = async () => {
    inFlight = true;
    try {
      await gateway.setTyping(token, {
        chat: target.chat,
        typing: true,
        ...(recording ? { recording: true } : {}),
        ...(target.messageId ? { messageId: target.messageId } : {}),
      });
    } catch {
      // Presence is best-effort: never fail the run or message delivery.
    } finally {
      inFlight = false;
    }
  };

  // Emit the initial `composing` immediately and serialize all subsequent calls on `chain`.
  let chain: Promise<void> = invokeComposing();

  const sendComposing = (): Promise<void> => {
    if (!active) return Promise.resolve();
    const call = chain.then(async () => {
      if (!active) return;
      await invokeComposing();
    });
    chain = call;
    return call;
  };

  const refreshMs = options.refreshMs ?? WHATSAPP_TYPING_REFRESH_MS;
  let timer: ReturnType<typeof setInterval> | null = null;
  if (refreshMs > 0) {
    timer = setInterval(() => {
      if (!active || inFlight) return;
      void sendComposing();
    }, refreshMs);
    // Keep a leaked or shutdown-adjacent timer from blocking process exit.
    if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") {
      timer.unref();
    }
  }

  const onAbort = () => {
    void stop({ clear: true });
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  const stop = (stopOptions: { clear?: boolean } = {}): Promise<void> => {
    if (stopped) return stopped;
    active = false;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    signal?.removeEventListener("abort", onAbort);
    const shouldClear = stopOptions.clear !== false;
    stopped = chain.then(async () => {
      if (!shouldClear) return;
      try {
        await gateway.setTyping(token, { chat: target.chat, typing: false });
      } catch {
        // Presence cleanup is best-effort.
      }
    });
    chain = stopped;
    return stopped;
  };

  return {
    get active() {
      return active;
    },
    async refresh(opts) {
      if (!active) return;
      if (opts?.recording !== undefined) recording = opts.recording;
      await sendComposing();
    },
    stop,
  };
}

/**
 * Starts WhatsApp typing for an agent run triggered from WhatsApp (either a member's DM relay or a group autopilot
 * channel) using the same eligibility rules as `mirrorAgentReply` and `mirrorGroupAgentReply`. Returns null (with zero
 * DB queries) for non-WhatsApp runs, background runs, or ineligible chats.
 */
export async function startRunWhatsAppTyping(
  deps: WhatsAppTypingDeps,
  run: { orgId: string; channelId: string; agentId: string; background: boolean },
  channel: { kind: string; visibility: string } | null | undefined,
  trigger: { meta?: Record<string, unknown> | null } | null | undefined,
  signal?: AbortSignal,
): Promise<WhatsAppTypingHandle | null> {
  if (run.background || !channel || !trigger || signal?.aborted) return null;
  const meta = (trigger.meta ?? {}) as Record<string, unknown>;

  try {
    if (channel.kind === "dm") {
      const dmMeta = meta.whatsapp as
        | { accountId?: unknown; chatId?: unknown; relayed?: { ids?: unknown } }
        | undefined;
      if (!dmMeta || typeof dmMeta.accountId !== "string" || typeof dmMeta.chatId !== "string") return null;
      const now = deps.now?.() ?? new Date();
      // Confirm the person's latest top-level message in this DM still came from this WhatsApp chat (if they switched
      // to writing in the app, replies stay in the app and WhatsApp must not show typing), loading the WhatsApp
      // account and chat in parallel with narrow projections.
      const { messages, whatsappAccounts, whatsappChats } = schema;
      const [[asked], [account], [chat]] = await Promise.all([
        deps.db
          .select({ meta: messages.meta, userId: messages.authorUserId })
          .from(messages)
          .where(
            and(
              eq(messages.orgId, run.orgId),
              eq(messages.channelId, run.channelId),
              eq(messages.authorType, "person"),
              sql`${messages.threadId} is null`,
              gt(messages.createdAt, new Date(now.getTime() - MIRROR_WINDOW_MS)),
            ),
          )
          .orderBy(desc(messages.createdAt))
          .limit(1),
        deps.db
          .select({
            id: whatsappAccounts.id,
            orgId: whatsappAccounts.orgId,
            status: whatsappAccounts.status,
            provider: whatsappAccounts.provider,
            teamDoug: whatsappAccounts.teamDoug,
            agentId: whatsappAccounts.agentId,
            tokenCiphertext: whatsappAccounts.tokenCiphertext,
            wrappedDataKey: whatsappAccounts.wrappedDataKey,
            kekId: whatsappAccounts.kekId,
          })
          .from(whatsappAccounts)
          .where(eq(whatsappAccounts.id, dmMeta.accountId)),
        deps.db
          .select({
            id: whatsappChats.id,
            jid: whatsappChats.jid,
            group: whatsappChats.group,
            ignored: whatsappChats.ignored,
            memberUserId: whatsappChats.memberUserId,
          })
          .from(whatsappChats)
          .where(and(eq(whatsappChats.accountId, dmMeta.accountId), eq(whatsappChats.id, dmMeta.chatId))),
      ]);
      const latestFrom = (
        asked?.meta as { whatsapp?: { accountId?: unknown; chatId?: unknown; relayed?: { ids?: unknown } } } | undefined
      )?.whatsapp;
      if (!asked?.userId || latestFrom?.accountId !== dmMeta.accountId || latestFrom?.chatId !== dmMeta.chatId) {
        return null;
      }
      if (account?.status !== "connected") return null;
      if (!chat || chat.ignored || chat.memberUserId !== asked.userId) return null;
      const gateway = gatewayOrNull(deps, account);
      if (!gateway) return null;
      let expectedAgentId: string | null;
      if (run.orgId !== account.orgId) {
        const [available, rhId] = await Promise.all([
          isAccountAvailableToOrg(deps.db, account, run.orgId),
          rightHandId(deps.db, run.orgId),
        ]);
        if (!available) return null;
        expectedAgentId = rhId;
      } else {
        expectedAgentId = teamDougHere(account, chat) ? await rightHandId(deps.db, account.orgId) : account.agentId;
      }
      if (run.agentId !== expectedAgentId) return null;
      if (signal?.aborted) return null;
      const token = await accountToken(deps, account);
      if (signal?.aborted) return null;
      const rawIds = latestFrom.relayed?.ids ?? dmMeta.relayed?.ids;
      const ids = Array.isArray(rawIds) ? rawIds.filter((id): id is string => typeof id === "string" && id !== "") : [];
      const messageId = ids[ids.length - 1];
      return startWhatsAppTyping(
        gateway,
        token,
        { chat: chat.jid, ...(messageId ? { messageId } : {}) },
        { refreshMs: deps.typingRefreshMs, signal },
      );
    }

    if (channel.kind === "channel" && channel.visibility === "private") {
      const turn = whatsappGroupMetaOf(meta);
      if (!turn) return null;
      const config = await groupConfigOfChannel(deps.db, run.orgId, run.channelId);
      if (!config || turn.configId !== config.id || turn.chatId !== config.chatId) return null;
      const { whatsappAccounts, whatsappChats } = schema;
      const [[chat], freshConfig] = await Promise.all([
        deps.db
          .select({
            id: whatsappChats.id,
            accountId: whatsappChats.accountId,
            jid: whatsappChats.jid,
            group: whatsappChats.group,
            ignored: whatsappChats.ignored,
            agentOff: whatsappChats.agentOff,
            needsPerson: whatsappChats.needsPerson,
            personAt: whatsappChats.personAt,
            pausedUntil: whatsappChats.pausedUntil,
          })
          .from(whatsappChats)
          .where(eq(whatsappChats.id, config.chatId)),
        groupConfigOf(deps.db, config.chatId),
      ]);
      if (!chat?.group) return null;
      const [account] = await deps.db
        .select({
          id: whatsappAccounts.id,
          orgId: whatsappAccounts.orgId,
          status: whatsappAccounts.status,
          provider: whatsappAccounts.provider,
          agentId: whatsappAccounts.agentId,
          agentQuietMinutes: whatsappAccounts.agentQuietMinutes,
          tokenCiphertext: whatsappAccounts.tokenCiphertext,
          wrappedDataKey: whatsappAccounts.wrappedDataKey,
          kekId: whatsappAccounts.kekId,
        })
        .from(whatsappAccounts)
        .where(eq(whatsappAccounts.id, chat.accountId));
      if (account?.status !== "connected") return null;
      const gateway = gatewayOrNull(deps, account);
      if (!gateway) return null;
      const latestConfig = freshConfig ?? config;
      const now = deps.now?.() ?? new Date();
      if (
        latestConfig.autopilotMode !== "autopilot" ||
        groupAgentState(account, chat, latestConfig, now) !== "on" ||
        run.agentId !== groupAnswerer(latestConfig, account)
      ) {
        return null;
      }
      if (signal?.aborted) return null;
      const token = await accountToken(deps, account);
      if (signal?.aborted) return null;
      return startWhatsAppTyping(gateway, token, { chat: chat.jid }, { refreshMs: deps.typingRefreshMs, signal });
    }
  } catch {
    // Presence setup is best-effort: never fail the agent run.
  }

  return null;
}
