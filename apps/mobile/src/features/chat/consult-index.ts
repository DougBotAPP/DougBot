import type { RunConsultation } from "@dougbot/client";
import { asExchanges, type ConsultPairItem, groupsByRun } from "@dougbot/client/lib/consult-group";

export interface ConsultIndex {
  groups: Map<string, ConsultPairItem[]>;
  ids: Set<string>;
  byConsultedRunId: Map<string, RunConsultation>;
}

const EMPTY_INDEX: ConsultIndex = {
  groups: new Map(),
  ids: new Set(),
  byConsultedRunId: new Map(),
};

const indexCache = new WeakMap<readonly RunConsultation[], ConsultIndex>();

/**
 * Shared per-array consultation index: long conversations mount dozens of agent rows, each previously rebuilding
 * `groupsByRun(asExchanges(list))`, an id `Set`, and linearly scanning for `consultedRunId` on every render.
 */
export function consultIndexOf(list: readonly RunConsultation[] | undefined): ConsultIndex {
  if (!list || list.length === 0) return EMPTY_INDEX;
  const cached = indexCache.get(list);
  if (cached) return cached;
  const groups = groupsByRun(asExchanges([...list]));
  const ids = new Set<string>();
  const byConsultedRunId = new Map<string, RunConsultation>();
  for (const c of list) {
    ids.add(c.id);
    if (c.consultedRunId && !byConsultedRunId.has(c.consultedRunId)) byConsultedRunId.set(c.consultedRunId, c);
  }
  const index: ConsultIndex = { groups, ids, byConsultedRunId };
  indexCache.set(list, index);
  return index;
}

/**
 * Earliest message id of `runId` across optional main and thread message lists without concatenating or copying them.
 * Matches `@dougbot/client`'s `firstOfRun` tie-breaking (`Date.parse(m.createdAt) < Date.parse(first.createdAt)`).
 */
export function firstOfRunAcross(
  main: readonly { id: string; agentRunId?: string | null; createdAt: string }[] | undefined,
  thread: readonly { id: string; agentRunId?: string | null; createdAt: string }[] | undefined,
  runId: string,
): string | null {
  let first: { id: string; at: number } | null = null;
  for (const source of [main, thread]) {
    if (!source) continue;
    for (const m of source) {
      if (m.agentRunId !== runId) continue;
      const at = Date.parse(m.createdAt);
      if (!first || at < first.at) first = { id: m.id, at };
    }
  }
  return first?.id ?? null;
}
