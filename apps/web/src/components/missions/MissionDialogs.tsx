import type { Mission, MissionParticipantRole, RoutineBrainInput } from "@dougbot/client";
import {
  cacheMission,
  keys,
  refreshMission,
  useCloseMission,
  useCreateMission,
  useDecideJoin,
  useMissionJoinRequests,
  useMissionParticipants,
} from "@dougbot/client";
import { computerNameOf } from "@dougbot/client/lib/computer";
import { errorText } from "@dougbot/client/lib/errors";
import { agentGrammar } from "@dougbot/client/lib/grammar";
import { executorName } from "@dougbot/client/lib/missions";
import { isPersonal } from "@dougbot/client/lib/workspace-mode";
import {
  Button,
  Dialog,
  DialogBody,
  DialogFooter,
  GroupHeading,
  Icon,
  Locked,
  Menu,
  MenuItem,
  MenuSeparator,
  overLimit,
  RadioCard,
  RadioGroup,
  SearchField,
  Segmented,
  Select,
  Switch,
  Textarea,
  Toolbar,
} from "@dougbot/ui";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useApi } from "@/api/context";
import { ActorAvatar, AgentAvatar } from "@/components/AgentAvatar";
import { MachineIcon } from "@/components/machine-bits";
import { useOrg } from "@/components/org-context";
import { useNamesComputers } from "@/components/WorkspaceComputer";
import { useDirectory } from "@/hooks/useDirectory";
import { useTextLimit } from "@/hooks/useTextLimit";
import { useToast } from "@/lib/toast";
import { MissionAiPicker } from "./MissionAiPicker";
import { CommandApprovalSelect } from "./MissionBits";
import { MissionHome, NoMissionLead, useMissionLead } from "./MissionLead";
import "./missions.css";

/**
 * The mission dialogs: "Nova missão" (objective, agent, where
 * it lives, the computer it runs on where the workspace has more than one), closing it (Concluída / Cancelada,
 * "Salvar decisões e lições na wiki"), and "Compartilhar" (who can decide or
 * comment, handing it over; the computer never moves by itself).
 */

/** The composer command (English, like the server's). */
const MISSION_COMMAND = "/mission";

// ── Nova missão ───────────────────────────────────────────────────────────────

