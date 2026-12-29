import { endpointModelId, fallbackSlotKey, primarySlotKey } from "@dougbot/providers/catalog";
import { addToGroup, groupBy } from "@dougbot/ui/groups";
import type { TFunction } from "i18next";
import type {
  AgentBrain,
  AgentFallbackInput,
  AgentFallbackMode,
  AgentFallbackSlot,
  AiAccounts,
  BrainKind,
  Credential,
  FallbackSlotKind,
  Machine,
  MachineAccount,
  Model,
} from "../api/types";
import { accountTitle } from "./ai-accounts";
import { planLabel, planMark, planOfAccount } from "./no-ai";
import { AUTO, providerLabel, shownKeys } from "./providers";

export const AGENT_FALLBACK_MODES: readonly AgentFallbackMode[] = ["inherit", "custom", "pinned"];

export const AGENT_FALLBACKS_MAX = 7;

export const FALLBACK_SLOT_KINDS: readonly FallbackSlotKind[] = [
  "api",
  "claude_code",
  "codex",
  "cursor",
  "opencode",
  "grok",
  "antigravity",
  "devin",
];

export function moveFallbackSlot<T>(list: readonly T[], index: number, direction: -1 | 1): T[] {
  const nextIndex = index + direction;
  if (index < 0 || index >= list.length || nextIndex < 0 || nextIndex >= list.length) return [...list];
  const copy = [...list];
  const [moved] = copy.splice(index, 1);
  if (moved !== undefined) copy.splice(nextIndex, 0, moved);
  return copy;
}

export function removeFallbackSlot<T>(list: readonly T[], index: number): T[] {
  if (index < 0 || index >= list.length) return [...list];
  return list.filter((_, i) => i !== index);
}

export { fallbackSlotKey };

/** Matches backend `primarySlotKey` for preventing duplicate fallback entries matching primary `#1`. */
export function fallbackSlotPrimaryKey(
  brain: Pick<AgentBrain, "brain" | "model" | "account" | "computer">,
  agent?: { model?: string | null; credentialId?: string | null },
): string {
  return primarySlotKey({
    ...agent,
    brain: brain.brain,
    machineId: brain.computer?.machineId ?? null,
    brainAccountId: brain.account,
    brainModel: brain.model,
  });
}

/** True when a paid-per-token API slot is configured as fallback for a computer-plan primary AI. */
export function slotUsesPaidApi(slot: Pick<AgentFallbackInput, "kind">, primaryBrain: BrainKind): boolean {
  return slot.kind === "api" && primaryBrain !== "model";
}

export function fallbackToInputs(
  slots: readonly AgentFallbackSlot[] | readonly AgentFallbackInput[],
): AgentFallbackInput[] {
  return slots.map((s) => ({
    kind: s.kind,
    provider: s.provider ?? null,
    credentialId: s.credentialId ?? null,
    machineId: s.machineId ?? null,
    machineAccountId: s.machineAccountId ?? null,
    model: s.model ?? null,
    effort: s.effort ?? null,
  }));
}

export function fallbackSummary(t: TFunction, mode: AgentFallbackMode | undefined, count: number): string {
  if (mode === "pinned") return t("agentFallback.summaryPinned");
  if (mode === "custom") {
    return count > 0 ? t("agentFallback.summaryCustom", { total: count }) : t("agentFallback.summaryCustomEmpty");
  }
  return t("agentFallback.summaryInherit");
}

const REASON_KEYS = {
  credential_missing: "agentFallback.reasonCredentialMissing",
  credential_refused: "agentFallback.reasonCredentialRefused",
  computer_missing: "agentFallback.reasonComputerMissing",
  system_mode: "agentFallback.reasonSystemMode",
  account_missing: "agentFallback.reasonAccountMissing",
  not_signed_in: "agentFallback.reasonSignedOut",
} as const;

export function fallbackReasonLabel(t: TFunction, reason: string | null | undefined): string | null {
  if (!reason) return null;
  const key = (REASON_KEYS as Record<string, (typeof REASON_KEYS)[keyof typeof REASON_KEYS] | undefined>)[reason];
  return Object.hasOwn(REASON_KEYS, reason) && key ? t(key) : reason;
}

type PlanAccount = Pick<MachineAccount, "id" | "kind" | "provider" | "label" | "plan"> & {
  machineId?: string;
  title: string;
};

function namedPlan(name: string, label: string, plan: string | null) {
  const title = accountTitle({ label: label.trim() || name, plan });
  const lower = title.toLowerCase();
  return lower === name.toLowerCase() || lower.startsWith(`${name.toLowerCase()} `) ? title : `${name} · ${title}`;
}

