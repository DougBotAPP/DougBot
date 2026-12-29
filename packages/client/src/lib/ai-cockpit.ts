import { PLAN_CRITICAL, planState, usageForModel } from "@dougbot/ui/plan-state";
import type { AccountRunOrigin, AiAccounts, AiCockpit, AiCockpitAgent, MachineAccount } from "../api/types";

export const ACCOUNT_ORIGINS: readonly AccountRunOrigin[] = ["chat", "routine", "handoff"];

/** Where an account's rules let work come from: every origin when it sets none. */
export const originsOf = (account: Pick<MachineAccount, "policy">): readonly AccountRunOrigin[] =>
  account.policy?.allowedOrigins?.length ? account.policy.allowedOrigins : ACCOUNT_ORIGINS;

/** The models each computer brain offers, from the agents' own choices: what a reserve can answer with. */
export function modelOptionsByKind(cockpit: Pick<AiCockpit, "agents"> | undefined) {
  const byKind: Partial<Record<string, { value: string; label: string }[]>> = {};
  for (const agent of cockpit?.agents ?? [])
    for (const { kind, models } of agent.options)
      if (kind !== "model" && models.length > 0) byKind[kind] ??= models.map(({ value, label }) => ({ value, label }));
  return byKind;
}

export const MAX_ASSIGNMENTS = 100;

export function canAssignAccount(account: MachineAccount) {
  return (
    account.mine &&
    account.status === "active" &&
    account.accountRole !== "paused" &&
    (account.policy?.allowedOrigins?.includes("chat") ?? true) &&
    (account.shared === true || (!account.usedBy.length && !account.usedByIds?.length))
  );
}

export function accountAgents(account: AiAccounts["accounts"][number], agents: readonly AiCockpitAgent[]) {
  if (!canAssignAccount(account)) return [];
  const allowed = account.policy?.allowedAgentIds;
  return agents.filter(
    (agent) =>
      agent.canEdit &&
      (agent.canUsePlans || (agent.canConnectPlans === true && account.serves !== "owner")) &&
      agent.account !== account.id &&
      !account.usedByIds?.includes(agent.agentId) &&
      (!allowed || allowed.includes(agent.agentId)) &&
      (agent.rightHand && !agent.computer
        ? !agent.account
        : agent.computer?.machineId === account.machineId &&
          agent.options.some((option) => option.kind === account.kind && option.available)),
  );
}

export interface SlottedAccount<T extends MachineAccount = MachineAccount> {
  account: T;
  /** `queue`, `isolated`, or `paused`. */
  role: "queue" | "isolated" | "paused";
  /** 1-based queue position (1 = Conta #1 · Titular, 2..N = Reserva #1..#(N-1)); null when unplaced/isolated/paused. */
  queueSlot: number | null;
  /** 1-based reserve index (`queueSlot - 1`), or null if primary / non-queue. */
  reserveIndex: number | null;
}

export interface AccountSlotsPartition<T extends MachineAccount = MachineAccount> {
  queue: SlottedAccount<T>[];
  unplacedQueue: SlottedAccount<T>[];
  isolated: SlottedAccount<T>[];
  paused: SlottedAccount<T>[];
  all: SlottedAccount<T>[];
}

/**
 * Separates connected accounts into explicit numbered queue slots (`Conta #1 · Titular`, `Reserva #1..#N`),
 * `isolated` (manual/dedicated only), and `paused` (`docs/adr/doug-0171-surgical-plan-control.md`).
 */
