import type { Agent, ComputerTarget } from "@dougbot/client";
import {
  useAgents,
  useComputer,
  useComputerSetup,
  useMachines,
  useSetComputerTarget,
  useSetComputerTargets,
} from "@dougbot/client";
import {
  type AgentComputerPick,
  agentComputerPick,
  bulkComputerPlan,
  canChooseAgentComputer,
  computerBatches,
  NO_COMPUTER,
  type NoComputer,
  noComputerChoice,
  type SetupView,
  setupPending,
  setupPortrait,
  setupView,
  WORKSPACE_COMPUTER_KIND,
} from "@dougbot/client/lib/computer";
import { errorText } from "@dougbot/client/lib/errors";
import { agentGrammar } from "@dougbot/client/lib/grammar";
import { computerKind, computerState, folderName, foldersOfAgent, machineTitle } from "@dougbot/client/lib/machines";
import { can } from "@dougbot/client/lib/permissions";
import { isRightHand } from "@dougbot/client/lib/right-hand";
import { modeKey } from "@dougbot/client/lib/workspace-mode";
import {
  Button,
  Card,
  CardHeader,
  ComputerIcon,
  ComputerPortrait,
  Dialog,
  DialogFooter,
  Icon,
  InfoHint,
  List,
  Menu,
  MenuItem,
  Select,
  type SelectOption,
} from "@dougbot/ui";
import { type ReactNode, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { BulkComputer } from "@/components/computer/BulkComputer";
import { ErrorState, LoadingLine } from "@/components/Loading";
import { MachineChip } from "@/components/machine-bits";
import { useOrg } from "@/components/org-context";
import { ReconnectThisMacButton, useIsThisMac } from "@/components/ThisMac";
import { SetupProgress, useComputerEdition } from "@/components/WorkspaceComputer";
import { useToast } from "@/lib/toast";

/**
 * "Servidor do escritório · Online": a connected computer, turned on by whoever connected it, or the workspace's
 * own; who runs it is its name's ⓘ, and only being offline says more.
 */
function MachineTargetView({ target }: { target: Extract<ComputerTarget, { kind: "machine" }> }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  // In agentes for Mac, offline on this very Mac: reconnect from here (ADR 0036).
  const here = useIsThisMac(org.id, target.machineId);
  // The workspace's own computer: nobody connected it, nobody turns it on or off.
  const managed = useMachines(org.id).data?.find((m) => m.id === target.machineId)?.kind === "managed";
  return (
    <span className="stack-4" style={{ gap: 4 }}>
      <span className="row" style={{ gap: 8, alignItems: "center" }}>
        <span className="ac-hintline">
          <span className="computer-machine__name">{target.name}</span>
          <InfoHint name={t("common.about", { label: target.name })}>
            {managed ? t("computerSetup.managedHint") : t("computer.machineHint")}
          </InfoHint>
        </span>
        <MachineChip online={target.online} />
      </span>
      {!managed && !target.online && (
        <span className="small muted">{here ? t("machines.thisMac.offline") : t("computer.machineOffline")}</span>
      )}
      {!target.online && here && (
        <span>
          <ReconnectThisMacButton orgId={org.id} />
        </span>
      )}
    </span>
  );
}

export { NO_COMPUTER };

/**
 * The pickers' "no computer" option (`NO_COMPUTER`, `machineId` null) as it reads here (`noComputerChoice`): the
 * workspace's own computer on its way, or no computer at all.
 */
export function useNoComputer() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const setupQ = useComputerSetup(org.id);
  const setup = setupView(setupQ.data, setupQ.dataUpdatedAt);
  return {
    setup,
    /** The workspace's own computer is on its way: "no computer" stands for it, so its row isn't offered apart. */
    pending: setupPending(setup),
    /** `current`: the agent has no computer now (the option shows for it even when not offered). */
    choice: (current: boolean) => noComputerChoice(setup, current),
    label: (choice: NoComputer) =>
      choice === "workspace" ? t(modeKey(org, "computerSetup.title"), { org: org.name }) : t("computer.target.none"),
  };
}

/** The "no computer" option's line icon: the workspace's own computer, or none. */
export function NoComputerIcon({ choice }: { choice: NoComputer }) {
  if (choice === "none") return <Icon name="dash" size={16} />;
  return <ComputerIcon kind={WORKSPACE_COMPUTER_KIND} size={16} />;
}

