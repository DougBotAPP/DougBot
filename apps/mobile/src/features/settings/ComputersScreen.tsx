import type { Agent, OrgSummary } from "@dougbot/client";
import {
  useAgents,
  useAssignComputerBatch,
  useAuthConfig,
  useComputerSetup,
  useHostComputer,
  useHostComputerOn,
  useMachines,
  useSetComputerTarget,
  useSetComputerTargets,
} from "@dougbot/client";
import {
  type AgentComputerPick,
  agentComputerPick,
  type BulkComputerChoice,
  batchStillValid,
  bulkComputerPlan,
  type ComputerBatch,
  computerBatches,
  computerEdition,
  NO_COMPUTER,
  type NoComputer,
  setupView,
} from "@dougbot/client/lib/computer";
import { errorText } from "@dougbot/client/lib/errors";
import { computerState, machineTitle } from "@dougbot/client/lib/machines";
import { can } from "@dougbot/client/lib/permissions";
import { isRightHand } from "@dougbot/client/lib/right-hand";
import { helpUrl } from "@dougbot/client/lib/server";
import { modeKey } from "@dougbot/client/lib/workspace-mode";
import type { TFunction } from "i18next";
import { memo, useMemo, useRef } from "react";
import { Trans, useTranslation } from "react-i18next";
import { ActivityIndicator, StyleSheet } from "react-native";
import { ComputerPortrait } from "@/computer/ComputerPortrait";
import { openLink } from "@/lib/open-link";
import { useOrg } from "@/providers/org";
import { GroupedFooter, GroupedHeader, GroupedList, GroupedRow, Text, useToast } from "@/ui";
import { router } from "@/ui/navigation";
import { computerIcon } from "../outages/logic";
import { AgentFace } from "../shared/Face";
import { useColors, useMeId } from "../shared/hooks";
import { pickOne } from "../shared/PickerSheet";
import { goBack, successHaptic } from "../shared/parts";
import { noComputerKey } from "./logic";
import { confirmAction, Gap, SettingsPage } from "./parts";

/**
 * What "no computer" stands for, by name: the workspace's own computer on its way reads in its mode's words (a
 * personal one's: its person's agents', ADR 0159), else plainly none.
 */
function noComputerName(t: TFunction, org: OrgSummary | null, choice: NoComputer) {
  const key = noComputerKey(choice);
  return t(choice === "workspace" ? modeKey(org, key) : key, { org: org?.name ?? "" });
}

/** A choice's name in "Qual computador cada agente usa": a computer by its name, or what "no computer" stands for. */
function choiceName(t: TFunction, org: OrgSummary | null, pick: AgentComputerPick, id: string) {
  if (id === NO_COMPUTER) return noComputerName(t, org, pick.noComputer ?? "none");
  const m = pick.choices.find((x) => x.id === id);
  return m ? machineTitle(m, t("machines.host.label")) : "";
}

/**
 * This server's computer (`HOST_COMPUTER_TOKEN`) when it isn't in the devices list: an admin who stopped it here can
 * use it again; with none, admins read how to make it one, but only while sign-up is closed.
 */
export function HostComputerOff() {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const { orgId, org } = useOrg();
  const admin = can(org, "configure");
  const machines = useMachines(orgId);
  const host = useHostComputer(orgId);
  const auth = useAuthConfig();
  const turnOn = useHostComputerOn(orgId);
  const label = t("machines.host.label");
  const m = machines.data?.find((x) => x.kind === "host");
  const off = host.data?.on === false;
  const missing = host.isSuccess && host.data === null && admin && auth.data?.signupOpen === false;
  if (m || (!off && !missing)) return null;
  return (
    <>
      <GroupedHeader>{label}</GroupedHeader>
      {off ? (
        <GroupedList>
          <GroupedRow
            leading={<ComputerPortrait kind="linux" state="offline" />}
            label={label}
            sub={t("machines.host.offText")}
            subLines={2}
            media
          />
          {admin ? (
            <GroupedRow
              icon="play"
              label={t("machines.host.use")}
              labelLines={2}
              disabled={turnOn.isPending}
              onPress={() =>
                turnOn.mutate(undefined, {
                  onSuccess: () => {
                    successHaptic();
                    toast({ title: t("machines.host.used"), icon: "check" });
                  },
                  onError: (err) => toast({ title: errorText(t, err), icon: "x" }),
                })
              }
            />
          ) : null}
        </GroupedList>
      ) : (
        <GroupedFooter>
          <Trans
            i18nKey="computers.hostMissing"
            components={{
              guide: (
                <Text
                  variant="footnote"
                  accessibilityRole="link"
                  style={styles.link}
                  onPress={() => openLink(helpUrl("install-on-a-server", i18n.language, "computers"))}
                />
              ),
            }}
          />
        </GroupedFooter>
      )}
    </>
  );
}

