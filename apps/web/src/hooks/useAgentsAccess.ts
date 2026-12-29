import { type Agent, useAgentsAccess as useAccessTrees } from "@dougbot/client";
import { useOrg } from "@/components/org-context";

export function useAgentsAccess(agents: Agent[], enabled = true) {
  return useAccessTrees(useOrg().org.id, agents, enabled);
}
