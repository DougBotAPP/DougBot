import {
  keys,
  type Message,
  type MessageConsultation,
  type ReactionCount,
  type RunConsultation,
} from "@dougbot/client";
import {
  asExchanges,
  type ConsultPairItem,
  firstOfRun,
  groupsByRun,
  pairItemOf,
} from "@dougbot/client/lib/consult-group";
import type { QueryClient } from "@tanstack/react-query";

const NO_ITEMS: ConsultPairItem[] = [];
const EMPTY_GROUPS = new Map<string, ConsultPairItem[]>();
const EMPTY_IDS = new Set<string>();
const EMPTY_CONSULTED_BY_RUN = new Map<string, RunConsultation>();
export const NOOP_UNSUB = () => undefined;

export interface ConsultationsEnv {
  channelId: string;
  groupsByRunId: ReadonlyMap<string, ConsultPairItem[]>;
  listedIds: ReadonlySet<string>;
  byConsultedRunId: ReadonlyMap<string, RunConsultation>;
}

/**
 * Single QueryCache subscription per mounted conversation that notifies ONLY the rows whose `messageId` reaction
 * query changed — zero per-row `QueryObserver`s and zero ghost reaction `Query` entries in TanStack `QueryCache`.
 */
export interface ReactionSubscriptionStore {
  subscribe: (messageId: string, listener: () => void) => () => void;
  read: (messageId: string) => ReactionCount[] | undefined;
}

export function createReactionStore(qc: QueryClient, orgId: string): ReactionSubscriptionStore {
  const listeners = new Map<string, Set<() => void>>();
  let cacheUnsub: (() => void) | null = null;
  let totalListeners = 0;

  const ensureSubscribed = () => {
    if (cacheUnsub) return;
    cacheUnsub = qc.getQueryCache().subscribe((event) => {
      if (event.type !== "updated" && event.type !== "removed") return;
      const qk = event.query.queryKey;
      // Match `keys.reactions(orgId, messageId)` = ["org", orgId, "reactions", messageId]
      if (qk.length !== 4 || qk[0] !== "org" || qk[1] !== orgId || qk[2] !== "reactions") return;
      const msgId = qk[3];
      if (typeof msgId !== "string") return;
      const set = listeners.get(msgId);
      if (!set) return;
      for (const listener of [...set]) listener();
    });
  };

  const maybeUnsubscribe = () => {
    if (totalListeners === 0 && cacheUnsub) {
      cacheUnsub();
      cacheUnsub = null;
    }
  };

  return {
    subscribe(messageId, listener) {
      if (!messageId) return NOOP_UNSUB;
      let set = listeners.get(messageId);
      if (!set) {
        set = new Set();
        listeners.set(messageId, set);
      }
      set.add(listener);
      totalListeners++;
      ensureSubscribed();
      return () => {
        const cur = listeners.get(messageId);
        if (cur?.delete(listener)) {
          totalListeners--;
          if (cur.size === 0) listeners.delete(messageId);
          maybeUnsubscribe();
        }
      };
    },
    read(messageId) {
      if (!messageId) return undefined;
      return qc.getQueryData<ReactionCount[]>(keys.reactions(orgId, messageId));
    },
  };
}

/** Reads a message's reactions from cache or cached channel lists (mirrors `@dougbot/client`'s `knownReactions`). */
export function knownReactionsFromCache(qc: QueryClient, orgId: string, messageId: string): ReactionCount[] {
  const cached = qc.getQueryData<ReactionCount[]>(keys.reactions(orgId, messageId));
  if (cached) return cached;
  for (const [, data] of qc.getQueriesData({ queryKey: ["org", orgId, "channel"] })) {
    if (!Array.isArray(data)) continue;
    const found = (data as Message[]).find((x) => x && x.id === messageId);
    if (found) return found.reactions ?? [];
  }
  return [];
}

/** Precomputes O(1) lookup tables for a channel's consultations once instead of per mounted `MessageRow`. */
export function buildConsultationsEnv(
  channelId: string,
  list: readonly RunConsultation[] | undefined,
): ConsultationsEnv {
  if (!list || list.length === 0) {
    return {
      channelId,
      groupsByRunId: EMPTY_GROUPS,
      listedIds: EMPTY_IDS,
      byConsultedRunId: EMPTY_CONSULTED_BY_RUN,
    };
  }
  const groupsByRunId = groupsByRun(asExchanges(list));
  const listedIds = new Set<string>();
  const byConsultedRunId = new Map<string, RunConsultation>();
  for (const c of list) {
    listedIds.add(c.id);
    if (c.consultedRunId && !byConsultedRunId.has(c.consultedRunId)) {
      byConsultedRunId.set(c.consultedRunId, c);
    }
  }
  return { channelId, groupsByRunId, listedIds, byConsultedRunId };
}

/** Pure equivalent of `useRunConsults` reading precomputed conversation consultation tables with zero query observers. */
export function resolveRunConsults(params: {
  orgId: string;
  consultations: ConsultationsEnv;
  runId: string | null | undefined;
  where: Pick<Message, "channelId" | "threadId">;
  messageId: string | null;
  consulted: readonly MessageConsultation[];
  reached: ReadonlySet<string>;
  qc: QueryClient;
}): ConsultPairItem[] {
  const { orgId, consultations, runId, where, messageId, consulted, reached, qc } = params;
  const sameChannel = where.channelId === consultations.channelId;
  const group = runId && sameChannel ? consultations.groupsByRunId.get(runId) : undefined;
  const listed = sameChannel ? consultations.listedIds : EMPTY_IDS;
  let draws = false;
  if (group && runId) {
    const loaded = [
      ...(qc.getQueryData<Message[]>(keys.messages(orgId, where.channelId)) ?? []),
      ...((where.threadId && qc.getQueryData<Message[]>(keys.thread(orgId, where.channelId, where.threadId))) || []),
    ];
    const first = firstOfRun(loaded, runId);
    draws = messageId === null ? first === null : !first || first === messageId;
  }
  const run = group ?? NO_ITEMS;
  const extra =
    consulted.length === 0 ? NO_ITEMS : consulted.filter((c) => !listed.has(c.consultationId)).map(pairItemOf);
  const mine = !draws ? NO_ITEMS : reached.size === 0 ? run : run.filter((c) => !reached.has(c.id));
  return extra.length === 0 ? mine : [...mine, ...extra];
}