export function NewMissionDialog({
  open,
  onOpenChange,
  initialGoal = "",
  initialAgentId,
  initialChannelId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialGoal?: string;
  initialAgentId?: string;
  initialChannelId?: string;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const navigate = useNavigate();
  const create = useCreateMission(org.id);
  const [goal, setGoal] = useState(initialGoal);
  const goalLimit = useTextLimit(2000);
  const [agentId, setAgentId] = useState(initialAgentId ?? "");
  const lead = useMissionLead({ open, agentId, initialChannelId });
  const { agent, machine, names, none } = lead;
  // Who programs: picked among this lead's AIs, so another lead starts from its own.
  const [ai, setAi] = useState<{ agentId: string; ai: RoutineBrainInput } | null>(null);
  const picked = ai && ai.agentId === agent?.id ? ai.ai : null;
  const [error, setError] = useState<string | null>(null);
  const goalId = useId();
  const submit = async () => {
    if (!agent || !goal.trim() || overLimit(goal, goalLimit)) return;
    setError(null);
    let where: string;
    try {
      where = await lead.where();
    } catch (e) {
      setError(errorText(t, e));
      return;
    }
    create.mutate(
      {
        agentId: agent.id,
        goal: goal.trim(),
        channelId: where,
        ...(lead.pickedApproval ? { commandApproval: lead.pickedApproval } : {}),
        ...(picked ? { ai: picked } : {}),
      },
      {
        onSuccess: (mission) => {
          onOpenChange(false);
          setGoal("");
          toast.show(t("missions.new.created", { name: agent.name }));
          void navigate({
            to: "/org/$orgId/threads/$threadId",
            params: { orgId: org.id, threadId: mission.threadId },
          });
        },
        onError: (e) => setError(errorText(t, e)),
      },
    );
  };
  const leadWords = t("missions.new.agent");
  const approvalsNote = (
    <span className="ac-iconline">
      <Icon name="shield" size={14} />
      <span>{t("missions.new.approvals")}</span>
    </span>
  );
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={t("missions.new.title")}
      description={t("missions.new.text")}
      closeLabel={t("common.close")}
    >
      <Locked when={create.isPending}>
        <DialogBody>
          <div className="ac-field">
            <label className="ac-field__label" htmlFor={goalId}>
              {t("missions.new.goal")}
            </label>
            <Textarea
              id={goalId}
              rows={3}
              value={goal}
              limit={goalLimit}
              placeholder={t("missions.new.goalPlaceholder")}
              onChange={(e) => setGoal(e.target.value)}
            />
          </div>
          {none ? (
            <NoMissionLead lead={lead} onLeave={() => onOpenChange(false)} />
          ) : (
            <div className={names ? "mi-grid2" : undefined}>
              <div className="ac-field">
                <span className="ac-field__label">{leadWords}</span>
                <Select
                  aria-label={leadWords}
                  value={agent?.id}
                  onValueChange={setAgentId}
                  placeholder={lead.pending ? "…" : undefined}
                  options={lead.options}
                />
              </div>
              {names && (
                <div className="ac-field">
                  <span className="ac-field__label">{t("missions.new.computer")}</span>
                  <span className="mi-pill mi-pill--field">
                    <MachineIcon machineId={machine?.id} />
                    {machine ? machine.name : lead.pending ? "…" : t("missions.new.noMachine")}
                    {machine && <small>{machine.online ? t("missions.online") : t("missions.offline")}</small>}
                  </span>
                </div>
              )}
            </div>
          )}
          {!none && lead.blocked.some((a) => a.canManage) && (
            <ul className="mi-blocked" aria-label={t("missions.new.blockedLabel")}>
              {lead.blocked
                .filter((a) => a.canManage)
                .map((a) => (
                  <li key={a.id} className="mi-blocked__row ac-mediarow ac-mediarow--row">
                    <span className="ac-mediarow__face">
                      <AgentAvatar agentId={a.id} name={a.name} size="sm" />
                    </span>
                    <span className="ac-mediarow__head">
                      <b>{a.name}</b>
                    </span>
                    <span className="ac-mediarow__body mi-blocked__text">{lead.whyNot(a)}</span>
                    {!lead.cloud && (
                      <span className="ac-mediarow__end">
                        <Link
                          className="ac-link mi-lnk"
                          to="/org/$orgId/agents/$agentId"
                          params={{ orgId: org.id, agentId: a.id }}
                          search={{ tab: "settings", sec: "computer" }}
                          onClick={() => onOpenChange(false)}
                        >
                          {t("missions.new.connect")}
                        </Link>
                      </span>
                    )}
                  </li>
                ))}
            </ul>
          )}
          {agent && (
            <div className="ac-field">
              <span className="ac-field__label">{t("missions.new.who")}</span>
              <MissionAiPicker agent={agent} draft={picked} onChange={(ai) => setAi({ agentId: agent.id, ai })} />
            </div>
          )}
          {!none && (
            <div className="ac-field">
              <span className="ac-field__label">{t("missions.commandApproval.label")}</span>
              <CommandApprovalSelect value={lead.approval} onChange={lead.setApproval} />
            </div>
          )}
          <MissionHome lead={lead} />
          {machine && !machine.online && (
            <div className="mi-notes ac-iconline">
              <MachineIcon machineId={machine.id} />
              <span>{t("missions.new.offline", { name: machine.name })}</span>
            </div>
          )}
          <div className="mi-notes ac-iconline">
            <Icon name="bolt" size={14} />
            <span>
              {t("missions.new.commandHint")} <code className="mi-mono">{MISSION_COMMAND}</code>
            </span>
          </div>
          {error && (
            <p className="ac-field__error" role="alert">
              {error}
            </p>
          )}
        </DialogBody>
      </Locked>
      <DialogFooter note={approvalsNote}>
        <Button onClick={() => onOpenChange(false)}>{t("common.cancel")}</Button>
        <Button
          variant="primary"
          disabled={
            !goal.trim() || overLimit(goal, goalLimit) || !agent || (lead.home === "channel" && !lead.channelId)
          }
          loading={create.isPending}
          onClick={() => void submit()}
        >
          {t("missions.new.start")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

// ── Fechar a missão ───────────────────────────────────────────────────────────

export function CloseMissionDialog({
  mission,
  open,
  onOpenChange,
}: {
  mission: Mission;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const names = useNamesComputers(org.id);
  const dir = useDirectory(org.id);
  const toast = useToast();
  const close = useCloseMission(org.id);
  const [outcome, setOutcome] = useState<"done" | "canceled">("done");
  const [wiki, setWiki] = useState(true);
  // Canceling: keep the mission's branch (default) or delete it with the copy of the project (ADR 0044).
  const [branch, setBranch] = useState<"keep" | "delete">("keep");
  const wikiId = useId();
  const agent = dir.agentById.get(mission.agentId)?.name ?? "";
  const hasBranch = Boolean(mission.branch);
  const submit = () =>
    close.mutate(
      {
        missionId: mission.id,
        outcome,
        saveToWiki: wiki,
        ...(outcome === "canceled" && hasBranch ? { deleteBranch: branch === "delete" } : {}),
      },
      {
        onSuccess: () => {
          onOpenChange(false);
          toast.show(
            wiki
              ? t(`missions.close.toastWiki.${outcome}`, { name: agent, title: mission.title })
              : t(`missions.close.toast.${outcome}`),
          );
        },
        onError: (error) => toast.show(errorText(t, error), "error"),
      },
    );
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      width={520}
      title={t("missions.close.title")}
      description={t("missions.close.text", {
        title: mission.title,
        done: mission.plan.done,
        total: mission.plan.total,
      })}
      closeLabel={t("common.cancel")}
    >
      <Locked when={close.isPending}>
        <DialogBody>
          <RadioGroup
            value={outcome}
            onValueChange={setOutcome}
            aria-label={t("missions.close.outcome")}
            style={{ display: "grid", gap: 8 }}
          >
            <RadioCard
              value="done"
              id="mission-close-done"
              checked={outcome === "done"}
              title={t("missions.close.done")}
              description={t("missions.close.doneText")}
            />
            <RadioCard
              value="canceled"
              id="mission-close-canceled"
              checked={outcome === "canceled"}
              title={t("missions.close.canceled")}
              description={t("missions.close.canceledText")}
            />
          </RadioGroup>
          {outcome === "canceled" && hasBranch && (
            <RadioGroup
              value={branch}
              onValueChange={setBranch}
              aria-label={t("missions.close.branch")}
              style={{ display: "grid", gap: 8 }}
            >
              <RadioCard
                value="keep"
                id="mission-close-keep"
                checked={branch === "keep"}
                title={t("missions.close.keepBranch")}
                description={t("missions.close.keepBranchText", { branch: mission.branch })}
              />
              <RadioCard
                value="delete"
                id="mission-close-delete"
                checked={branch === "delete"}
                title={t("missions.close.deleteBranch")}
                description={t("missions.close.deleteBranchText", { branch: mission.branch })}
              />
            </RadioGroup>
          )}
          <div className="mi-optrow">
            <div>
              <label htmlFor={wikiId}>{t("missions.close.wiki")}</label>
              <small>{t("missions.close.wikiText", { name: agent, title: mission.title })}</small>
            </div>
            <Switch id={wikiId} checked={wiki} onCheckedChange={setWiki} />
          </div>
          {mission.runningTasks > 0 && (
            <div className="mi-notes ac-iconline">
              <Icon name="stop" size={14} />
              <span>
                {names
                  ? t("missions.close.running", {
                      count: mission.runningTasks,
                      computer: computerNameOf(t, org.name, mission.machine?.name ?? "", isPersonal(org)),
                    })
                  : t("missions.close.runningNoComputer", { count: mission.runningTasks })}
              </span>
            </div>
          )}
        </DialogBody>
      </Locked>
      <DialogFooter>
        <Button onClick={() => onOpenChange(false)}>{t("common.cancel")}</Button>
        <Button variant="primary" loading={close.isPending} onClick={submit}>
          {outcome === "done" ? t("missions.close.confirmDone") : t("missions.close.confirmCanceled")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

// ── Compartilhar ──────────────────────────────────────────────────────────────

export function ShareMissionDialog({
  mission,
  open,
  onOpenChange,
}: {
  mission: Mission;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const dir = useDirectory(org.id);
  const toast = useToast();
  const people = useMissionParticipants(org.id, mission.id, open);
  const [q, setQ] = useState("");
  const [role, setRole] = useState<MissionParticipantRole>("decide");
  const [handing, setHanding] = useState<{ userId: string; name: string } | null>(null);
  const [lend, setLend] = useState(true);
  const [busy, setBusy] = useState(false);
  const lendId = useId();
  const executor = executorName(mission.executor, dir.agentById.get(mission.agentId)?.name ?? "", mission.ai);
  const list = people.data;
  const taken = new Set([list?.owner?.userId, ...(list?.participants ?? []).map((p) => p.userId)].filter(Boolean));
  const query = q.trim().toLowerCase();
  const matches = useMemo(
    () =>
      query
        ? dir.members
            .filter((m) => !taken.has(m.userId))
            .filter((m) => `${m.name} ${m.handle} ${m.email}`.toLowerCase().includes(query))
            .slice(0, 6)
        : [],
    [dir.members, query, taken],
  );
  const manage = mission.canManage;
  const run = async (work: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    let out: unknown;
    let ok = false;
    try {
      out = await work();
      ok = true;
    } catch (error) {
      toast.show(errorText(t, error), "error");
    }
    setBusy(false);
    if (!ok) return;
    if (out && typeof out === "object" && "owner" in out) {
      qc.setQueryData(keys.missionPart(org.id, mission.id, "participants"), out);
    }
    refreshMission(qc, org.id, mission.id, ["participants"]);
    if (done) toast.show(done);
  };
  const roleOptions = [
    { value: "decide" as const, label: t("missions.share.decide") },
    { value: "comment" as const, label: t("missions.share.comment") },
  ];
  const handOver = async () => {
    const target = handing;
    if (!target) return;
    setBusy(true);
    const body = {
      userId: target.userId,
      ...(mission.machine ? { lendMachine: lend } : {}),
    };
    let out: Awaited<ReturnType<typeof api.missions.transfer>> | null = null;
    try {
      out = await api.missions.transfer(org.id, mission.id, body);
    } catch (error) {
      toast.show(errorText(t, error), "error");
    }
    setBusy(false);
    if (!out) return;
    cacheMission(qc, org.id, out);
    refreshMission(qc, org.id, mission.id);
    setHanding(null);
    onOpenChange(false);
    toast.show(
      out.code === "mission.needs_computer"
        ? t("missions.share.handedNeedsComputer", { name: target.name })
        : t("missions.share.handed", { name: target.name }),
    );
  };
  return (
    <>
      <Dialog
        open={open && !handing}
        onOpenChange={onOpenChange}
        title={t("missions.share.title")}
        description={t("missions.share.text")}
        closeLabel={t("common.close")}
        width={520}
      >
        <Locked when={busy}>
          <DialogBody>
            {manage && (
              <>
                <Toolbar
                  size="sm"
                  search={
                    <SearchField
                      size="sm"
                      value={q}
                      onChange={(e) => setQ(e.target.value)}
                      placeholder={t("missions.share.search")}
                      aria-label={t("missions.share.search")}
                      onClear={() => setQ("")}
                      clearLabel={t("filters.clearSearch")}
                    />
                  }
                >
                  <Segmented
                    size="sm"
                    label={t("missions.share.newRole")}
                    value={role}
                    onValueChange={setRole}
                    options={roleOptions}
                  />
                </Toolbar>
                {matches.length > 0 && (
                  <ul className="mi-people" style={{ marginTop: 8 }}>
                    {matches.map((m) => (
                      <li key={m.userId} className="mi-person">
                        <ActorAvatar actor={{ type: "person", id: m.userId }} name={m.name} size="sm" />
                        <span className="mi-person__name">{m.name}</span>
                        <Button
                          size="sm"
                          icon="plus"
                          onClick={() =>
                            void run(
                              () => api.missions.setParticipant(org.id, mission.id, m.userId, role),
                              t("missions.share.added", { name: m.name }),
                            ).then(() => setQ(""))
                          }
                        >
                          {t("missions.share.add")}
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
                {query && matches.length === 0 && <p className="mi-hint">{t("missions.share.noMatch")}</p>}
              </>
            )}
            {mission.canAct && <JoinRequests mission={mission} enabled={open} />}
            <GroupHeading level={3} title={t("missions.share.who")} />
            <ul className="mi-people">
              {list?.owner && (
                <li className="mi-person">
                  <ActorAvatar actor={{ type: "person", id: list.owner.userId }} name={list.owner.name} size="sm" />
                  <span className="mi-person__name">
                    {list.owner.name}
                    {list.owner.userId === me.user.id && <small> · {t("missions.share.you")}</small>}
                  </span>
                  <span className="mi-hint">{t("missions.share.owner")}</span>
                </li>
              )}
              {(list?.participants ?? []).map((p) => (
                <li key={p.userId} className="mi-person">
                  <ActorAvatar actor={{ type: "person", id: p.userId }} name={p.name} size="sm" />
                  <span className="mi-person__name">
                    {p.name}
                    {p.userId === me.user.id && <small> · {t("missions.share.you")}</small>}
                  </span>
                  {manage ? (
                    <>
                      <div style={{ width: 150 }}>
                        <Select
                          size="sm"
                          aria-label={t("missions.share.roleOf", { name: p.name })}
                          value={p.role}
                          onValueChange={(v) =>
                            void run(() => api.missions.setParticipant(org.id, mission.id, p.userId, v, true))
                          }
                          options={roleOptions}
                        />
                      </div>
                      <Menu
                        align="end"
                        label={t("missions.share.more", { name: p.name })}
                        trigger={
                          <Button
                            size="sm"
                            variant="ghost"
                            iconOnly
                            icon="more"
                            aria-label={t("missions.share.more", { name: p.name })}
                          />
                        }
                      >
                        {mission.role === "owner" && (
                          <MenuItem icon="arrowRight" onSelect={() => setHanding({ userId: p.userId, name: p.name })}>
                            {t("missions.share.handOver")}
                          </MenuItem>
                        )}
                        {mission.role === "owner" && <MenuSeparator />}
                        <MenuItem
                          icon="trash"
                          onSelect={() =>
                            void run(
                              () => api.missions.removeParticipant(org.id, mission.id, p.userId),
                              t("missions.share.removed", { name: p.name }),
                            )
                          }
                        >
                          {t("missions.share.remove")}
                        </MenuItem>
                      </Menu>
                    </>
                  ) : (
                    <span className="mi-hint">{t(`missions.share.${p.role}`)}</span>
                  )}
                </li>
              ))}
            </ul>
            {list && list.participants.length === 0 && <p className="mi-hint">{t("missions.share.onlyOwner")}</p>}
            <div className="mi-notes ac-iconline">
              <Icon name="lock" size={14} />
              <span>{t("missions.share.seeing")}</span>
            </div>
          </DialogBody>
        </Locked>
        <DialogFooter>
          <Button variant="primary" onClick={() => onOpenChange(false)}>
            {t("missions.share.done")}
          </Button>
        </DialogFooter>
      </Dialog>
      <Dialog
        open={Boolean(handing)}
        onOpenChange={(o) => !o && setHanding(null)}
        width={480}
        title={t("missions.share.handTitle", { name: handing?.name ?? "" })}
        description={t("missions.share.handText", {
          executor,
          context: agentGrammar(executor).context,
          name: handing?.name ?? "",
        })}
        closeLabel={t("common.cancel")}
      >
        <Locked when={busy}>
          <DialogBody>
            {mission.machine && (
              <div className="mi-optrow">
                <div>
                  <label htmlFor={lendId}>
                    {t("missions.share.lend", {
                      computer: computerNameOf(t, org.name, mission.machine.name, isPersonal(org)),
                    })}
                  </label>
                  <small>{t("missions.share.lendText", { name: handing?.name ?? "" })}</small>
                </div>
                <Switch id={lendId} checked={lend} onCheckedChange={setLend} />
              </div>
            )}
            <div className="mi-notes ac-iconline">
              <Icon name="info" size={14} />
              <span>{t("missions.share.handNote")}</span>
            </div>
          </DialogBody>
        </Locked>
        <DialogFooter>
          <Button onClick={() => setHanding(null)}>{t("common.cancel")}</Button>
          <Button variant="primary" loading={busy} onClick={() => void handOver()}>
            {t("missions.share.handConfirm", { name: handing?.name ?? "" })}
          </Button>
        </DialogFooter>
      </Dialog>
    </>
  );
}

/** Requests to join, for the owner and those who decide: Aceitar (with a role) or Recusar. */
function JoinRequests({ mission, enabled }: { mission: Mission; enabled: boolean }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const requests = useMissionJoinRequests(org.id, mission.id, enabled && mission.pending.joinRequests > 0);
  const decide = useDecideJoin(org.id, mission.id);
  const [roles, setRoles] = useState<Record<string, MissionParticipantRole>>({});
  const list = (requests.data ?? []).filter((r) => r.status === "pending");
  if (list.length === 0) return null;
  const roleOptions = [
    { value: "decide" as const, label: t("missions.share.decide") },
    { value: "comment" as const, label: t("missions.share.comment") },
  ];
  const answer = (userId: string, name: string, outcome: "accept" | "decline") =>
    decide.mutate(
      { userId, outcome, role: roles[userId] ?? "comment" },
      {
        onSuccess: () =>
          toast.show(
            outcome === "accept" ? t("missions.join.accepted", { name }) : t("missions.join.declined", { name }),
          ),
        onError: (error) => toast.show(errorText(t, error), "error"),
      },
    );
  return (
    <>
      <GroupHeading level={3} title={t("missions.join.title", { count: list.length })} />
      <ul className="mi-people">
        {list.map((r) => (
          <li key={r.id} className="mi-person">
            <ActorAvatar actor={{ type: "person", id: r.userId }} name={r.name} size="sm" />
            <span className="mi-person__name">{r.name}</span>
            <span className="mi-person__actions">
              <div style={{ width: 150 }}>
                <Locked when={decide.isPending}>
                  <Select
                    size="sm"
                    aria-label={t("missions.join.roleOf", { name: r.name })}
                    value={roles[r.userId] ?? "comment"}
                    onValueChange={(v) => setRoles((prev) => ({ ...prev, [r.userId]: v }))}
                    options={roleOptions}
                  />
                </Locked>
              </div>
              <Button
                size="sm"
                variant="primary"
                disabled={decide.isPending}
                onClick={() => answer(r.userId, r.name, "accept")}
              >
                {t("missions.join.accept")}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={decide.isPending}
                onClick={() => answer(r.userId, r.name, "decline")}
              >
                {t("missions.join.decline")}
              </Button>
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}
