import type { Message, RunConsultation } from "@dougbot/client";
import { asExchanges, groupsByRun } from "@dougbot/client/lib/consult-group";

export interface ConsultIndex {
  byRun: Map<string, RunConsultation[]>;
  idSet: Set<string>;
  byId: Map<string, RunConsultation>;
}

const consultIndexCache = new WeakMap<readonly RunConsultation[], ConsultIndex>();
const EMPTY_CONSULT_INDEX: ConsultIndex = { byRun: new Map(), idSet: new Set(), byId: new Map() };

/**
 * Shared per-snapshot index over a conversation's consultations: computed once per query array identity so every
 * message row's `useRunConsults` / `useConsultById` does O(1) Map/Set lookups instead of re-sorting the list.
 */
export function consultIndexOf(list: readonly RunConsultation[] | undefined): ConsultIndex {
  if (!list || list.length === 0) return EMPTY_CONSULT_INDEX;
  let index = consultIndexCache.get(list);
  if (!index) {
    const idSet = new Set<string>();
    const byId = new Map<string, RunConsultation>();
    for (const c of list) {
      idSet.add(c.id);
      if (!byId.has(c.id)) byId.set(c.id, c);
    }
    index = { byRun: groupsByRun(asExchanges(list)), idSet, byId };
    consultIndexCache.set(list, index);
  }
  return index;
}

export type FirstMessageEntry = { id: string; at: number };
export type RunMessageLike = Pick<Message, "id" | "agentRunId" | "createdAt">;

const firstByRunCache = new WeakMap<readonly RunMessageLike[], Map<string, FirstMessageEntry>>();
const EMPTY_FIRST_BY_RUN = new Map<string, FirstMessageEntry>();

/**
 * Earliest message id per `agentRunId` for a message array snapshot, cached by array identity.
 */
export function firstMessageIdByRunOf(messages: readonly RunMessageLike[] | undefined): Map<string, FirstMessageEntry> {
  if (!messages || messages.length === 0) return EMPTY_FIRST_BY_RUN;
  let map = firstByRunCache.get(messages);
  if (!map) {
    map = new Map<string, FirstMessageEntry>();
    for (const m of messages) {
      if (!m.agentRunId) continue;
      const at = Date.parse(m.createdAt);
      const prev = map.get(m.agentRunId);
      if (!prev || at < prev.at) map.set(m.agentRunId, { id: m.id, at });
    }
    firstByRunCache.set(messages, map);
  }
  return map;
}

/** O(1) amortized equivalent of `firstOfRun([...(messages ?? []), ...(thread ?? [])], runId)` with zero array copies. */
export function firstMessageIdForRun(
  messages: readonly RunMessageLike[] | undefined,
  thread: readonly RunMessageLike[] | undefined,
  runId: string,
): string | null {
  const a = firstMessageIdByRunOf(messages).get(runId);
  const b = firstMessageIdByRunOf(thread).get(runId);
  if (!a) return b?.id ?? null;
  if (!b) return a.id;
  return b.at < a.at ? b.id : a.id;
}
