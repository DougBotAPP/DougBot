import type { Agent } from "@dougbot/client";
import {
  addDm,
  useAgentAccess,
  useAgentBrain,
  useAgentDetail,
  useAiStatus,
  useApi,
  useCatalog,
  useChannels,
  useModels,
  useProposals,
  useRuns,
  useTeam,
  useUpdateAgent,
} from "@dougbot/client";
import { levelsOf, resourcesOf } from "@dougbot/client/lib/access-levels";
import { workLine } from "@dougbot/client/lib/agent-work";
import { managesAgent, opensDm } from "@dougbot/client/lib/audience";
import { connectedIds } from "@dougbot/client/lib/connected";
import { errorText } from "@dougbot/client/lib/errors";
import { FIELD_LIMITS } from "@dougbot/client/lib/field-limits";
import { formatPercent, formatTime } from "@dougbot/client/lib/format";
import { agentGrammar } from "@dougbot/client/lib/grammar";
import { can } from "@dougbot/client/lib/permissions";
import { usageShown } from "@dougbot/client/lib/plan-usage";
import { agentFaceWord, agentStatusText } from "@dougbot/client/lib/presence";
import { pendingOnAgent } from "@dougbot/client/lib/proposals";
import { exactAi, exactAiLine, labShape, showsAdvanced } from "@dougbot/client/lib/simple-mode";
import { supervisorOf } from "@dougbot/client/lib/team-views";
import { excerpt } from "@dougbot/client/lib/text";
import {
  BrainIcon,
  Button,
  Card,
  CardHeader,
  cx,
  GroupHeading,
  Icon,
  type IconName,
  Menu,
  MenuItem,
  Meter,
  ProviderLogo,
  Textarea,
} from "@dougbot/ui";
import { planState } from "@dougbot/ui/plan-state";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { type ReactNode, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { resourceName, useConnectedById } from "@/components/AccessLevels";
import { AgentAvatar } from "@/components/AgentAvatar";
import { AgentSetupCard } from "@/components/AgentSetup";
import { useOpenAgentPanel } from "@/components/agent-panel-context";
import { ModelPickerDialog } from "@/components/ai/ModelPicker";
import { ConnectFlow, type FlowState } from "@/components/ConnectFlow";
import { ConnectorCatalogDialog } from "@/components/ConnectorCatalog";
import { useOpenComputer } from "@/components/computer/open";
import { NoAiChip } from "@/components/NoAi";
import { useOrg } from "@/components/org-context";
import { UsageQueueChip } from "@/components/UsageQueue";
import { useAgentThinks } from "@/hooks/useAgentThinks";
import { useDirectory } from "@/hooks/useDirectory";
import { useAgentPresence } from "@/hooks/usePresence";
import { useTextLimit } from "@/hooks/useTextLimit";
import type { AgentSection, AgentTab } from "@/lib/agent-edit";
import { Markdown } from "@/lib/markdown";
import { useOpenParam } from "@/lib/open-param";
import { useToast } from "@/lib/toast";
import { HandsetIcon } from "@/live-voice/icons";
import { NeedsKeyDialog, useLiveVoiceActions } from "@/live-voice/LiveVoice";
import { OLD_LINKS } from "./ComputerNow";
import { AgentSpend } from "./Ficha";
import { LabProfile } from "./LabProfile";
import { RunIcon } from "./pieces";
import "./front.css";

/** How many of what it may use show by name before "+N". */
const USES_NAMED = 3;

/** How many of today's tasks the page lists; the rest are in Atividade. */
const TODAY_SHOWN = 5;

const sameDay = (iso: string, now = new Date()) => new Date(iso).toDateString() === now.toDateString();

/**
 * The agent's page as it opens (docs/adr/doug-0017-agents-lean.md): who it is and how it is now, three ways to act
 * (Ligar, Tarefas, Ajustes), what it may use, its month, who it answers to, the AI it thinks with and its day. Every
 * setting is one click deeper, in Ajustes (`onOpen`, the tabbed page); its AI changes in place, in the model picker.
 */
export function AgentFront({
  agent,
  onOpen,
  panel,
}: {
  agent: Agent;
  /** Opens Ajustes at a tab (and a section of Configurações). */
  onOpen: (tab: AgentTab, section?: AgentSection) => void;
  /** Beside its conversation: no "Conversar", the conversation is next to it. */
  panel?: boolean;
}) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const navigate = useNavigate();
  const toast = useToast();
  const dir = useDirectory(org.id);
  // Per agent (ADR 0085 addendum of 2026-11-17): "Editar agentes" reaches only some agents.
  const viewer = managesAgent(agent) ? "admin" : agent.ownerUserId === me.user.id ? "owner" : "member";
  const detail = useAgentDetail(org.id, agent.id);
  const channels = useChannels(org.id);
  const home = (detail.data?.channels ?? [])[0];
  // `?computer=1` (and the older `?browser=1`, `?desktop=1`, `?terminal=1` of notifications and the Mac app's tray)
  // opens its computer here too, once.
  const openComputer = useOpenComputer();
  const [asked, clearAsked] = useOpenParam("computer", OLD_LINKS);
  useEffect(() => {
    if (asked === null) return;
    openComputer(agent.id);
    clearAsked(null);
  }, [asked, clearAsked, openComputer, agent.id]);
  const moreMenu = (
    <Menu
      align="end"
      label={t("agent.moreActions")}
      trigger={<Button size="sm" iconOnly icon="more" aria-label={t("agent.moreActions")} />}
    >
      {home && (
        <MenuItem
          icon="channel"
          onSelect={() =>
            void navigate({ to: "/org/$orgId/c/$channelId", params: { orgId: org.id, channelId: home.id } })
          }
        >
          {t("agent.openIn", { channel: home.name })}
        </MenuItem>
      )}
      <MenuItem icon="book" onSelect={() => onOpen("memory")}>
        {t("agent.viewMemory")}
      </MenuItem>
      {viewer !== "member" && (
        <MenuItem icon="routines" onSelect={() => onOpen("activity")}>
          {t("agent.viewRuns")}
        </MenuItem>
      )}
      <MenuItem
        icon="copy"
        onSelect={() => {
          void navigator.clipboard?.writeText(`@${agent.handle}`).catch(() => {});
          toast.show(t("agentPage.copied", { handle: agent.handle }));
        }}
      >
        {t("agentPage.copyHandle", { handle: agent.handle })}
      </MenuItem>
      <MenuItem icon="settings" onSelect={() => onOpen("settings")}>
        {t("agentFront.settings")}
      </MenuItem>
    </Menu>
  );
  // The lab's compact profile (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26); Modo Dev keeps this page.
  if (labShape(org))
    return <LabProfile agent={agent} viewer={viewer} onOpen={onOpen} dir={dir} menu={moreMenu} panel={panel} />;
  return (
    <div className={cx("page page--full agf", panel && "agf--panel")}>
      <div className="agf-top">
        {/* Its DM, where the server opens it: who its "Quem pode editar" names reaches this page without talking to it. */}
        {!panel && opensDm(agent) && (
          <Button asChild size="sm">
            <Link to="/org/$orgId/dm/agent/$agentId" params={{ orgId: org.id, agentId: agent.id }}>
              <Icon name="message" size={14} />
              {t("agent.chat")}
            </Link>
          </Button>
        )}
        {moreMenu}
      </div>

      <header className="agf-who">
        <AgentAvatar agentId={agent.id} size="xl" name={agent.name} />
        <h1 className="agf-name">{agent.name}</h1>
        {agent.role && <p className="agf-role">{agent.role}</p>}
        <div className="agf-states">
          <AgentState agent={agent} channelName={(id) => channels.data?.find((c) => c.id === id)?.name} />
          <NoAiChip agentId={agent.id} />
          <UsageQueueChip agentId={agent.id} />
        </div>
      </header>

      {/* Simple mode (docs/adr/doug-0045-simple-mode.md): four blocks, and Advanced (the full page) at the end. */}
      {!showsAdvanced(org) ? (
        <SimpleBlocks agent={agent} viewer={viewer} onOpen={onOpen} dir={dir} />
      ) : (
        <AllFront agent={agent} viewer={viewer} onOpen={onOpen} dir={dir} />
      )}
    </div>
  );
}