/**
 * "Qual computador cada agente usa": each agent and its computer. Who manages the agent (the server's `canManage`)
 * picks any; its owner, the ones they connected (the server checks again); a row anyone else can't change only says it.
 */
export function AgentComputers() {
  const { t } = useTranslation();
  const c = useColors();
  const { orgId, org } = useOrg();
  const meId = useMeId();
  const agents = useAgents(orgId);
  const machines = useMachines(orgId);
  const setupQ = useComputerSetup(orgId);
  const setup = useMemo(() => setupView(setupQ.data, setupQ.dataUpdatedAt), [setupQ.data, setupQ.dataUpdatedAt]);
  const edition = useMemo(() => computerEdition(setupQ.data), [setupQ.data]);
  const administrator = can(org, "administrator");
  const list = useMemo(() => (agents.data ?? []).filter((agent) => !isRightHand(agent)), [agents.data]);
  const rows = useMemo(
    () =>
      list.map((agent) => ({
        agent,
        pick: agentComputerPick({
          agent,
          meId,
          administrator,
          edition,
          machines: machines.data ?? [],
          setup,
        }),
      })),
    [list, meId, administrator, edition, machines.data, setup],
  );
  const batches = useMemo(() => computerBatches(rows), [rows]);
  const hasMixedBatch = useMemo(
    () =>
      batches.some((batch) => batch.agents.some((agent) => agent.from) && batch.agents.some((agent) => !agent.from)),
    [batches],
  );
  const save = useAssignComputerBatch(orgId, batches);
  const latest = useRef({ orgId, batches });
  latest.current = { orgId, batches };
  const toast = useToast();
  const assign = async (options: ComputerBatch[]) => {
    const host = t("machines.host.label");
    const id =
      options.length === 1
        ? options[0]?.machine.id
        : await pickOne({
            title: t("computers.batch.target"),
            options: options.map(({ machine }) => ({
              key: machine.id,
              label: machineTitle(machine, host),
              sub: t(`computers.agents.state.${computerState(machine)}`),
              leading: { kind: "icon" as const, name: computerIcon(machine.os) },
            })),
          });
    const batch = options.find(({ machine }) => machine.id === id);
    if (!batch) return;
    const computer = machineTitle(batch.machine, host);
    confirmAction({
      title: t("computers.batch.all"),
      text: [
        t("computers.batch.summary", { computer, count: batch.agents.length }),
        batch.agents.map((agent) => agent.name).join(", "),
        batch.agents.some((agent) => agent.from) ? t("computers.batch.warning") : "",
      ]
        .filter(Boolean)
        .join("\n"),
      action: t("computers.agents.assign"),
      cancel: t("common.cancel"),
      destructive: false,
      onConfirm: () => {
        const current = latest.current.batches.find((option) => option.machine.id === id);
        if (orgId !== latest.current.orgId || !batchStillValid(batch, current)) {
          toast({ title: t("computers.batch.changed"), icon: "x" });
          return;
        }
        save.mutate(batch, {
          onSuccess: (failed) => {
            if (!failed.length) toast({ title: t("computers.batch.done", { computer }), icon: "check" });
          },
          onError: (error) => toast({ title: errorText(t, error), icon: "x" }),
        });
      },
    });
  };
  const local = edition === "selfhost";
  return (
    <>
      <GroupedHeader>{t("computers.agents.title")}</GroupedHeader>
      {agents.isLoading || machines.isLoading ? (
        <ActivityIndicator color={c.muted} style={styles.loading} />
      ) : list.length === 0 ? (
        <GroupedFooter>
          {agents.data?.[0]
            ? t("computers.agents.rightHand", { name: agents.data[0].name })
            : t("computers.agents.empty")}
        </GroupedFooter>
      ) : (
        <GroupedList>
          {batches.length > 0 && (
            <GroupedRow
              icon="laptop"
              label={t("computers.batch.all")}
              labelLines={2}
              value={save.progress ?? undefined}
              chevron={!save.isPending}
              disabled={save.isPending}
              onPress={() => (local ? router.push("/settings/computers/all") : void assign(batches))}
            />
          )}
          {hasMixedBatch && (
            <GroupedRow
              icon="agent"
              label={t("computers.batch.unassigned")}
              labelLines={2}
              chevron
              disabled={save.isPending}
              onPress={() =>
                void assign(
                  batches
                    .map((batch) => ({ ...batch, agents: batch.agents.filter((agent) => !agent.from) }))
                    .filter((batch) => batch.agents.length),
                )
              }
            />
          )}
          {save.retryBatch && (
            <GroupedRow
              label={t("common.retry")}
              sub={t("computers.batch.failed", { names: save.retryBatch.agents.map((agent) => agent.name).join(", ") })}
              subLines={0}
              chevron
              onPress={() => save.retryBatch && void assign([save.retryBatch])}
            />
          )}
          {rows.map(({ agent: a, pick }) => (
            <AgentComputerRow key={a.id} agent={a} pick={pick} org={org ?? null} disabled={save.isPending} />
          ))}
        </GroupedList>
      )}
    </>
  );
}

