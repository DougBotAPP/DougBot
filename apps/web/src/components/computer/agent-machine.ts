import { useMachines } from "@dougbot/client";
import { useOrg } from "@/components/org-context";

/** The computer an agent runs on, from the computers list (every member reads it). */
export function useAgentMachineId(agentId: string | null | undefined) {
  const { org } = useOrg();
  const machines = useMachines(org.id, Boolean(agentId));
  return machines.data?.find((m) => m.agents.some((a) => a.id === agentId))?.id ?? null;
}

/** The computer most of these agents share (a channel's agents nearly always share one). */
export function useAgentsMachineId(agentIds: readonly string[]) {
  const { org } = useOrg();
  const machines = useMachines(org.id, agentIds.length > 0);
  // ponytail: one computer per conversation; a channel whose agents split over several shows the busiest share only.
  let best: { id: string; n: number } | null = null;
  for (const m of machines.data ?? []) {
    const n = m.agents.filter((a) => agentIds.includes(a.id)).length;
    if (n > 0 && (!best || n > best.n)) best = { id: m.id, n };
  }
  return best?.id ?? null;
}
