import type { Agent, AgentAccess } from "@dougbot/client";
import { keys } from "@dougbot/client";
import { type UseQueryResult, useQueries } from "@tanstack/react-query";
import { useCallback, useMemo, useRef } from "react";
import { useApi } from "@/api/context";
import { useOrg } from "@/components/org-context";

/** Keep fetched agent access trees warm across focus/remount; mutations still update/invalidate immediately. */
const ACCESS_STALE_MS = 30_000;

interface AgentsAccessResult {
  byAgent: Map<string, AgentAccess>;
  loading: boolean;
  /** Some tree is being read again (cached ones may be from before a change on the server). */
  fetching: boolean;
  /** The server has no access API (404). */
  unavailable: boolean;
}

/**
 * Every agent's access tree, one query per agent (the same cache as the agent
 * page): the matrix, "Quem pode usar" and the "who uses it" of Conectores.
 */
export function useAgentsAccess(agents: Agent[], enabled = true): AgentsAccessResult {
  const api = useApi();
  const { org } = useOrg();
  const agentKey = agents.map((a) => a.id).join("\0");
  const agentIds = useMemo(() => (agentKey ? agentKey.split("\0") : []), [agentKey]);
  const prevRef = useRef<AgentsAccessResult | null>(null);
  const queries = useMemo(
    () =>
      agentIds.map((agentId) => ({
        queryKey: keys.agentAccess(org.id, agentId),
        queryFn: () => api.access.get(org.id, agentId),
        enabled,
        retry: false,
        staleTime: ACCESS_STALE_MS,
      })),
    [agentIds, org.id, api, enabled],
  );
  const combine = useCallback(
    (results: UseQueryResult<AgentAccess, Error>[]): AgentsAccessResult => {
      let loading = false;
      let fetching = false;
      let unavailable = false;
      let count = 0;
      const prev = prevRef.current;
      let sameMap = prev !== null;
      for (let i = 0; i < results.length; i++) {
        const q = results[i];
        if (!q) continue;
        if (q.isLoading) loading = true;
        if (q.isFetching) fetching = true;
        if ((q.error as { status?: number } | null)?.status === 404) unavailable = true;
        const id = agentIds[i];
        if (id && q.data) {
          count++;
          if (sameMap && prev && prev.byAgent.get(id) !== q.data) sameMap = false;
        }
      }
      if (sameMap && prev && prev.byAgent.size === count) {
        if (prev.loading === loading && prev.fetching === fetching && prev.unavailable === unavailable) {
          return prev;
        }
        const next: AgentsAccessResult = { byAgent: prev.byAgent, loading, fetching, unavailable };
        prevRef.current = next;
        return next;
      }
      const byAgent = new Map<string, AgentAccess>();
      for (let i = 0; i < results.length; i++) {
        const id = agentIds[i];
        const data = results[i]?.data;
        if (id && data) byAgent.set(id, data);
      }
      const next: AgentsAccessResult = { byAgent, loading, fetching, unavailable };
      prevRef.current = next;
      return next;
    },
    [agentIds],
  );
  return useQueries({ queries, combine });
}