const AgentComputerRow = memo(function AgentComputerRow({
  agent: a,
  pick,
  org,
  disabled,
}: {
  agent: Agent;
  pick: AgentComputerPick;
  org: OrgSummary | null;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  return (
    <GroupedRow
      leading={<AgentFace agentId={a.id} size={30} live={false} />}
      label={a.name}
      value={choiceName(t, org, pick, pick.value)}
      disabled={disabled}
      chevron={pick.canPick}
      {...(pick.canPick
        ? {
            onPress: () => router.push({ pathname: "/settings/computers/agent", params: { agentId: a.id } }),
          }
        : {})}
    />
  );
});

/**
 * "Computador de Dev", pushed from "Qual computador cada agente usa": the computers this person may pick for the
 * agent (online, paused or offline under each), and "no computer" where it means something; a pick saves and goes
 * back with a toast.
 */
export function AgentComputerScreen({ agentId }: { agentId: string }) {
  const { t } = useTranslation();
  const c = useColors();
  const toast = useToast();
  const { orgId, org } = useOrg();
  const meId = useMeId();
  const agents = useAgents(orgId);
  const machines = useMachines(orgId);
  const setupQ = useComputerSetup(orgId);
  const setup = setupView(setupQ.data, setupQ.dataUpdatedAt);
  const setTarget = useSetComputerTarget(orgId);
  const agent = agents.data?.find((a) => a.id === agentId);
  if (!agent) {
    return (
      <SettingsPage title={t("computers.agents.title")}>
        {agents.isLoading ? <ActivityIndicator color={c.muted} style={styles.loading} /> : null}
      </SettingsPage>
    );
  }
  const pick = agentComputerPick({
    agent,
    meId,
    administrator: can(org, "administrator"),
    edition: computerEdition(setupQ.data),
    machines: machines.data ?? [],
    setup,
  });
  const save = (id: string) => {
    setTarget.mutate(
      { agentId, machineId: id === NO_COMPUTER ? null : id },
      {
        onSuccess: () => {
          successHaptic();
          toast({
            title: t("computers.agents.saved", { name: agent.name, computer: choiceName(t, org, pick, id) }),
            icon: "check",
          });
          goBack();
        },
        onError: (err) => toast({ title: errorText(t, err), icon: "x" }),
      },
    );
  };
  const choose = (id: string) => {
    if (id === pick.value) return goBack();
    if (pick.value === NO_COMPUTER) return save(id);
    confirmAction({
      title: t("computers.agents.confirm", { name: agent.name, computer: choiceName(t, org, pick, id) }),
      text: t("computers.agents.moveHint", { computer: choiceName(t, org, pick, pick.value) }),
      action: t("computers.agents.move"),
      cancel: t("common.cancel"),
      destructive: false,
      onConfirm: () => save(id),
    });
  };
  return (
    <SettingsPage title={t("computers.agents.pick", { name: agent.name })}>
      <Gap />
      <GroupedList>
        {pick.noComputer ? (
          <GroupedRow
            icon={pick.noComputer === "workspace" ? computerIcon("other") : "circle"}
            label={noComputerName(t, org, pick.noComputer)}
            sub={pick.noComputer === "workspace" && setup ? t(setup.chipKey) : t("computer.target.noneText")}
            checked={pick.value === NO_COMPUTER}
            disabled={setTarget.isPending || !pick.canPick}
            onPress={() => choose(NO_COMPUTER)}
          />
        ) : null}
        {pick.choices.map((m) => (
          <GroupedRow
            key={m.id}
            icon={computerIcon(m.os)}
            label={machineTitle(m, t("machines.host.label"))}
            sub={t(`computers.agents.state.${computerState(m)}`)}
            checked={pick.value === m.id}
            disabled={setTarget.isPending || !pick.canPick}
            onPress={() => choose(m.id)}
          />
        ))}
      </GroupedList>
    </SettingsPage>
  );
}

/**
 * "Aplicar a todos", pushed from "Qual computador cada agente usa": assigns every eligible agent to the picked
 * computer in one request, then goes back with a toast.
 */
export function AllAgentsComputerScreen() {
  const { t } = useTranslation();
  const c = useColors();
  const toast = useToast();
  const { orgId, org } = useOrg();
  const meId = useMeId();
  const agents = useAgents(orgId);
  const machines = useMachines(orgId);
  const setupQ = useComputerSetup(orgId);
  const setup = setupView(setupQ.data, setupQ.dataUpdatedAt);
  const setTargets = useSetComputerTargets(orgId);
  const host = t("machines.host.label");
  const bulk = bulkComputerPlan({
    agents: agents.data ?? [],
    meId,
    admin: can(org, "configure"),
    machines: machines.data ?? [],
    setup,
  });
  const choose = (choice: BulkComputerChoice) => {
    const computer = machineTitle(choice.machine, host);
    if (choice.toMoveIds.length === 0) {
      goBack();
      return;
    }
    setTargets.mutate(
      { machineId: choice.machine.id, agentIds: choice.toMoveIds },
      {
        onSuccess: ({ updated }) => {
          successHaptic();
          toast({
            title:
              updated.length > 0
                ? t("computers.agents.savedAll", { count: updated.length, computer })
                : t("computers.agents.allAlready", { computer }),
            icon: "check",
          });
          goBack();
        },
        onError: (err) => toast({ title: errorText(t, err), icon: "x" }),
      },
    );
  };
  return (
    <SettingsPage title={t("computers.agents.all")}>
      <Gap />
      {agents.isLoading || machines.isLoading ? (
        <ActivityIndicator color={c.muted} style={styles.loading} />
      ) : (
        <GroupedList>
          {bulk.choices.map((choice) => (
            <GroupedRow
              key={choice.machine.id}
              icon={computerIcon(choice.machine.os)}
              label={machineTitle(choice.machine, host)}
              sub={t(`computers.agents.state.${computerState(choice.machine)}`)}
              checked={choice.toMoveIds.length === 0}
              disabled={setTargets.isPending}
              onPress={() => choose(choice)}
            />
          ))}
        </GroupedList>
      )}
    </SettingsPage>
  );
}

const styles = StyleSheet.create({
  loading: { marginVertical: 16 },
  link: { textDecorationLine: "underline" },
});
