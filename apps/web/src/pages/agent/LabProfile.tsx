/*
 * An agent's page in the lab's shape (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26): the lab's compact
 * profile. Its face, name and role with Conversar beside them, then its settings as groups of rows, each saying where
 * it stands and opening the place that changes it (production's own tabs and sections): Cérebro (its AI, said
 * exactly), Sabe (instructions, memory, files), Faz (the apps it may use, its usage, what it did) and Regras (who may
 * talk to it, who answers for it). "Todos os ajustes" opens the full page.
 */
import type { Agent } from "@dougbot/client";
import { useAgentAccess, useAgentBrain, useAiStatus, useMemory, useModels } from "@dougbot/client";
import { levelsOf, resourcesOf } from "@dougbot/client/lib/access-levels";
import { opensDm, seesDetails } from "@dougbot/client/lib/audience";
import { isRightHand } from "@dougbot/client/lib/right-hand";
import { shownName } from "@dougbot/client/lib/shown-name";
import { brainAccount, exactAi, exactModelLine } from "@dougbot/client/lib/simple-mode";
import { excerpt } from "@dougbot/client/lib/text";
import { Button, Icon, type IconName, ProviderLogo } from "@dougbot/ui";
import { Link, useNavigate } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { AgentSetupCard } from "@/components/AgentSetup";
import { useOpenAgentPanel } from "@/components/agent-panel-context";
import { ModelPickerDialog } from "@/components/ai/ModelPicker";
import { HouseAwayAlert, useHouseAwayHere } from "@/components/HouseTexts";
import { MarketplaceOriginChip } from "@/components/marketplace/OriginBanner";
import { PublishMarketplaceDialog } from "@/components/marketplace/PublishMarketplaceDialog";
import { useMarketplaceWords } from "@/components/marketplace/words";
import { NoAiChip } from "@/components/NoAi";
import { useOrg } from "@/components/org-context";
import type { useDirectory } from "@/hooks/useDirectory";
import type { AgentSection, AgentTab } from "@/lib/agent-edit";
import "./lab-profile.css";

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="lab-prof__group" aria-label={title}>
      <h2 className="lab-prof__group-title">{title}</h2>
      <ul className="lab-prof__rows">{children}</ul>
    </section>
  );
}

function Row({
  icon,
  label,
  value,
  onClick,
}: {
  /** An icon by name, or what stands in its place (an AI's logo). */
  icon: IconName | ReactNode;
  label: string;
  value?: ReactNode;
  onClick: () => void;
}) {
  return (
    <li>
      <button type="button" className="lab-prof__row" onClick={onClick}>
        {typeof icon === "string" ? <Icon name={icon as IconName} size={18} /> : icon}
        <span className="lab-prof__label">{label}</span>
        {value != null && value !== "" && <span className="lab-prof__value">{value}</span>}
        <Icon name="chevronRight" size={16} className="lab-prof__chevron" />
      </button>
    </li>
  );
}

