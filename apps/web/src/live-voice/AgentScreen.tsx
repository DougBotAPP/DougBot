import { type DesktopViewState, useComputerSetup, useMachines } from "@dougbot/client";
import { computerEdition, computerName } from "@dougbot/client/lib/computer";
import { machineForAgent } from "@dougbot/client/lib/machines";
import { isPersonal } from "@dougbot/client/lib/workspace-mode";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useOpenedComputer } from "@/components/computer/open";
import { DesktopView } from "@/components/desktop/DesktopView";
import { useOrg } from "@/components/org-context";

/**
 * Watch-only live view of an agent's computer screen inside a voice call (lazy-loaded so noVNC stays out of the
 * initial call bundle until an agent actually shares its screen). Yields to `ComputerDialog` whenever the user opens
 * full interactive control for the same agent so one person never opens two streams to one screen.
 */
export function AgentScreen({
  agentId,
  name,
  working = false,
  onView,
}: {
  agentId: string;
  name: string;
  working?: boolean;
  onView?: (state: DesktopViewState) => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const openedComputer = useOpenedComputer();
  const setupQ = useComputerSetup(org.id);
  const machinesQ = useMachines(org.id);
  const edition = computerEdition(setupQ.data) ?? "selfhost";
  const machine = machineForAgent(machinesQ.data, agentId) ?? null;
  const computer = computerName(t, org.name, machine, isPersonal(org));
  const yielded = openedComputer === agentId;

  useEffect(() => {
    if (yielded) onView?.("ended");
  }, [yielded, onView]);

  if (yielded) return null;

  return (
    <div className="lv-screen__inner">
      <DesktopView
        agentId={agentId}
        name={name}
        computer={computer}
        edition={edition}
        machine={machine}
        canTakeOver={false}
        working={working}
        preview
        wake
        onView={onView}
      />
    </div>
  );
}
