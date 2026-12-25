import type { Agent, AgentSetupStep } from "@dougbot/client";
import { editsAgent, managesAgent } from "@dougbot/client/lib/audience";
import { setupSteps } from "@dougbot/client/lib/setup-checklist";
import { useOrg } from "@/components/org-context";
import { usePersonalView } from "@/hooks/usePersonalView";

/**
 * The steps this person sees for this agent (none: the checklist isn't theirs, or the agent has none). Alone in a
 * personal workspace there are no group conversations in sight (ADR 0164): "where" waits until someone joins.
 */
export function useSetupSteps(agent: Agent | undefined): AgentSetupStep[] {
  const { me } = useOrg();
  const { solo } = usePersonalView();
  const steps = agent
    ? setupSteps(agent, { meId: me.user.id, admin: managesAgent(agent), edits: editsAgent(agent) })
    : [];
  return solo ? steps.filter((s) => s !== "where") : steps;
}
