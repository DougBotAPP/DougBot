import type { Agent } from "@dougbot/client";
import { addDm, useAgentAccess, useAiStatus, useApi, useMemory, useModels, useUpdateAgent } from "@dougbot/client";
import { type AccessResource, type Level, levelsOf, resourcesOf } from "@dougbot/client/lib/access-levels";
import { followsWorkspace, shownApprovalsLevel } from "@dougbot/client/lib/approvals-level";
import { canTalk, managesAgent, opensDm } from "@dougbot/client/lib/audience";
import { errorText } from "@dougbot/client/lib/errors";
import { agentGrammar } from "@dougbot/client/lib/grammar";
import { isAuto } from "@dougbot/client/lib/providers";
import { shownName } from "@dougbot/client/lib/shown-name";
import { exactAi } from "@dougbot/client/lib/simple-mode";
import { Button, cx, Dialog, DialogFooter, Icon, Switch } from "@dougbot/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ResourceIcon, resourceName, useConnectedById, useSetLevels } from "@/components/AccessLevels";
import { AgentAvatar } from "@/components/AgentAvatar";
import { ApprovalsLevelDialog } from "@/components/ApprovalsLevelDialog";
import { ModelPickerDialog } from "@/components/ai/ModelPicker";
import { useOrg } from "@/components/org-context";
import type { AgentSection, AgentTab } from "@/lib/agent-edit";
import { useToast } from "@/lib/toast";
import { NeedsKeyDialog, useLiveVoiceActions } from "@/live-voice/LiveVoice";
import "./profile.css";

/**
 * An agent's profile in simple mode, as the mock draws it (docs/adr/doug-0055-redesign-vidro.md, phone.html's
 * "agente"; on a wide screen the same column, centred): back, its face, its name and one line of role; "Conversar" and
 * "Ligar"; "Pode usar", the workspace's apps with a switch each that gives it or takes it away; "Como trabalha", what it
 * asks before acting, the AI it thinks with and what it already knows, each opening where it changes. Everything else
 * is behind "Avançado" (the full page, `onOpen`).
 */
export function AgentProfileSimple({
  agent,
  onOpen,
  panel,
}: {
  agent: Agent;
  onOpen: (tab: AgentTab, section?: AgentSection) => void;
  /** Beside its conversation: no "Conversar" and no back, the conversation is next to it. */
  panel?: boolean;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const router = useRouter();
  const navigate = useNavigate();
  const back = () => {
    if (typeof window !== "undefined" && window.history.length > 1) router.history.back();
    else void navigate({ to: "/org/$orgId/team", params: { orgId: org.id } });
  };
  return (
    <div className={cx("page page--full agps", panel && "agps--panel")}>
      {!panel && (
        <div className="agps-top">
          <button type="button" className="agps-back" aria-label={t("common.back")} onClick={back}>
            <Icon name="chevronLeft" size={20} />
          </button>
        </div>
      )}
      <header className="agps-who">
        <span className="agps-face">
          <AgentAvatar agentId={agent.id} size="xl" name={agent.name} />
        </span>
        <h1 className="agps-name">{shownName(agent.name)}</h1>
        {agent.role && <p className="agps-role">{agent.role}</p>}
        <div className="agps-acts">
          {!panel && opensDm(agent) && (
            <Link
              to="/org/$orgId/dm/agent/$agentId"
              params={{ orgId: org.id, agentId: agent.id }}
              className="agps-btn agps-btn--primary"
            >
              {t("agent.chat")}
            </Link>
          )}
          <CallButton agent={agent} />
        </div>
      </header>
      <CanUse agent={agent} />
      <HowItWorks agent={agent} onOpen={onOpen} />
      <div className="agps-more">
        <button type="button" className="agps-more__link" onClick={() => onOpen("settings")}>
          {t("settings.advanced")}
          <Icon name="chevronRight" size={14} />
        </button>
      </div>
    </div>
  );
}

/**
 * Ligar: a voice call with the agent from its conversation, as the conversation's own call button. Only where this
 * server has a voice engine; without the workspace's key it says how to turn it on (never a dead button).
 */
function CallButton({ agent }: { agent: Agent }) {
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
    enabled: Boolean(live) && opensDm(agent) && canTalk(agent),
  });
  if (!live || !opensDm(agent) || !canTalk(agent)) return null;
  const channelId = dm.data?.channelId;
  const busy = Boolean(live.agentCall && live.agentCall.getState().phase !== "ended");
  return (
    <>
      <button
        type="button"
        className="agps-btn"
        disabled={!channelId || busy}
        onClick={() => {
          if (!channelId) return;
          live.callAgentOr(agent.id, channelId, () => setNeedsKey(true));
        }}
      >
        {t("agentFront.call")}
      </button>
      {needsKey && <NeedsKeyDialog name={agent.name} onClose={() => setNeedsKey(false)} />}
    </>
  );
}

/** The level a switch turned on gives: everything the app offers it (its highest level). */
const onLevel = (r: AccessResource): Level => (r.levels.includes("write") ? "write" : (r.levels.at(-1) ?? "read"));

/**
 * Pode usar: each app the workspace connected, its mark, its name and the account it reaches, and a switch. Whoever
 * manages the agent gives it or takes it away at once (taking asks first); anyone else reads the switches.
 */
