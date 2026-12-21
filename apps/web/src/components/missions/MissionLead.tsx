import type { CommandApproval, MissionExecutor } from "@dougbot/client";
import { useAgentChannels, useChannels, useEligibleAgents } from "@dougbot/client";
import { canTalk } from "@dougbot/client/lib/audience";
import { computerNameOf } from "@dougbot/client/lib/computer";
import { agentGrammar } from "@dougbot/client/lib/grammar";
import { can } from "@dougbot/client/lib/permissions";
import { shownName } from "@dougbot/client/lib/shown-name";
import { isPersonal, modeKey } from "@dougbot/client/lib/workspace-mode";
import { Icon, InfoHint, Segmented, Select, type SelectOption } from "@dougbot/ui";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useOrg } from "@/components/org-context";
import { ThisMacButton } from "@/components/ThisMac";
import { useComputerEdition, useNamesComputers } from "@/components/WorkspaceComputer";
import { useDirectory } from "@/hooks/useDirectory";
import "./missions.css";

/**
 * Who a new mission can start with and where it lives, the same in "Nova missão" and on DEV's first screen
 * (docs/adr/doug-0217-dev-area.md): every agent I can talk to, the ones that can't run one saying why (the server
 * checks audience and runner), who programs, the autonomy, and the conversation it starts in.
 */