/** The connected computer the agent uses, as its portrait: its kind and pause from the computers list. */
function TargetPortrait({ target }: { target: Extract<ComputerTarget, { kind: "machine" }> }) {
  const { org } = useOrg();
  const machines = useMachines(org.id);
  const m = machines.data?.find((x) => x.id === target.machineId);
  return (
    <ComputerPortrait
      className="agp-pc__logo"
      kind={computerKind(m?.os)}
      state={m ? computerState(m) : target.online ? "online" : "offline"}
    />
  );
}

/** The workspace's own computer on its way, for an agent that gets it once it's ready. */
function WaitingForComputer({ view, title }: { view: SetupView; title: string }) {
  return (
    <span className="stack-4" style={{ gap: 6 }}>
      <span className="computer-machine__name">{title}</span>
      <SetupProgress view={view} />
    </span>
  );
}

/**
 * Configurações › Computador: the computer the agent uses (a connected one, the workspace's own on its way, or
 * none) and the folders it may use there.
 */
export function AgentComputerPanel({ agent, machineNote }: { agent: Agent; machineNote?: ReactNode }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const pc = useComputer(org.id, agent.id);
  const noComputer = useNoComputer();
  if (pc.isLoading) return <LoadingLine width={240} />;
  if (pc.isError || !pc.data) return <p className="small muted">{t("agentPage.computer.unavailable")}</p>;
  const target = pc.data.target;
  const choice = target.kind === "machine" ? null : noComputer.choice(true);
  // No computer yet where the workspace's own is on its way: that one is the agent's (its first hello gives it).
  const waiting = choice === "workspace" ? noComputer.setup : null;
  return (
    <div className="agp-pc">
      <div className="agp-pc__now">
        {waiting ? (
          <ComputerPortrait
            className="agp-pc__logo"
            kind={WORKSPACE_COMPUTER_KIND}
            state={setupPortrait(waiting, false)}
          />
        ) : target.kind === "machine" ? (
          <TargetPortrait target={target} />
        ) : null}
        <span className="agp-pc__text">
          {waiting ? (
            <WaitingForComputer view={waiting} title={noComputer.label("workspace")} />
          ) : target.kind === "machine" ? (
            <MachineTargetView target={target} />
          ) : (
            <span className="stack-4" style={{ gap: 4 }}>
              <span className="computer-machine__name">{t("computer.target.none")}</span>
              <span className="small muted">{t("computer.target.noneText")}</span>
            </span>
          )}
        </span>
      </div>
      {machineNote && (
        <div className="stack-4" style={{ gap: 6 }}>
          {machineNote}
        </div>
      )}
      {target.kind === "machine" && <AgentMachineFolders agent={agent} machineId={target.machineId} />}
    </div>
  );
}

/**
 * "Pastas no computador": the folders of
 * its computer this agent may use beyond its own, as the machine reported them.
 * Read-only here: granting happens on the computer.
 */