function CanUse({ agent }: { agent: Agent }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const access = useAgentAccess(org.id, agent.id);
  const items = useConnectedById();
  const setLevels = useSetLevels();
  const gives = managesAgent(agent);
  const [asking, setAsking] = useState<{ r: AccessResource; name: string } | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const levels = access.data ? levelsOf(access.data) : {};
  // The workspace's own apps; a person's private connection is theirs to give, on the full page.
  const apps = (access.data ? resourcesOf(access.data) : []).filter(
    (r) => r.kind === "connector" && !items.get(r.connectionId ?? "")?.ownerUserId,
  );
  const save = (r: AccessResource, level: Level) => {
    setSaving(r.id);
    setLevels.mutate(
      { agentId: agent.id, changes: { [r.id]: level } },
      {
        onError: (e) => toast.show(errorText(t, e), "error"),
        onSettled: () => setSaving(null),
      },
    );
  };
  if (access.isLoading) return null;
  return (
    <section className="agps-sec" aria-labelledby="agps-uses">
      <h2 className="agps-label" id="agps-uses">
        {t("agentFront.canUse")}
      </h2>
      {apps.length === 0 ? (
        <p className="agps-empty">{t("agentPage.overview.noConnectors")}</p>
      ) : (
        <ul className="agps-card">
          {apps.map((r) => {
            const name = resourceName(t, r, items);
            const on = (levels[r.id] ?? "none") !== "none";
            const account = items.get(r.connectionId ?? "")?.account ?? null;
            return (
              <li key={r.id} className="agps-row">
                <span className="agps-row__mark">
                  <ResourceIcon resource={r} items={items} name={name} />
                </span>
                <span className="agps-row__text">
                  <span className="agps-row__name">{name}</span>
                  {account && <small>{account}</small>}
                </span>
                <Switch
                  checked={on}
                  disabled={!gives || saving === r.id}
                  aria-label={t("agentProfile.uses", { app: name, name: shownName(agent.name) })}
                  onCheckedChange={(next) => {
                    if (next) save(r, onLevel(r));
                    else setAsking({ r, name });
                  }}
                />
              </li>
            );
          })}
        </ul>
      )}
      <Dialog
        open={asking !== null}
        onOpenChange={(o) => !o && setAsking(null)}
        title={t("agentProfile.revokeTitle", { app: asking?.name ?? "", name: shownName(agent.name) })}
        description={t("agentProfile.revokeText", { app: asking?.name ?? "", name: shownName(agent.name) })}
        closeLabel={t("common.close")}
        width={420}
      >
        <DialogFooter>
          <Button onClick={() => setAsking(null)}>{t("common.cancel")}</Button>
          <Button
            variant="primary"
            onClick={() => {
              if (asking) save(asking.r, "none");
              setAsking(null);
            }}
          >
            {t("agentProfile.revoke")}
          </Button>
        </DialogFooter>
      </Dialog>
    </section>
  );
}

/**
 * Como trabalha: what it asks before acting, the AI it thinks with and what it already knows, one row each, each
 * opening where it changes (the three choices, the AI picker, its memory).
 */
function HowItWorks({ agent, onOpen }: { agent: Agent; onOpen: (tab: AgentTab, section?: AgentSection) => void }) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const update = useUpdateAgent(org.id, agent.id);
  const memory = useMemory(org.id, agent.id);
  const models = useModels().data?.models ?? [];
  const status = useAiStatus(org.id).data;
  const manages = managesAgent(agent);
  const picksAi = manages || agent.ownerUserId === me.user.id;
  const [asks, setAsks] = useState(false);
  const [picking, setPicking] = useState(false);
  const g = agentGrammar(agent.name);
  const level = shownApprovalsLevel(agent, update);
  const asksValue =
    followsWorkspace(agent) && !update.isPending ? t("approvalsLevel.follows") : t(`approvalsLevel.${level}.title`);
  // Automático when nobody chose its model (the rule, a computer's own default too); else the model, said exactly.
  const onComputer = Boolean(agent.brain && agent.brain.kind !== "model");
  const auto = onComputer ? !agent.brain?.model || isAuto(agent.brain.model) : isAuto(agent.model);
  const exact = exactAi(agent, { t, models, ...(status ? { status } : {}) });
  const aiValue = auto ? t("brain.auto.label") : (exact.model ?? exact.ai);
  const known = (memory.data ?? []).filter((m) => !m.archived).length;
  const row = (label: string, value: string | null, onClick: (() => void) | null) => {
    const inner = (
      <>
        <span className="agps-row__name">{label}</span>
        {value !== null && <span className="agps-row__value">{value}</span>}
        {onClick && <Icon name="chevronRight" size={14} className="agps-row__go" />}
      </>
    );
    return onClick ? (
      <button type="button" className="agps-row agps-row--link" onClick={onClick}>
        {inner}
      </button>
    ) : (
      <div className="agps-row">{inner}</div>
    );
  };
  return (
    <section className="agps-sec" aria-labelledby="agps-works">
      <h2 className="agps-label" id="agps-works">
        {t("agentProfile.works")}
      </h2>
      <div className="agps-card">
        {row(t("agentProfile.asks"), asksValue, manages ? () => setAsks(true) : null)}
        {row(t("agentFront.ai"), aiValue, picksAi ? () => setPicking(true) : null)}
        {row(t("agentProfile.knows", g), memory.isLoading ? null : t("agentProfile.knowsCount", { count: known }), () =>
          onOpen("memory"),
        )}
      </div>
      <ApprovalsLevelDialog
        open={asks}
        onOpenChange={setAsks}
        description={t("approvalsLevel.lead", { name: shownName(agent.name) })}
        value={level}
        saving={update.isPending}
        onChoose={(next, neverAskReason) =>
          update.mutate(
            { approvalsLevel: next, ...(neverAskReason ? { neverAskReason } : {}) },
            { onSuccess: () => setAsks(false) },
          )
        }
        askReason={!agent.neverAskReasonSet}
      />
      {picking && <ModelPickerDialog agent={agent} onClose={() => setPicking(false)} />}
    </section>
  );
}