export function LabProfile({
  agent,
  viewer,
  onOpen,
  dir,
  menu,
  panel,
}: {
  agent: Agent;
  viewer: "admin" | "owner" | "member";
  onOpen: (tab: AgentTab, section?: AgentSection) => void;
  dir: ReturnType<typeof useDirectory>;
  /** The page's "…" menu (its other actions), beside Conversar. */
  menu: ReactNode;
  panel?: boolean;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const navigate = useNavigate();
  const openPanel = useOpenAgentPanel();
  const picksAi = viewer !== "member";
  const models = useModels().data?.models ?? [];
  const status = useAiStatus(org.id).data;
  const brain = useAgentBrain(org.id, agent.id, picksAi).data;
  const memory = useMemory(org.id, agent.id).data;
  const access = useAgentAccess(org.id, agent.id);
  const marketplace = useMarketplaceWords();
  const [picking, setPicking] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const houseAway = useHouseAwayHere(agent.houseInstructions);
  const canPublish =
    !isRightHand(agent) && !agent.houseInstructions && seesDetails(agent) && !org.hiddenTools?.includes("marketplace");
  const exact = exactAi(agent, { t, models, ...(status ? { status } : {}), effort: brain?.effort ?? null });
  // Where it runs, for who picks the AI (only they load the brain view): the account and its email, shortened.
  const account = brainAccount(brain, t);
  const levels = access.data ? levelsOf(access.data) : {};
  const apps = (access.data ? resourcesOf(access.data) : []).filter(
    (r) => r.kind === "connector" && (levels[r.id] ?? "none") !== "none",
  ).length;
  const memories = memory?.filter((m) => !m.archived).length;
  const owner = agent.ownerUserId ? dir.memberById.get(agent.ownerUserId)?.name : null;

  return (
    <div className={panel ? "page page--full lab-prof lab-prof--panel" : "page page--full lab-prof"}>
      <header className="lab-prof__head">
        <AgentAvatar agentId={agent.id} size="lg" name={agent.name} />
        <div className="lab-prof__who">
          <h1 className="lab-prof__name">{shownName(agent.name)}</h1>
          {agent.role && <p className="lab-prof__role">{agent.role}</p>}
          <NoAiChip agentId={agent.id} />
          {agent.marketplace && seesDetails(agent) && <MarketplaceOriginChip origin={agent.marketplace} />}
        </div>
        <div className="lab-prof__acts">
          {!panel && opensDm(agent) && (
            <Button asChild size="sm" variant="primary">
              <Link to="/org/$orgId/dm/agent/$agentId" params={{ orgId: org.id, agentId: agent.id }}>
                <Icon name="message" size={14} />
                {t("agent.chat")}
              </Link>
            </Button>
          )}
          {menu}
        </div>
      </header>

      <HouseAwayAlert house={agent.houseInstructions} />
      <AgentSetupCard agent={agent} place="profile" />

      <Group title={t("lab.agent.brain")}>
        {account && (
          <Row
            icon={<ProviderLogo id={account.mark} size="xs" />}
            label={t("agentFront.account")}
            value={account.email ? `${account.name} (${account.email})` : account.name}
            onClick={() => (picksAi ? setPicking(true) : onOpen("settings", "brain"))}
          />
        )}
        <Row
          icon={exact.mark ? <ProviderLogo id={exact.mark} size="xs" /> : "settings"}
          label={t("agentFront.ai")}
          value={exactModelLine(t, exact)}
          onClick={() => (picksAi ? setPicking(true) : onOpen("settings", "brain"))}
        />
      </Group>
      <Group title={t("lab.agent.knows")}>
        <Row
          icon="document"
          label={t("lab.agent.instructions")}
          value={
            houseAway
              ? t("dougTeam.away.row")
              : agent.instructions
                ? excerpt(agent.instructions, 60)
                : // A Doug team agent's own instructions are protected, never none (doug-0063).
                  t(agent.houseInstructions ? "skills.source.house" : "lab.agent.none")
          }
          onClick={() => onOpen("instructions")}
        />
        <Row
          icon="book"
          label={t("lab.memory")}
          value={memories === undefined ? undefined : String(memories)}
          onClick={() => onOpen("memory")}
        />
        <Row icon="drive" label={t("shell.drive")} onClick={() => onOpen("files")} />
      </Group>
      <Group title={t("lab.agent.does")}>
        <Row icon="plug" label={t("agentFront.canUse")} value={String(apps)} onClick={() => onOpen("access")} />
        <Row icon="chart" label={t("lab.usage")} onClick={() => onOpen("usage")} />
        {viewer !== "member" && <Row icon="routines" label={t("agent.viewRuns")} onClick={() => onOpen("activity")} />}
      </Group>
      <Group title={t("lab.agent.rules")}>
        <Row icon="members" label={t("lab.agent.audience")} onClick={() => onOpen("settings", "audience")} />
        <Row
          icon="person"
          label={t("lab.agent.owner")}
          value={owner ?? t("lab.agent.none")}
          onClick={() => onOpen("settings", "owner")}
        />
        {canPublish && (
          <Row
            icon="sparkle"
            label={marketplace.publishing.fromBotButton}
            value={marketplace.title}
            onClick={() => setPublishing(true)}
          />
        )}
      </Group>
      <div className="lab-prof__all">
        <Button variant="ghost" icon="settings" onClick={() => onOpen("settings")}>
          {t("lab.agent.all")}
        </Button>
      </div>

      {picking && (
        <ModelPickerDialog
          agent={agent}
          onClose={() => setPicking(false)}
          onMore={
            openPanel
              ? undefined
              : () =>
                  void navigate({
                    to: "/org/$orgId/agents/$agentId",
                    params: { orgId: org.id, agentId: agent.id },
                    search: { tab: "settings", sec: "brain", brain: "more" },
                  })
          }
        />
      )}
      {publishing && (
        <PublishMarketplaceDialog initialKind="bot" initialAgent={agent} locked onClose={() => setPublishing(false)} />
      )}
    </div>
  );
}