/** Resolve from the full list, including accounts already in the order. Do not add IDs or email addresses to the title. */
export function fallbackPlanDisplay(
  t: TFunction,
  kind: MachineAccount["kind"],
  id: string | null,
  accounts: ReadonlyMap<string, PlanAccount> | undefined,
  savedLabel?: string | null,
  provider?: string | null,
) {
  const account = id ? accounts?.get(id) : undefined;
  const choice = planOfAccount({ kind, provider: account?.provider ?? provider ?? null });
  const name = planLabel(t, choice);
  const title =
    id === null
      ? `${name} · ${t("brain.picker.ownSignIn")}`
      : (account?.title ?? (savedLabel ? namedPlan(name, savedLabel, null) : name));
  return { mark: planMark(choice), title };
}

export function fallbackSlotDisplay(
  t: TFunction,
  slot: Pick<
    AgentFallbackSlot,
    "kind" | "provider" | "credentialLabel" | "machineName" | "accountLabel" | "machineAccountId"
  >,
  accountProvider?: string | null,
  accounts?: ReadonlyMap<string, PlanAccount>,
): { mark: string; title: string; subtitle: string; badge: string } {
  if (slot.kind === "api") {
    const provider = slot.provider ?? "anthropic";
    return {
      mark: provider,
      title: slot.provider ? providerLabel(slot.provider) : t("agentFallback.groupApis"),
      subtitle: slot.credentialLabel ?? t("agentFallback.defaultKey"),
      badge: t("agentFallback.paidApiBadge"),
    };
  }
  return {
    ...fallbackPlanDisplay(t, slot.kind, slot.machineAccountId, accounts, slot.accountLabel, accountProvider),
    subtitle: slot.machineName ?? t("agentFallback.groupPlans"),
    badge: t("agentFallback.planBadge"),
  };
}

export interface FallbackCandidate {
  key: string;
  mark: string;
  label: string;
  description?: string;
  accountProvider?: string | null;
  slot: AgentFallbackSlot;
}

export function draftSlotFromCandidate(candidate: FallbackCandidate, position: number): AgentFallbackSlot {
  return { ...candidate.slot, position };
}

