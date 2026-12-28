import type { AccountMachine } from "@dougbot/client";
import { agentComputer, type ChannelComputer, spansComputers } from "@dougbot/client/lib/channel-machines";
import { lazy, Suspense } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useChannelMachineMembers, useChannelMachines } from "./agent-machine";
import "./cross-machine.css";

const LazyAccountComputersCard = lazy(() =>
  import("./AccountComputersCard").then((m) => ({ default: m.AccountComputersCardBody })),
);

/**
 * Agents on several computers of one account (docs/adr/doug-0160-cross-machine-agent-channels.md §3): the
 * conversation's computers in its header, the computer beside each agent in its members, and a person's own computers
 * from their other workspaces brought in from Settings › Devices.
 */

/** "PC · online": one quiet label per computer, shown only when the conversation's agents span two or more. */
export function ChannelComputers({ channelId }: { channelId: string }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const computers = useChannelMachines(org.id, channelId);
  if (!spansComputers(computers)) return null;
  return (
    <ul className="channel-computers" aria-label={t("crossMachine.channelLabel")}>
      {computers.map((c) => (
        <ComputerChip key={c.id} computer={c} />
      ))}
    </ul>
  );
}

function ComputerChip({ computer: c }: { computer: ChannelComputer }) {
  const { t } = useTranslation();
  const state = t(c.online ? "crossMachine.online" : "crossMachine.offline");
  return (
    <li className="ac-tag channel-computers__chip" data-online={c.online || undefined}>
      <span className="channel-computers__dot" aria-hidden="true" />
      <span className="channel-computers__name">{c.name}</span>
      <span className="channel-computers__state">· {state}</span>
    </li>
  );
}

/** The computer beside an agent of the conversation, when its agents span several. */
export function AgentComputerBadge({ channelId, agentId }: { channelId: string; agentId: string }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const members = useChannelMachineMembers(org.id, channelId);
  const computer = agentComputer(members, agentId);
  if (!computer) return null;
  return (
    <span
      className="agent-computer-badge"
      data-online={computer.online || undefined}
      title={t("crossMachine.worksOn", { name: computer.name })}
    >
      {computer.name}
    </span>
  );
}

/** Settings › Devices: lazy-loaded so conversation headers never pull Settings-only device code. */
export function AccountComputersCard({ onUse }: { onUse: (machine: AccountMachine) => void }) {
  return (
    <Suspense fallback={null}>
      <LazyAccountComputersCard onUse={onUse} />
    </Suspense>
  );
}
