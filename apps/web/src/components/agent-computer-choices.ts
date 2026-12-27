import type { Agent } from "@dougbot/client";
import { useAuthConfig, useComputerSetup, useMachines } from "@dougbot/client";
import { agentComputerPick, canChooseAgentComputer, computerEdition, setupView } from "@dougbot/client/lib/computer";
import { can } from "@dougbot/client/lib/permissions";
import { isRightHand } from "@dougbot/client/lib/right-hand";
import { useOrg } from "@/components/org-context";

export function useAgentComputerChoices(agent: Agent, currentId?: string) {
  const { org, me } = useOrg();
  const setupQ = useComputerSetup(org.id);
  const edition = computerEdition(setupQ.data, useAuthConfig().data?.workspaceComputer);
  const machines = useMachines(org.id, canChooseAgentComputer(agent, me.user.id));
  const setup = setupView(setupQ.data, setupQ.dataUpdatedAt);
  const pick = agentComputerPick({
    agent,
    meId: me.user.id,
    administrator: can(org, "administrator"),
    edition,
    machines: machines.data ?? [],
    setup,
    currentId,
  });
  const show =
    !isRightHand(agent) &&
    (edition === "selfhost" ||
      (edition === "cloud" && pick.canPick && pick.choices.some((machine) => machine.kind !== "managed")));
  return { ...pick, show };
}
