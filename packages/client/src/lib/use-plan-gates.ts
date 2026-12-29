import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useApi } from "../api/context";
import { useAgentBrain, useAiAccounts, useComputerSetup, useMachines } from "../api/feature-queries";
import { keys } from "../api/keys";
import type {
  AiComputer,
  Edition,
  Machine,
  MachineAccount,
  MachineAccountKind,
  OrgStanding,
  OrgSummary,
} from "../api/types";
import { useAccountDestination } from "./account-assignment";
import { mayConnectPlans } from "./ai-accounts";
import { computerEdition, computerName, setupView } from "./computer";
import { holdText } from "./errors";
import { installableCli, isPaused } from "./machines";
import {
  behindComputer,
  catchUp,
  gateLine,
  kindOf,
  type PlanChoice,
  type PlanGate,
  planGate,
  planGateWithoutAgent,
  planHoldOf,
} from "./no-ai";
import { isPlanId } from "./plans";
import { rowLookup } from "./row-lookup";
import { isPersonal } from "./workspace-mode";

type Standing = OrgStanding | null | undefined;
const computerRow = rowLookup<AiComputer>((c) => c.machineId, "first");
const machineRow = rowLookup<Machine>((m) => m.id, "first");

/** After setup says ready, wait for both reads. A late response belongs only to its original selection. */
function useCatchUp(
  orgId: string,
  agentId: string | undefined,
  machineId: string | null | undefined,
  behind: boolean,
  brainAgain: () => Promise<unknown>,
  accountsAgain: () => Promise<unknown>,
) {
  const scope = useMemo(() => ({ orgId, agentId, machineId }), [orgId, agentId, machineId]);
  const started = useRef<typeof scope | null>(null);
  const [request, setRequest] = useState<{ scope: typeof scope; done: boolean }>();
  useEffect(() => {
    if (!behind || started.current === scope) return;
    started.current = scope;
    setRequest({ scope, done: false });
    void catchUp([brainAgain(), accountsAgain()]).then(() => {
      setRequest((current) => (current?.scope === scope ? { scope, done: true } : current));
    });
  }, [behind, scope, brainAgain, accountsAgain]);
  const current = request?.scope === scope ? request : undefined;
  return { caughtUp: current?.done === true, catching: current ? !current.done : behind };
}

/** The phone also polls setup in onboarding. Web setup gets updates from the workspace. */
export function useAgentPlanGates(
  orgId: string,
  agentId: string | undefined,
  standing: Standing,
  poll: number | false,
  setupPoll: number | false = false,
) {
  const api = useApi();
  const asks = agentId !== undefined;
  const brain = useAgentBrain(orgId, agentId ?? "", asks, poll);
  const ai = useAiAccounts(orgId, asks, poll);
  const machines = useMachines(orgId, asks, poll);
  // Codex reports the computer's own sign-in on a usage read, even before its first turn.
  useEffect(() => {
    if (asks) void api.machines.refreshAccountUsage(orgId).catch(() => undefined);
  }, [api, orgId, asks]);
  const setupQ = useComputerSetup(orgId, true, setupPoll);
  const edition = computerEdition(setupQ.data);
  const setup = setupView(setupQ.data, setupQ.dataUpdatedAt);
  const view = brain.data;
  const machineId = view?.computer?.machineId;
  const row = machineId ? computerRow(ai.data?.computers, machineId) : undefined;
  const live = machineId ? machineRow(machines.data, machineId) : undefined;
  const { refetch: brainAgain } = brain;
  const { refetch: accountsAgain } = ai;
  const { refetch: setupAgain } = setupQ;
  const allowed = asks && !planHoldOf(edition, standing) && (!view || mayConnectPlans(view));
  const refresh = useCatchUp(
    orgId,
    agentId,
    setup?.machineId,
    allowed && behindComputer({ edition, setup, brain: view }),
    brainAgain,
    accountsAgain,
  );
  const catching = allowed && refresh.catching;
  const [waited, setWaited] = useState(false);
  const markWaited = useCallback(() => setWaited(true), []);
  const gateOf = (choice: PlanChoice): PlanGate =>
    catching
      ? { state: "ready" }
      : planGate({
          choice,
          edition,
          setup,
          standing,
          // A coding plan needs the computer's key support. Own sign-ins need its accounts row.
          brain: view && (ai.data || !(isPlanId(choice) || view.ownSignIn)) ? view : undefined,
          computer: row,
          paused: live?.paused !== undefined ? isPaused(live) : undefined,
          caughtUp: refresh.caughtUp,
        });
  // A failed poll with usable data must not interrupt a sign-in.
  const failed = (brain.isError && !view) || (ai.isError && !ai.data) || (setupQ.isError && !setupQ.data);
  const retry = useCallback(() => {
    for (const again of [brainAgain, accountsAgain, setupAgain]) void again();
  }, [brainAgain, accountsAgain, setupAgain]);
  return { gateOf, view, row, machines: machines.data, failed, retry, edition, waited, markWaited, catching };
}

/** A plan for a new agent must use the chosen computer, even if another one is already ready. */
export function useNewAgentPlanGates(
  orgId: string,
  on: boolean,
  standing: Standing,
  fresh: boolean,
  machineId?: string,
  readSetup = true,
) {
  const ai = useAiAccounts(orgId, on);
  const machines = useMachines(orgId, on);
  const setupQ = useComputerSetup(orgId, readSetup);
  const place = useAccountDestination(ai.data?.computers, fresh, machineId);
  const edition = computerEdition(setupQ.data);
  const setup = setupView(setupQ.data, setupQ.dataUpdatedAt);
  const at = (choice: PlanChoice) =>
    planGateWithoutAgent({ choice, edition, setup, computers: place.scoped, machines: machines.data, standing });
  return {
    at,
    edition,
    machines: machines.data,
    accounts: ai.data?.accounts,
    ...place,
    error: ai.error ?? setupQ.error,
    retry: () => void Promise.all([ai.refetch(), setupQ.refetch()]),
  };
}