export function useMissionLead({
  open,
  agentId,
  initialChannelId,
}: {
  /** Whether it is on screen: nothing is read before. */
  open: boolean;
  /** The one asked for; the first that can run a mission stands in for one that can't. */
  agentId: string;
  initialChannelId?: string;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const dir = useDirectory(org.id);
  const channels = useChannels(org.id);
  const eligible = useEligibleAgents(org.id, open);
  // On the Cloud every agent works on the workspace's own computer: missions wait for it, nobody connects one.
  const cloud = useComputerEdition(org.id) === "cloud";
  // Its computer by name only where there are two to tell apart; else only one that is offline says so.
  const names = useNamesComputers(org.id);
  const choices = (eligible.data ?? []).flatMap((e) => {
    const a = dir.agentById.get(e.agentId);
    if (!a || e.reason === "not_in_audience") return [];
    return [
      {
        ...a,
        eligible: e.eligible !== false && Boolean(e.machine),
        reason: e.reason ?? null,
        canManage: e.canManage === true,
        machine: e.machine,
        executors: e.executors ?? [],
        defaultExecutor: e.defaultExecutor,
        commandApproval: e.commandApproval,
      },
    ];
  });
  const agents = choices.filter((a) => a.eligible);
  const blocked = choices.filter((a) => !a.eligible);
  const agent = agents.find((a) => a.id === agentId) ?? agents[0];
  const [pickedHome, setHome] = useState<"channel" | "dm">("channel");
  const [pickedChannel, setChannelId] = useState(initialChannelId);
  // It lives only where the agent already is: in a group without it the server refuses the request.
  const works = useAgentChannels(org.id, agent?.id ?? "", open && Boolean(agent));
  const memberChannels = (channels.data ?? []).filter((c) => c.isMember);
  const homes = works.data ? memberChannels.filter((c) => works.data.some((w) => w.id === c.id)) : memberChannels;
  const home = homes.length > 0 ? pickedHome : "dm";
  const channelId = (homes.find((c) => c.id === pickedChannel) ?? homes[0])?.id ?? "";
  // Autonomia: the agent's default for new missions until the person picks one.
  const [pickedApproval, setApproval] = useState<CommandApproval | null>(null);
  // "Quem programa": only who can work on that computer; default Claude Code when it's there, else the agent.
  const [picked, setExecutor] = useState<MissionExecutor | null>(null);
  const waitWords = t("missions.waitingCloud", {
    computer: t(modeKey(org, "computerSetup.titleInSentence"), { org: org.name }),
  });
  const computerOf = (name: string | undefined) => computerNameOf(t, org.name, name ?? "", isPersonal(org));
  /** Why an agent can't run one, in words. */
  const whyNot = (a: (typeof choices)[number]) =>
    cloud && (a.reason ?? "no_computer") === "no_computer"
      ? waitWords
      : t(`missions.new.reason.${a.reason ?? "no_computer"}`, { computer: computerOf(a.machine?.name) });
  const options: SelectOption[] = [...agents, ...blocked].map((a) => ({
    value: a.id,
    label: shownName(a.name),
    disabled: !a.eligible,
    description:
      a.eligible && a.machine
        ? names
          ? t("missions.new.agentOn", {
              computer: computerOf(a.machine.name),
              state: a.machine.online ? t("missions.online") : t("missions.offline"),
            })
          : a.machine.online
            ? undefined
            : t("missions.computerOffline")
        : whyNot(a),
    leading: <AgentAvatar agentId={a.id} name={a.name} size="sm" />,
  }));
  return {
    agents,
    blocked,
    agent,
    options,
    pending: eligible.isPending,
    /** Nobody can run one yet. */
    none: eligible.isSuccess && agents.length === 0,
    machine: agent?.machine ?? null,
    names,
    cloud,
    waitWords,
    whyNot,
    executor: agent && picked && agent.executors.includes(picked) ? picked : (agent?.defaultExecutor ?? undefined),
    setExecutor,
    approval: pickedApproval ?? agent?.commandApproval ?? ("low_risk_auto" as CommandApproval),
    /** What the person chose; null leaves the agent's own. */
    pickedApproval,
    setApproval,
    homes,
    home,
    setHome,
    channelId,
    setChannelId,
    /** The conversation it starts in; a DM is opened first. */
    where: async (): Promise<string> =>
      home === "dm" && agent ? (await api.dms.open(org.id, { agentId: agent.id })).channelId : channelId,
  };
}

export type MissionLead = ReturnType<typeof useMissionLead>;

/** Nobody can run a mission yet: where to connect a computer (an agent I can talk to, mine first). */
export function NoMissionLead({ lead, onLeave }: { lead: MissionLead; onLeave?: () => void }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const setupAgent =
    dir.agentById.get(lead.blocked.find((a) => a.canManage)?.id ?? "") ?? dir.agents.find((a) => canTalk(a));
  return (
    <div className="mi-notes mi-agent-empty" role="status">
      <span className="ac-iconline">
        <Icon name="computer" size={14} />
        <b>{t("missions.new.noEligibleTitle")}</b>
      </span>
      <span>{lead.cloud ? lead.waitWords : t("missions.new.noEligibleText")}</span>
      {/* agentes for Mac: this Mac first, then the agent points at it (ADR 0036). */}
      {!lead.cloud && <ThisMacButton orgId={org.id} canPair={can(org, "pair_computers")} folders={false} />}
      {setupAgent && !lead.cloud && (
        <Link
          className="ac-link mi-lnk"
          to="/org/$orgId/agents/$agentId"
          params={{ orgId: org.id, agentId: setupAgent.id }}
          search={{ tab: "settings", sec: "computer" }}
          onClick={onLeave}
        >
          <Icon name="settings" size={14} />
          {t("missions.new.connectComputer", agentGrammar(setupAgent.name))}
        </Link>
      )}
    </div>
  );
}

/** "Onde mora": a group both are in, or the DM with the agent. */
export function MissionHome({ lead }: { lead: MissionLead }) {
  const { t } = useTranslation();
  return (
    <div className="ac-field">
      <span className="ac-hintline">
        <span className="ac-field__label">{t("missions.new.home")}</span>
        <InfoHint name={t("common.about", { label: t("missions.new.home") })}>
          {t("missions.new.homeHint", agentGrammar(lead.agent?.name ?? ""))}
        </InfoHint>
      </span>
      <div className="mi-home">
        {lead.homes.length > 0 && (
          <Segmented
            size="sm"
            label={t("missions.new.home")}
            value={lead.home}
            onValueChange={lead.setHome}
            options={[
              { value: "channel", label: t("missions.new.channel") },
              { value: "dm", label: t("missions.new.dm") },
            ]}
          />
        )}
        {lead.home === "channel" ? (
          <div className="mi-home__pick">
            <Select
              size="sm"
              aria-label={t("missions.new.channel")}
              value={lead.channelId || undefined}
              onValueChange={lead.setChannelId}
              placeholder={t("missions.new.pickChannel")}
              options={lead.homes.map((c) => ({ value: c.id, label: `#${c.name}` }))}
            />
          </div>
        ) : (
          <span className="mi-hint">{t("missions.new.dmWith", { name: lead.agent?.name ?? "" })}</span>
        )}
      </div>
    </div>
  );
}