export function buildFallbackCandidates(
  t: TFunction,
  params: {
    view: Pick<AgentBrain, "brain" | "model" | "account" | "computer" | "keys" | "machines" | "accounts" | "ownSignIn">;
    agent?: { model?: string | null; credentialId?: string | null };
    models: readonly Model[];
    credentials?: readonly Credential[];
    platformKey?: boolean;
    machinesMeta?: readonly Pick<Machine, "id" | "mode">[];
    aiAccounts?: readonly AiAccounts["accounts"][number][];
    currentSlots: readonly AgentFallbackSlot[];
  },
): { apis: FallbackCandidate[]; plans: FallbackCandidate[]; accounts: ReadonlyMap<string, PlanAccount> } {
  const {
    view,
    agent,
    models,
    credentials = [],
    platformKey = false,
    machinesMeta = [],
    aiAccounts = [],
    currentSlots,
  } = params;
  const primaryKey = fallbackSlotPrimaryKey(view, agent);
  const used = new Set([primaryKey, ...currentSlots.map(fallbackSlotKey)]);

  const apiCandidates: FallbackCandidate[] = [];
  const draft = {
    position: currentSlots.length,
    provider: null,
    credentialId: null,
    credentialLabel: null,
    machineId: null,
    machineName: null,
    machineAccountId: null,
    accountLabel: null,
    model: null,
    effort: null,
    ready: true,
    unavailableReason: null,
  };
  const keyRows = new Map<
    string,
    Pick<Credential, "id" | "provider"> & Partial<Pick<Credential, "label" | "endpoint">>
  >();
  for (const key of shownKeys(credentials)) keyRows.set(key.id, key);
  for (const key of view.keys ?? []) if (!keyRows.has(key.id)) keyRows.set(key.id, key);
  let endpoints: Map<string, Model[]> | undefined;
  function addApi(provider: string, id: string | null, label: string | null, model: string | null) {
    const slot: AgentFallbackSlot = {
      ...draft,
      id: `draft:api:${provider}:${id ?? "default"}`,
      kind: "api",
      provider,
      credentialId: id,
      credentialLabel: label,
      model,
    };
    const key = fallbackSlotKey(slot);
    if (used.has(key)) return;
    used.add(key);
    const description = id === null ? t("agentFallback.defaultKey") : label;
    apiCandidates.push({
      key,
      mark: provider,
      label: providerLabel(provider),
      ...(description ? { description } : {}),
      slot,
    });
  }
  for (const k of keyRows.values()) {
    let model = null;
    if (k.provider === "custom") {
      model = endpointModelId(k.id, k.endpoint?.models ?? []);
      // The agent view can list a key without its model checks.
      if (model === null) {
        endpoints ??= groupBy(models, (m) => m.endpoint?.credentialId);
        model = endpoints.get(k.id)?.[0]?.id ?? null;
      }
    }
    addApi(k.provider, k.id, k.label ?? null, model);
  }
  if (platformKey) addApi("anthropic", null, null, null);

  const systemMachines = new Set(machinesMeta.filter((m) => m.mode === "system").map((m) => m.id));
  const mergedAccounts = new Map<string, PlanAccount>();
  const duplicates = new Map<string, PlanAccount[]>();
  function addAccount(a: MachineAccount, machineId?: string) {
    if (mergedAccounts.has(a.id)) return;
    const { id, kind, provider, label, plan } = a;
    const name = planLabel(t, planOfAccount(a));
    const title = namedPlan(name, label, plan);
    const account: PlanAccount = {
      id,
      kind,
      provider: provider ?? null,
      label,
      plan,
      title,
      ...(machineId ? { machineId } : {}),
    };
    mergedAccounts.set(id, account);
    const key = JSON.stringify([machineId, title]);
    addToGroup(duplicates, key, account);
  }
  for (const a of aiAccounts) addAccount(a, a.machineId);
  for (const a of view.accounts) addAccount(a, view.computer?.machineId);

  // Number only collisions on the same computer. Sorting a separate group keeps the menu order intact.
  for (const group of duplicates.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => a.id.localeCompare(b.id));
    for (const [i, account] of group.entries()) account.title += ` (${i + 1})`;
  }

  const planCandidates: FallbackCandidate[] = [];
  // Workspace accounts are listed first, then legacy accounts with no computer.
  const byMachine = groupBy(mergedAccounts.values(), (a) => a.machineId ?? null);
  for (const m of view.machines) {
    if (systemMachines.has(m.machineId)) continue;
    for (const opt of m.options) {
      if (opt.kind === "model" || !opt.available) continue;
      const kind = opt.kind;
      const addPlan = (acct: PlanAccount | null) => {
        if (acct && acct.kind !== kind) return;
        const id = acct?.id ?? null;
        const slot: AgentFallbackSlot = {
          ...draft,
          id: `draft:plan:${kind}:${m.machineId}:${id ?? "own"}`,
          kind,
          machineId: m.machineId,
          machineName: m.name,
          machineAccountId: id,
          accountLabel: acct?.label ?? null,
        };
        const key = fallbackSlotKey(slot);
        if (used.has(key)) return;
        used.add(key);
        const display = fallbackPlanDisplay(t, kind, id, mergedAccounts);
        planCandidates.push({
          key,
          mark: display.mark,
          label: display.title,
          description: m.name,
          ...(acct ? { accountProvider: acct.provider ?? null } : {}),
          slot,
        });
      };
      for (const acct of byMachine.get(m.machineId) ?? []) addPlan(acct);
      for (const acct of byMachine.get(null) ?? []) addPlan(acct);
      // Devin always requires a connected account (ADR doug-0170).
      if (kind !== "devin") addPlan(null);
    }
  }

  return { apis: apiCandidates, plans: planCandidates, accounts: mergedAccounts };
}

export function fallbackSlotModelOptions(
  t: TFunction,
  slot: Pick<AgentFallbackSlot, "kind" | "provider" | "credentialId" | "machineId" | "model">,
  view: Pick<AgentBrain, "options" | "machines">,
  models: readonly Model[],
): { value: string; label: string }[] {
  const out: { value: string; label: string }[] = [];
  if (slot.kind !== "api" || slot.provider !== "custom" || !slot.model) {
    out.push({ value: AUTO, label: t("agentFallback.autoLabel") });
  }
  if (slot.kind === "api") {
    for (const m of models) {
      if (m.provider !== slot.provider) continue;
      if (m.endpoint && m.endpoint.credentialId !== slot.credentialId) continue;
      if (m.pick === false && m.id !== slot.model) continue;
      out.push({ value: m.id, label: m.label });
    }
    return out;
  }
  const machineOpt =
    view.machines.find((m) => m.machineId === slot.machineId)?.options.find((o) => o.kind === slot.kind) ??
    view.options.find((o) => o.kind === slot.kind);
  for (const m of machineOpt?.models ?? []) {
    out.push({ value: m.value, label: m.label });
  }
  return out;
}