export function refreshAgentAi(qc: QueryClient, orgId: string, ids: readonly string[], machines = false) {
  if (ids.length === 1 && ids[0] !== undefined) void qc.invalidateQueries({ queryKey: keys.agentBrain(orgId, ids[0]) });
  else if (ids.length) {
    const changed = new Set(ids);
    const [scope, org, resource, , section] = keys.agentBrain(orgId, "");
    void qc.invalidateQueries({
      queryKey: [scope, org, resource],
      predicate: ({ queryKey: [, , , id, name] }) => name === section && typeof id === "string" && changed.has(id),
    });
  }
  for (const queryKey of [keys.agents(orgId), keys.aiAccounts(orgId), keys.aiStatus(orgId)])
    void qc.invalidateQueries({ queryKey });
  if (machines) void qc.invalidateQueries({ queryKey: keys.machines(orgId) });
}

/** A failure belongs to its agent until that agent succeeds, even when a sibling finishes later. */
export function usePlanActions(orgId: string, kind: MachineAccountKind, cacheReply = false) {
  const api = useApi();
  const qc = useQueryClient();
  const [saving, setSaving] = useState(0);
  const [failures, setFailures] = useState<{ agentId: string; account: MachineAccount }[]>([]);
  const [movingComputer, setMovingComputer] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [other, setOther] = useState(false);
  const write = async (id: string, a: MachineAccount | null) => {
    const reply = await api.agents.setBrain(orgId, id, { brain: a?.kind ?? kind, account: a?.id ?? null });
    if (cacheReply) qc.setQueryData(keys.agentBrain(orgId, id), reply);
  };
  const pending = useRef(new Set<string>());
  const assign = async (ids: string[], account: MachineAccount) => {
    const reserved = [...new Set(ids)].filter((id) => !pending.current.has(id));
    if (!reserved.length) return [];
    for (const id of reserved) pending.current.add(id);
    setSaving((n) => n + 1);
    const saved: string[] = [];
    const missed: string[] = [];
    try {
      for (const id of reserved) {
        try {
          await write(id, account);
          saved.push(id);
        } catch {
          missed.push(id);
        }
      }
      setFailures((list) => {
        if (!list.length && !missed.length) return list;
        const attempted = new Set(reserved);
        return [...list.filter((f) => !attempted.has(f.agentId)), ...missed.map((agentId) => ({ agentId, account }))];
      });
      if (saved.length) refreshAgentAi(qc, orgId, saved, true);
      return saved;
    } finally {
      for (const id of reserved) pending.current.delete(id);
      setSaving((n) => n - 1);
    }
  };
  // Refresh successful writes even when a later member could not be moved.
  const batch = async (ids: string[], change: (id: string) => Promise<unknown>) => {
    const changed: string[] = [];
    try {
      for (const id of ids) {
        await change(id);
        changed.push(id);
      }
    } finally {
      if (changed.length) refreshAgentAi(qc, orgId, changed, true);
    }
  };
  const move = async (ids: string[], target: string) => {
    if (!ids.length || movingComputer) return;
    setMovingComputer(true);
    try {
      await batch(ids, (id) => api.sandbox.setTarget(orgId, id, target));
    } finally {
      void qc.invalidateQueries({ queryKey: keys.computers(orgId) });
      setMovingComputer(false);
    }
  };
  return {
    assign,
    failed: failures[0],
    saving,
    movingComputer,
    move,
    saveOwn: (ids: string[]) => batch(ids, (id) => write(id, null)),
    signingIn,
    setSigningIn,
    other,
    setOther,
  };
}

/** Both panels use the same machine snapshot as the gate. Keep a pending sign-in mounted through an outage. */
export function planWait(
  t: TFunction,
  org: OrgSummary | null,
  choice: PlanChoice,
  gates: { edition: Edition | null; machines?: Machine[] },
  gate: PlanGate,
  target: { machineId: string; name: string } | null | undefined,
  signingIn: boolean,
  fresh = false,
) {
  const { machines, edition } = gates;
  const cloud = edition === "cloud";
  const computer =
    cloud && !fresh
      ? computerName(
          t,
          org?.name ?? "",
          machines?.find((m) => m.kind === "managed"),
          isPersonal(org),
        )
      : (target?.name ?? "");
  const row = target ? machineRow(machines, target.machineId) : undefined;
  const kind = kindOf(choice);
  const hold = holdText(t, org?.standing);
  const why = gateLine(t, { gate, edition, kind, computer, hold, machine: row });
  const reason = !hold && row && row.kind !== "managed" && gate.state === "unsupported" ? gate.reason : undefined;
  const install = (reason === "not_installed" || reason === "cant_start") && installableCli(kind) ? reason : undefined;
  const steps = gate.state === "ready" || gate.state === "preparing" || (gate.state === "offline" && signingIn);
  const locked =
    gate.state === "locked"
      ? gate.who === "computer"
        ? t("connectAi.accountsLocked", { name: row?.pairedBy?.name.split(" ")[0] ?? "", computer })
        : t("noAi.lockedOwner")
      : null;
  return {
    gate,
    kind,
    coding: isPlanId(choice),
    computer,
    row,
    why,
    hold,
    steps,
    signingIn,
    locked,
    install,
    toolOff: reason === "tool_off",
  };
}
export interface PlanWaitProps {
  info: ReturnType<typeof planWait>;
  alternatives?: { id: string; name: string }[];
  movingComputer?: boolean;
  onSwitchComputer?: (machineId: string) => void;
}