export function partitionAccountSlots<T extends MachineAccount>(accounts: readonly T[]): AccountSlotsPartition<T> {
  const queuePlaced = accounts
    .filter((a) => (a.accountRole ?? "queue") === "queue" && typeof a.useOrder === "number")
    .sort((a, b) => (a.useOrder ?? 0) - (b.useOrder ?? 0))
    .map((account): SlottedAccount<T> => {
      // Filtering to one computer must never promote its first visible reserve.
      const position = account.useOrder ?? 1;
      return { account, role: "queue", queueSlot: position, reserveIndex: position > 1 ? position - 1 : null };
    });

  const placedIds = new Set(queuePlaced.map((s) => s.account.id));
  const unplacedQueue = accounts
    .filter((a) => (a.accountRole ?? "queue") === "queue" && !placedIds.has(a.id))
    .map(
      (account): SlottedAccount<T> => ({
        account,
        role: "queue",
        queueSlot: null,
        reserveIndex: null,
      }),
    );

  const isolated = accounts
    .filter((a) => a.accountRole === "isolated")
    .map(
      (account): SlottedAccount<T> => ({
        account,
        role: "isolated",
        queueSlot: null,
        reserveIndex: null,
      }),
    );

  const paused = accounts
    .filter((a) => a.accountRole === "paused")
    .map(
      (account): SlottedAccount<T> => ({
        account,
        role: "paused",
        queueSlot: null,
        reserveIndex: null,
      }),
    );

  return {
    queue: queuePlaced,
    unplacedQueue,
    isolated,
    paused,
    all: [...queuePlaced, ...unplacedQueue, ...isolated, ...paused],
  };
}

export interface EscalationStep<T extends MachineAccount = MachineAccount> {
  account: T;
  queueSlot: number;
  reserveIndex: number | null;
  usedPercent: number | null;
  ceilingPercent: number | null;
  state: "active" | "ceiling" | "near" | "limited" | "signed_out";
  /** Where its rules let work come from (`originsOf`). */
  origins: readonly AccountRunOrigin[];
  /** The origins whose next account this is: a chat-only reserve is never next for a handoff. */
  nextFor: readonly AccountRunOrigin[];
}

/**
 * Computes the live deterministic escalation chain from placed queue slots, flagging the first slot currently eligible
 * below its DougBot ceiling and provider limit (`docs/adr/doug-0171-surgical-plan-control.md`).
 */
export function escalationLadderSteps<T extends MachineAccount>(
  queue: readonly SlottedAccount<T>[],
  now = Date.now(),
): EscalationStep<T>[] {
  const taken = new Set<AccountRunOrigin>();
  return queue.map((slot) => {
    const a = slot.account;
    const usage = a.usage && usageForModel(a.usage, a.kind, a.standInModel);
    const reading = usage && planState(usage, now);
    const used = usage?.windows.length ? (reading?.used ?? null) : null;
    const ceiling = typeof a.policy?.maxWindowPercent === "number" ? a.policy.maxWindowPercent : null;
    let state: EscalationStep<T>["state"] = "active";
    if (a.status !== "active") state = "signed_out";
    else if (reading?.state === "limited") state = "limited";
    else if (ceiling !== null && used !== null && used >= ceiling) state = "ceiling";
    else if (used !== null && used >= PLAN_CRITICAL) state = "near";
    const origins = originsOf(a);
    const nextFor = state === "active" ? origins.filter((o) => !taken.has(o)) : [];
    for (const o of nextFor) taken.add(o);
    return {
      account: a,
      queueSlot: slot.queueSlot ?? 1,
      reserveIndex: slot.reserveIndex,
      usedPercent: used,
      ceilingPercent: ceiling,
      state,
      origins,
      nextFor,
    };
  });
}

/** How much quota percentage remains reserved outside DougBot (`70` ceiling -> `30` reserved). */
export function ceilingReservedPercent(maxWindowPercent: number | null | undefined): number {
  if (typeof maxWindowPercent !== "number" || maxWindowPercent >= 100) return 0;
  return Math.max(0, Math.min(90, 100 - maxWindowPercent));
}

/** Human-readable summary tag for an agent's current reserve chain rule. */
export function chainRuleKindOf(
  agent: Pick<AiCockpitAgent, "brain" | "accountPinned" | "brainChain">,
): "api" | "pinned" | "custom" | "follow_primary" | "account_queue" {
  if (agent.brain === "model") return "api";
  if (agent.brainChain?.mode === "pinned" || agent.accountPinned) return "pinned";
  if (agent.brainChain?.mode === "custom") return "custom";
  if (agent.brainChain?.followPrimary) return "follow_primary";
  return "account_queue";
}
