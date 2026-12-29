import { keys, type MoveAgentsInput, useApi } from "@dougbot/client";
import { visibleOutages } from "@dougbot/client/lib/machine-outages";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { useOrgId } from "../shared/hooks";
import { OUTAGES_POLL_MS } from "./logic";

export const outagesKey = keys.machineOutages;

/**
 * The computers that went offline with agents waiting for them, and where those agents can go. Asked again
 * every 30 s while one shows and whenever the app comes back to the foreground. A person who can't manage
 * the agents gets an error from the server: nothing shows.
 */
export function useMachineOutages() {
  const orgId = useOrgId();
  const api = useApi();
  const q = useQuery({
    queryKey: outagesKey(orgId),
    queryFn: () => api.machines.outages(orgId),
    staleTime: 15_000,
    retry: false,
    refetchOnWindowFocus: "always",
    refetchInterval: (query) => (query.state.data?.outages.some((o) => o.agents.length > 0) ? OUTAGES_POLL_MS : false),
  });
  const outages = useMemo(() => visibleOutages(q.data?.outages), [q.data]);
  return { ...q, outages, targets: q.data?.targets ?? [] };
}

/** "Trocar computador": moves the chosen agents off the offline computer. */
export function useMoveAgents() {
  const orgId = useOrgId();
  const api = useApi();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ machineId, ...input }: MoveAgentsInput & { machineId: string }) =>
      api.machines.moveAgents(orgId, machineId, input),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: keys.machines(orgId) });
      void qc.invalidateQueries({ queryKey: keys.agents(orgId) });
      void qc.invalidateQueries({ queryKey: keys.working(orgId) });
    },
  });
}