/**
 * Everything the page shows with "Mostrar opções avançadas" on: its actions, checklist, waits, facts and day. Under
 * simple mode's blocks (`underBlocks`), what they don't already say: the actions, who it answers to and its day.
 */
function AllFront({
  agent,
  viewer,
  onOpen,
  dir,
  underBlocks = false,
}: {
  agent: Agent;
  viewer: "admin" | "owner" | "member";
  onOpen: (tab: AgentTab, section?: AgentSection) => void;
  dir: ReturnType<typeof useDirectory>;
  underBlocks?: boolean;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const navigate = useNavigate();
  return (
    <>
      <div className="agf-acts">
        <CallTile agent={agent} />
        <Tile
          icon="check"
          label={t("agentFront.tasks")}
          onClick={() =>
            void navigate({ to: "/org/$orgId/task-manager", params: { orgId: org.id }, search: { agent: agent.id } })
          }
        />
        <Tile icon="settings" label={t("agentFront.settings")} onClick={() => onOpen("settings")} />
      </div>

      {!underBlocks && <FirstHere agent={agent} viewer={viewer} onOpen={onOpen} />}

      <Facts agent={agent} viewer={viewer} onOpen={onOpen} underBlocks={underBlocks} />

      <Today agent={agent} viewer={viewer} ownerFirst={ownerFirstOf(dir, agent)} onAll={() => onOpen("activity")} />
    </>
  );
}

/** A new agent's checklist (ADR 0155 §2) and what waits on the viewer, while there is any: the first thing to do here. */
function FirstHere({
  agent,
  viewer,
  onOpen,
}: {
  agent: Agent;
  viewer: "admin" | "owner" | "member";
  onOpen: (tab: AgentTab, section?: AgentSection) => void;
}) {
  return (
    <>
      <AgentSetupCard agent={agent} place="profile" />
      <WaitsOnYou agent={agent} viewer={viewer} onMemory={() => onOpen("memory")} />
    </>
  );
}

/**
 * The page in simple mode (docs/adr/doug-0045-simple-mode.md): what is left to do first, then what it does, what it
 * may use, its AI said exactly and what it spent; then Advanced, which opens the rest of the page in place (Ligar,
 * Tarefas, Ajustes, who it answers to, its day), as on the phone. Ajustes is one more step from there.
 */
function SimpleBlocks({
  agent,
  viewer,
  onOpen,
  dir,
}: {
  agent: Agent;
  viewer: "admin" | "owner" | "member";
  onOpen: (tab: AgentTab, section?: AgentSection) => void;
  dir: ReturnType<typeof useDirectory>;
}) {
  const { t } = useTranslation();
  const [more, setMore] = useState(false);
  return (
    <>
      <FirstHere agent={agent} viewer={viewer} onOpen={onOpen} />
      <DoesBlock agent={agent} editable={viewer === "admin"} />
      <UsesBlock agent={agent} gives={viewer === "admin"} onAccess={() => onOpen("access")} />
      <AiBlock agent={agent} viewer={viewer} />
      <Card as="section" className="agf-block" aria-labelledby="agf-spend">
        <CardHeader id="agf-spend" title={t("simpleMode.agent.spend")} />
        <AgentSpend agent={agent} viewer={viewer} />
      </Card>
      <div className="agf-more">
        <Button
          variant="link"
          aria-expanded={more}
          aria-controls="agf-rest"
          icon={more ? "chevronDown" : "chevronRight"}
          onClick={() => setMore((m) => !m)}
        >
          {t("settings.advanced")}
        </Button>
      </div>
      {more && (
        <div id="agf-rest" className="agf-rest">
          <AllFront agent={agent} viewer={viewer} onOpen={onOpen} dir={dir} underBlocks />
        </div>
      )}
    </>
  );
}

/** O que faz: its instructions as one text, saved in place by who may change them (admins). */
function DoesBlock({ agent, editable }: { agent: Agent; editable: boolean }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const update = useUpdateAgent(org.id, agent.id);
  const limit = useTextLimit(FIELD_LIMITS.instructions);
  const [text, setText] = useState<string | null>(null);
  const value = text ?? agent.instructions;
  const changed = text !== null && text !== agent.instructions;
  const save = () =>
    update.mutate(
      { instructions: value },
      {
        onSuccess: () => {
          setText(null);
          toast.show(t("common.saved"));
        },
        onError: (e) => toast.show(errorText(t, e), "error"),
      },
    );
  return (
    <Card as="section" className="agf-block" aria-labelledby="agf-does">
      <CardHeader id="agf-does" title={t("simpleMode.agent.does")} />
      {editable ? (
        <>
          <Textarea
            rows={6}
            limit={limit}
            aria-labelledby="agf-does"
            placeholder={t("newAgent.instructionsPlaceholder")}
            value={value}
            onChange={(e) => setText(e.target.value)}
          />
          {changed && (
            <div className="ac-acts">
              <Button size="sm" onClick={() => setText(null)} disabled={update.isPending}>
                {t("common.cancel")}
              </Button>
              <Button size="sm" variant="primary" onClick={save} disabled={update.isPending}>
                {t("common.save")}
              </Button>
            </div>
          )}
        </>
      ) : agent.instructions.trim() ? (
        <Markdown source={agent.instructions} variant="message" className="agp-prose" />
      ) : (
        <p className="muted">{t("agent.noInstructions", agentGrammar(agent.name))}</p>
      )}
    </Card>
  );
}

/**
 * Pode usar: the apps connected for it, and Conectar. Who may connect apps opens the catalog and the same connect
 * dialog an agent's "Connect" card opens (docs/adr/doug-0039-connect-and-continue.md), right here: a new app is given
 * to every agent (ADR 0016), one already connected opens who may use it. An admin who may not connect apps opens its
 * access instead.
 */
function UsesBlock({ agent, gives, onAccess }: { agent: Agent; gives: boolean; onAccess: () => void }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const access = useAgentAccess(org.id, agent.id);
  const items = useConnectedById();
  const catalog = useCatalog();
  const connects = can(org, "manage_connectors");
  const [picking, setPicking] = useState(false);
  const [flow, setFlow] = useState<FlowState | null>(null);
  const levels = access.data ? levelsOf(access.data) : {};
  const apps = (access.data ? resourcesOf(access.data) : []).filter(
    (r) => r.kind === "connector" && (levels[r.id] ?? "none") !== "none",
  );
  const all = [...items.values()];
  return (
    <Card as="section" className="agf-block" aria-labelledby="agf-uses">
      <CardHeader
        id="agf-uses"
        title={t("agentFront.canUse")}
        action={
          gives || connects ? (
            <Button size="sm" icon="plus" onClick={connects ? () => setPicking(true) : onAccess}>
              {t("simpleMode.agent.connect")}
            </Button>
          ) : undefined
        }
      />
      {access.isLoading ? (
        <span className="muted">…</span>
      ) : apps.length === 0 ? (
        <p className="muted">{t("agentPage.overview.noConnectors")}</p>
      ) : (
        <span className="agf-chips">
          {apps.map((r) => (
            <span key={r.id} className="agf-chip">
              {resourceName(t, r, items)}
            </span>
          ))}
        </span>
      )}
      {connects && (
        <ConnectorCatalogDialog
          open={picking}
          onOpenChange={setPicking}
          connectors={catalog.data?.connectors ?? []}
          connected={connectedIds(all)}
          loading={catalog.isLoading}
          onPick={(def) => {
            setPicking(false);
            const item = all.find((i) => i.def?.id === def.id && !i.viaGithubApp);
            setFlow(item ? { step: 2, item } : { step: 0, def });
          }}
          onOther={() => {
            setPicking(false);
            setFlow({ step: 0, def: null });
          }}
        />
      )}
      {/* Signing in elsewhere comes back to this page. */}
      <ConnectFlow
        flow={flow}
        onChange={setFlow}
        onClose={() => setFlow(null)}
        returnTo={typeof window === "undefined" ? undefined : window.location.pathname}
      />
    </Card>
  );
}

/** IA, said exactly ("IA Claude · Modelo Opus 5.5 · Esforço alto"), and Trocar for its owner and admins. */
function AiBlock({ agent, viewer }: { agent: Agent; viewer: "admin" | "owner" | "member" }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const navigate = useNavigate();
  const openPanel = useOpenAgentPanel();
  const thinks = useAgentThinks(agent);
  const models = useModels().data?.models ?? [];
  const status = useAiStatus(org.id).data;
  const picksAi = viewer !== "member";
  // The effort is in "Quem pensa", which only its owner and admins load.
  const brain = useAgentBrain(org.id, agent.id, picksAi).data;
  const [picking, setPicking] = useState(false);
  const exact = exactAi(agent, { t, models, ...(status ? { status } : {}), effort: brain?.effort ?? null });
  return (
    <Card as="section" className="agf-block" aria-labelledby="agf-ai">
      <CardHeader
        id="agf-ai"
        title={t("agentFront.ai")}
        action={
          picksAi ? (
            <Button size="sm" onClick={() => setPicking(true)}>
              {t("simpleMode.agent.change")}
            </Button>
          ) : undefined
        }
      />
      <p className="agf-ai ac-iconline">
        {thinks?.mark ? (
          <ProviderLogo id={thinks.mark} size="xs" />
        ) : thinks ? (
          <BrainIcon kind={thinks.kind} size={14} />
        ) : null}
        <span>{exactAiLine(t, exact)}</span>
      </p>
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
    </Card>
  );
}

const ownerFirstOf = (dir: ReturnType<typeof useDirectory>, agent: Agent) =>
  agent.ownerUserId ? (dir.memberById.get(agent.ownerUserId)?.name.split(/\s+/)[0] ?? null) : null;

/** One of the three big actions under the name. */
function Tile({
  icon,
  label,
  onClick,
  disabled,
}: {
  icon: IconName | ReactNode;
  label: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button type="button" className="agf-tile" onClick={onClick} disabled={disabled}>
      {typeof icon === "string" ? <Icon name={icon as IconName} size={20} /> : icon}
      <span>{label}</span>
    </button>
  );
}

/** Ligar: a voice call with the agent from its conversation, as the conversation's own call button does. */
function CallTile({ agent }: { agent: Agent }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const live = useLiveVoiceActions();
  const [needsKey, setNeedsKey] = useState(false);
  // Its conversation, opened the way the conversation's page opens it (the same query, so it is shared).
  const dm = useQuery({
    queryKey: ["org", org.id, "dm", "agent", agent.id],
    queryFn: async () => {
      const res = await api.dms.open(org.id, { agentId: agent.id });
      if (res.dm) addDm(qc, org.id, res.dm);
      return res;
    },
    staleTime: Number.POSITIVE_INFINITY,
    enabled: Boolean(live),
  });
  if (!live) return null;
  const channelId = dm.data?.channelId;
  const busy = Boolean(live.agentCall && live.agentCall.getState().phase !== "ended");
  return (
    <>
      <Tile
        icon={<HandsetIcon />}
        label={t("agentFront.call")}
        disabled={!channelId || busy}
        onClick={() => {
          if (!channelId) return;
          if (!live.available) setNeedsKey(true);
          else live.callAgent(agent.id, channelId);
        }}
      />
      {needsKey && <NeedsKeyDialog name={agent.name} onClose={() => setNeedsKey(false)} />}
    </>
  );
}

/** How it is now, in one pill: what it works on, what waits on you, or its face's word. */
function AgentState({ agent, channelName }: { agent: Agent; channelName: (id: string) => string | undefined }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const shown = useAgentPresence(agent.id);
  if (!shown || shown.noAi) return null;
  const line = workLine(t, i18n.language, shown.work, { agentName: (id) => dir.agentById.get(id)?.name, channelName });
  const said = shown.line ? agentStatusText(t, shown.line, i18n.language)?.text : null;
  const tone = line?.tone ?? (shown.presence === "working" ? "working" : "neutral");
  const head = line
    ? line.tone === "you"
      ? t("presence.waiting")
      : line.tone === "working"
        ? t("presence.working")
        : upperFirst(line.text)
    : agentFaceWord(t, shown.presence);
  const tail = line?.tone === "working" ? (said ?? line.text) : line?.tone === "you" ? said : null;
  return (
    <span className="agf-state" data-tone={tone} data-presence={shown.presence}>
      <span className="agf-state__dot" aria-hidden="true" />
      <span>{tail ? `${head} · ${tail}` : head}</span>
    </span>
  );
}

const upperFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** What waits on someone here: approvals of its runs and the memories it proposes. */
function WaitsOnYou({
  agent,
  viewer,
  onMemory,
}: {
  agent: Agent;
  viewer: "admin" | "owner" | "member";
  onMemory: () => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const g = agentGrammar(agent.name);
  const detail = useAgentDetail(org.id, agent.id);
  const proposals = useProposals(org.id);
  const approvals = detail.data?.pendingApprovals ?? 0;
  const pending = pendingOnAgent(proposals.data ?? [], agent.id).length;
  // The lab's shape (doug-0045, addendum 2026-11-26): what waits is decided on its card in the conversation and said
  // by a notification, never listed on the agent's page.
  if (labShape(org) || (approvals === 0 && pending === 0)) return null;
  return (
    <Card className="agf-waits">
      {approvals > 0 && (
        <div className="agf-wait ac-actline">
          <span className="agf-wait__words ac-iconline">
            <Icon name="lock" size={16} />
            <b>{t("agentPage.overview.approvals", { count: approvals })}</b>
            <span className="muted">
              {viewer === "member" ? t("agentPage.overview.approvalsWait") : t("agentPage.overview.approvalsYou")}
            </span>
          </span>
          <Button asChild size="sm">
            <Link to="/org/$orgId/approvals" params={{ orgId: org.id }}>
              {t("agentPage.overview.seeApprovals")}
            </Link>
          </Button>
        </div>
      )}
      {pending > 0 && (
        <div className="agf-wait ac-actline">
          <span className="agf-wait__words ac-iconline">
            <Icon name="document" size={16} />
            <b>{t("agentPage.overview.proposes", g)}</b>
          </span>
          <Button size="sm" onClick={onMemory}>
            {t("agentPage.overview.review")}
          </Button>
        </div>
      )}
    </Card>
  );
}

/**
 * Pode usar, Este mês, Responde a and IA: one row each, each opening where it is changed. Under simple mode's blocks,
 * which say the other three, Responde a alone.
 */
function Facts({
  agent,
  viewer,
  onOpen,
  underBlocks = false,
}: {
  agent: Agent;
  viewer: "admin" | "owner" | "member";
  onOpen: (tab: AgentTab, section?: AgentSection) => void;
  underBlocks?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const { org } = useOrg();
  const navigate = useNavigate();
  const access = useAgentAccess(org.id, agent.id);
  const items = useConnectedById();
  const detail = useAgentDetail(org.id, agent.id);
  const team = useTeam(org.id).data?.agents ?? [];
  const thinks = useAgentThinks(agent);

  const resources = access.data ? resourcesOf(access.data) : [];
  const levels = access.data ? levelsOf(access.data) : {};
  const using = resources.filter((r) => (levels[r.id] ?? "none") !== "none");
  const ordered = [...using.filter((r) => r.kind === "connector"), ...using.filter((r) => r.kind === "builtin")];

  const used = detail.data?.budgetUsedPercent ?? 0;
  const shown = usageShown(agent.brain, used);
  const month = shown.plan ? planState(shown.plan.usage).used : used;

  const me = team.find((a) => a.id === agent.id);
  const boss = me ? supervisorOf(me, team) : null;

  const mark = thinks?.mark ? (
    <ProviderLogo id={thinks.mark} size="xs" />
  ) : thinks ? (
    <BrainIcon kind={thinks.kind} size={14} />
  ) : null;
  const picksAi = viewer !== "member";
  const [picking, setPicking] = useState(false);
  const openPanel = useOpenAgentPanel();

  return (
    <Card className="agf-facts">
      {!underBlocks && (
        <>
          <FactRow
            label={t("agentFront.canUse")}
            onOpen={() => onOpen("access")}
            openLabel={t("agentPage.tabs.access")}
          >
            {access.isLoading ? (
              <span className="muted">…</span>
            ) : ordered.length === 0 ? (
              <span className="muted">{t("agentPage.overview.noConnectors")}</span>
            ) : (
              <span className="agf-chips">
                {ordered.slice(0, USES_NAMED).map((r) => (
                  <span key={r.id} className="agf-chip">
                    {resourceName(t, r, items)}
                  </span>
                ))}
                {ordered.length > USES_NAMED && <span className="agf-chip">+{ordered.length - USES_NAMED}</span>}
              </span>
            )}
          </FactRow>
          <FactRow label={t("agentFront.month")} onOpen={() => onOpen("usage")} openLabel={t("agentPage.tabs.usage")}>
            <span className="agf-month">
              <Meter value={month} max={100} label={t("agentFront.month")} />
              <span className="agf-month__pct ac-num">{formatPercent(locale, month)}</span>
            </span>
          </FactRow>
        </>
      )}
      <FactRow
        label={t("agentFront.reportsTo")}
        onOpen={() => onOpen("settings", "identity")}
        openLabel={t("team.reportsTo.label")}
      >
        {boss ? (
          <span className="agf-chip">
            <AgentAvatar agentId={boss.id} size="xs" name={boss.name} />
            {boss.name}
          </span>
        ) : (
          <span className="muted">{t("agentFront.reportsToNobody")}</span>
        )}
      </FactRow>
      {thinks?.text && !underBlocks && (
        <FactRow
          label={t("agentFront.ai")}
          onOpen={picksAi ? () => setPicking(true) : undefined}
          openLabel={t("aiPanel.change")}
        >
          <span className="agf-chip" title={thinks.text === thinks.short ? undefined : thinks.text}>
            {mark}
            {thinks.short}
          </span>
        </FactRow>
      )}
      {/* The same picker a conversation has; "Mais opções" is the full "Quem pensa" in Ajustes (beside a
          conversation, the picker opens it in the panel by itself). */}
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
    </Card>
  );
}

/** A row of the facts card: its label, its value and, for who may change it, the way there. */
function FactRow({
  label,
  children,
  onOpen,
  openLabel,
}: {
  label: string;
  children: ReactNode;
  onOpen?: (() => void) | undefined;
  openLabel: string;
}) {
  return (
    <div className="agf-fact">
      <span className="agf-fact__label">{label}</span>
      <span className="agf-fact__value">{children}</span>
      {onOpen && (
        <Button
          size="sm"
          variant="ghost"
          iconOnly
          icon="chevronRight"
          aria-label={openLabel}
          title={openLabel}
          onClick={onOpen}
        />
      )}
    </div>
  );
}

/** Hoje: what it did and does today, the newest first; the rest of its work is in Atividade. */
function Today({
  agent,
  viewer,
  ownerFirst,
  onAll,
}: {
  agent: Agent;
  viewer: "admin" | "owner" | "member";
  ownerFirst: string | null;
  onAll: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const runs = useRuns(org.id, agent.id, viewer !== "member");
  const today = (runs.data ?? []).filter((r) => sameDay(r.createdAt));
  const stateOf = (r: (typeof today)[number]) =>
    r.status === "failed"
      ? t("agentFront.failed")
      : r.finishedAt
        ? t("agentFront.doneAt", { time: formatTime(i18n.language, r.finishedAt) })
        : r.status === "waiting_approval" || r.status === "waiting_input"
          ? t("presence.waiting")
          : t("agentFront.going");
  return (
    <section className="agf-today" aria-labelledby="agf-today">
      <GroupHeading
        id="agf-today"
        title={t("agentFront.today")}
        aside={
          viewer !== "member" && today.length > TODAY_SHOWN ? (
            <Button variant="link" onClick={onAll}>
              {t("agentPage.overview.seeAll")}
            </Button>
          ) : undefined
        }
      />
      <Card className="agf-today__card">
        {viewer === "member" ? (
          <p className="small muted">
            {t("agentPage.activity.hidden", { owner: ownerFirst ?? t("roles.adminLower") })}
          </p>
        ) : runs.isLoading ? (
          <p className="small muted">…</p>
        ) : today.length === 0 ? (
          <p className="small muted">{t("agentFront.todayNone")}</p>
        ) : (
          <ul className="agp-list">
            {today.slice(0, TODAY_SHOWN).map((r) => (
              <li key={r.id} className="agp-li ac-faceline">
                <RunIcon run={r} />
                <span className="agp-li__t">
                  <b className="ac-captop">
                    {r.private ? t("agent.runPrivate") : excerpt(r.what, 200) || t("agent.runNoText")}
                  </b>
                  <span>{stateOf(r)}</span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </section>
  );
}