function AgentMachineFolders({ agent, machineId }: { agent: Agent; machineId: string }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const machines = useMachines(org.id);
  const m = machines.data?.find((x) => x.id === machineId);
  if (!m) return null;
  const folders = foldersOfAgent(m.access, agent.id);
  const g = agentGrammar(agent.name);
  return (
    <div className="stack-4" style={{ gap: 6 }} data-agent-folders>
      <span className="ac-hintline">
        <span className="newag__label">{t("agentPage.computer.folders")}</span>
        {/* The workspace's own computer: nobody here allows more on it. */}
        {m.kind !== "managed" && (
          <InfoHint name={t("common.about", { label: t("agentPage.computer.folders") })}>
            {t("agentPage.computer.foldersHint")}
          </InfoHint>
        )}
      </span>
      {!m.access ? (
        <span className="small muted">
          {m.canManage
            ? t("agentPage.computer.foldersUnknown", { machine: m.name })
            : t("agentPage.computer.foldersHidden", { machine: m.name })}
        </span>
      ) : folders.length === 0 ? (
        <span className="small muted">{t("agentPage.computer.foldersOwn", g)}</span>
      ) : (
        <>
          <span className="small muted">{t("agentPage.computer.foldersMore", g)}</span>
          <ul className="agent-folders">
            {folders.map((f) => (
              <li key={f.path}>
                <Icon name="drive" size={14} />
                <span className="machine-folder__name">{folderName(f.path)}</span>
                <code>{f.path}</code>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

export function useAgentComputerChoices(agent: Agent, currentId?: string) {
  const { org, me } = useOrg();
  const edition = useComputerEdition(org.id);
  const machines = useMachines(org.id, canChooseAgentComputer(agent, me.user.id));
  const { setup } = useNoComputer();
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

export function AgentComputersCard() {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const toast = useToast();
  const local = useComputerEdition(org.id) === "selfhost";
  const admin = can(org, "configure");
  const agents = useAgents(org.id);
  const machines = useMachines(org.id);
  const noComputer = useNoComputer();
  const setTargets = useSetComputerTargets(org.id);
  const list = agents.data ?? [];
  const host = t("machines.host.label");
  const bulk = bulkComputerPlan({
    agents: list,
    meId: me.user.id,
    admin,
    machines: machines.data ?? [],
    setup: noComputer.setup,
  });
  return (
    <Card aria-labelledby="sec-agent-computers">
      <CardHeader
        id="sec-agent-computers"
        icon="agent"
        title={t("computers.agents.title")}
        action={
          local && !agents.isLoading && !machines.isLoading && bulk.canMove ? (
            <Menu
              align="end"
              label={t("computers.agents.all")}
              trigger={
                <Button size="sm" loading={setTargets.isPending} disabled={setTargets.isPending}>
                  {t("computers.agents.all")}
                  <Icon name="chevronDown" size={14} />
                </Button>
              }
            >
              {bulk.choices.map((choice) => {
                const label = machineTitle(choice.machine, host);
                const allHere = choice.toMoveIds.length === 0;
                return (
                  <MenuItem
                    key={choice.machine.id}
                    leading={<ComputerIcon kind={computerKind(choice.machine.os)} size={16} />}
                    description={t(`computers.agents.state.${computerState(choice.machine)}`)}
                    current={allHere}
                    disabled={allHere || setTargets.isPending}
                    onSelect={() => {
                      setTargets.mutate(
                        { machineId: choice.machine.id, agentIds: choice.toMoveIds },
                        {
                          onSuccess: ({ updated }) =>
                            toast.show(
                              updated.length > 0
                                ? t("computers.agents.savedAll", { count: updated.length, computer: label })
                                : t("computers.agents.allAlready", { computer: label }),
                            ),
                          onError: (e) => toast.show(errorText(t, e), "error"),
                        },
                      );
                    }}
                  >
                    {label}
                  </MenuItem>
                );
              })}
            </Menu>
          ) : undefined
        }
      />
      <AgentComputerList hideBatch={local} busy={setTargets.isPending} />
    </Card>
  );
}

function AssignAgents({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className="computers-assign">
      <Button
        size="sm"
        icon={open ? "chevronUp" : "agent"}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        {t("computers.agents.choose")}
      </Button>
      <div id={id} hidden={!open}>
        {open && children}
      </div>
    </div>
  );
}

export function AgentComputerList({
  machineId,
  hideBatch,
  busy = false,
}: {
  machineId?: string;
  hideBatch?: boolean;
  busy?: boolean;
}) {
  const { t } = useTranslation();
  const { org, me } = useOrg();
  const agents = useAgents(org.id);
  const machines = useMachines(org.id);
  const edition = useComputerEdition(org.id);
  const noComputer = useNoComputer();
  if (agents.isLoading || machines.isLoading) return <LoadingLine width={240} />;
  if (!agents.data || !machines.data) {
    const failed = !agents.data ? agents : machines;
    return <ErrorState error={failed.error} onRetry={() => void failed.refetch()} />;
  }
  const list = agents.data.filter((agent) => !isRightHand(agent));
  if (!list.length)
    return (
      <p className="small muted">
        {agents.data[0] ? t("computers.agents.rightHand", { name: agents.data[0].name }) : t("computers.agents.empty")}
      </p>
    );
  const rows = list
    .map((agent) => ({
      agent,
      pick: agentComputerPick({
        agent,
        meId: me.user.id,
        administrator: can(org, "administrator"),
        edition,
        machines: machines.data,
        setup: noComputer.setup,
      }),
    }))
    .filter(({ pick }) => !machineId || (pick.canPick && pick.choices.some((machine) => machine.id === machineId)));
  if (!rows.length) return <p className="small muted">{t("computers.agents.unavailable")}</p>;
  const content = (
    <div className="computers-assign">
      {!hideBatch && (
        <BulkComputer
          key={org.id}
          batches={computerBatches(rows, machineId)}
          emptyLabel={noComputer.label(noComputer.choice(true) ?? "none")}
        />
      )}
      <List aria-label={t("computers.agents.title")}>
        {rows.map(({ agent, pick }) => (
          <AgentComputerRow
            busy={busy}
            key={agent.id}
            agent={agent}
            pick={pick}
            machineId={machineId}
            noComputer={noComputer}
          />
        ))}
      </List>
    </div>
  );
  return machineId ? <AssignAgents>{content}</AssignAgents> : content;
}

function AgentComputerRow({
  agent,
  pick,
  machineId,
  noComputer,
  busy,
}: {
  agent: Agent;
  pick: AgentComputerPick;
  machineId?: string;
  noComputer: ReturnType<typeof useNoComputer>;
  busy: boolean;
}) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const setTarget = useSetComputerTarget(org.id);
  const [moving, setMoving] = useState<string | null>(null);
  const { value, noComputer: none, choices, canPick } = pick;
  const iconOf = (id: string) =>
    id === NO_COMPUTER && none ? (
      <NoComputerIcon choice={none} />
    ) : (
      <ComputerIcon kind={computerKind(choices.find((m) => m.id === id)?.os)} size={16} />
    );
  const host = t("machines.host.label");
  const nameOf = (id: string) => {
    const m = choices.find((x) => x.id === id);
    return id === NO_COMPUTER ? noComputer.label(none ?? "none") : m ? machineTitle(m, host) : id;
  };
  const options: SelectOption[] = [
    ...(none
      ? [
          {
            value: NO_COMPUTER,
            label: noComputer.label(none),
            description:
              none === "workspace" && noComputer.setup ? t(noComputer.setup.chipKey) : t("computer.target.noneText"),
          },
        ]
      : []),
    ...choices.map((m) => ({
      value: m.id,
      label: machineTitle(m, host),
      description: t(`computers.agents.state.${computerState(m)}`),
    })),
  ].map((o) => ({ ...o, leading: iconOf(o.value) }));
  const save = (next: string) => {
    setTarget.mutate(
      { agentId: agent.id, machineId: next === NO_COMPUTER ? null : next },
      {
        onSuccess: () => {
          setMoving(null);
          toast.show(t("computers.agents.saved", { name: agent.name, computer: nameOf(next) }));
        },
        onError: (error) => toast.show(errorText(t, error), "error"),
      },
    );
  };
  const choose = (next: string) => {
    if (next === value || !canPick) return;
    if (value !== NO_COMPUTER) setMoving(next);
    else save(next);
  };
  return (
    <div className="ac-list__row computers-agent">
      <span className="ac-iconline computers-agent__main">
        <AgentAvatar agentId={agent.id} size="sm" name={agent.name} />
        <span className="stack-4">
          <span style={{ fontWeight: 600 }}>{agent.name}</span>
          {machineId && <span className="small muted">{nameOf(value)}</span>}
        </span>
      </span>
      {machineId ? (
        machineId === value ? (
          <Icon name="check" />
        ) : (
          <Button
            size="sm"
            disabled={setTarget.isPending}
            loading={setTarget.isPending}
            onClick={() => choose(machineId)}
            aria-label={t("computers.agents.assignName", { name: agent.name, computer: nameOf(machineId) })}
          >
            {t(value === NO_COMPUTER ? "computers.agents.assign" : "computers.agents.move")}
          </Button>
        )
      ) : canPick ? (
        <Select
          size="sm"
          className="computers-agent__pick"
          aria-label={t("computers.agents.pick", { name: agent.name })}
          value={value}
          options={options}
          disabled={busy || setTarget.isPending}
          onValueChange={choose}
          renderValue={(o) => (
            <span className="ac-iconline computers-agent__value">
              {o.leading}
              {o.label}
            </span>
          )}
        />
      ) : (
        <span className="ac-iconline computers-agent__value computers-agent__value--ro">
          {iconOf(value)}
          {nameOf(value)}
        </span>
      )}
      {moving && (
        <Dialog
          open
          onOpenChange={(open) => !open && setMoving(null)}
          title={t("computers.agents.confirm", { name: agent.name, computer: nameOf(moving) })}
          description={t("computers.agents.moveHint", { computer: nameOf(value) })}
          closeLabel={t("common.close")}
        >
          <DialogFooter>
            <Button onClick={() => setMoving(null)} disabled={setTarget.isPending}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="primary"
              loading={setTarget.isPending}
              disabled={setTarget.isPending || !canPick || !options.some((option) => option.value === moving)}
              onClick={() => save(moving)}
            >
              {t("computers.agents.move")}
            </Button>
          </DialogFooter>
        </Dialog>
      )}
    </div>
  );
}
