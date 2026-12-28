import { AUTO_MODEL, isAutoModel, isCustomModel, modelInfo } from "@dougbot/providers/catalog";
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
import { AUTO, keyNamedAfterProvider, providerLabel, shownKeys } from "./providers";

const isOpenRouterModel = (model: string) =>
  model.includes("/") && !isCustomModel(model) && !model.startsWith("commandcode:");

/** Matches `@dougbot/providers`'s `modelProvider` without pulling server SDKs into browser bundles. */
export const modelProvider = (model: string) =>
  isCustomModel(model)
    ? "custom"
    : (modelInfo(model)?.provider ?? (isOpenRouterModel(model) ? "openrouter" : undefined));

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

/** Matches backend `slotKey` for deduplicating fallback slots against primary and each other. */
export function fallbackSlotKey(
  slot: Pick<AgentFallbackInput, "kind" | "provider" | "credentialId" | "machineId" | "machineAccountId" | "model">,
): string {
  if (slot.kind === "api") {
    const provider =
      slot.provider ?? (slot.model && !isAutoModel(slot.model) ? modelProvider(slot.model) : null) ?? "unknown";
    const cred = slot.credentialId ?? "default";
    const model = slot.model && !isAutoModel(slot.model) ? slot.model : AUTO_MODEL;
    return `api:${provider}:${cred}:${model}`;
  }
  const account = slot.machineAccountId ?? "default";
  const model = slot.model && !isAutoModel(slot.model) ? slot.model : AUTO_MODEL;
  return `plan:${slot.kind}:${slot.machineId ?? "none"}:${account}:${model}`;
}

/** Matches backend `primarySlotKey` for preventing duplicate fallback entries matching primary `#1`. */
export function fallbackSlotPrimaryKey(
  brain: Pick<AgentBrain, "brain" | "model" | "account" | "computer">,
  agent?: { model?: string | null; credentialId?: string | null },
): string {
  if (brain.brain === "model") {
    const model = agent?.model && !isAutoModel(agent.model) ? agent.model : AUTO_MODEL;
    const provider = model !== AUTO_MODEL ? (modelProvider(model) ?? "unknown") : "auto";
    return `api:${provider}:${agent?.credentialId ?? "default"}:${model}`;
  }
  return `plan:${brain.brain}:${brain.computer?.machineId ?? "none"}:${brain.account ?? "default"}:${
    brain.model && !isAutoModel(brain.model) ? brain.model : AUTO_MODEL
  }`;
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
  return key ? t(key) : reason;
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
  const keyRows = new Map<string, { id: string; provider: string; label?: string }>();
  for (const c of shownKeys(credentials)) {
    keyRows.set(c.id, { id: c.id, provider: c.provider, label: c.label });
  }
  for (const k of view.keys ?? []) {
    if (!keyRows.has(k.id))
      keyRows.set(k.id, { id: k.id, provider: k.provider, ...(k.label ? { label: k.label } : {}) });
  }
  for (const k of keyRows.values()) {
    const customDefault =
      k.provider === "custom" ? (models.find((m) => m.endpoint?.credentialId === k.id)?.id ?? null) : null;
    const slot: AgentFallbackSlot = {
      id: `draft:api:${k.provider}:${k.id}`,
      position: currentSlots.length,
      kind: "api",
      provider: k.provider,
      credentialId: k.id,
      credentialLabel: k.label ?? null,
      machineId: null,
      machineName: null,
      machineAccountId: null,
      accountLabel: null,
      model: customDefault,
      effort: null,
      ready: true,
      unavailableReason: null,
    };
    const key = fallbackSlotKey(slot);
    if (used.has(key)) continue;
    used.add(key);
    const baseLabel = providerLabel(k.provider);
    const credDesc =
      k.label && !keyNamedAfterProvider({ label: k.label, provider: k.provider }) ? k.label : (k.label ?? undefined);
    apiCandidates.push({
      key,
      mark: k.provider,
      label: baseLabel,
      ...(credDesc ? { description: credDesc } : {}),
      slot,
    });
  }
  if (platformKey) {
    const slot: AgentFallbackSlot = {
      id: "draft:api:anthropic:default",
      position: currentSlots.length,
      kind: "api",
      provider: "anthropic",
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
    const key = fallbackSlotKey(slot);
    if (!used.has(key)) {
      used.add(key);
      apiCandidates.push({
        key,
        mark: "anthropic",
        label: providerLabel("anthropic"),
        description: t("agentFallback.defaultKey"),
        slot,
      });
    }
  }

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
    const group = duplicates.get(key);
    if (group) group.push(account);
    else duplicates.set(key, [account]);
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
  for (const m of view.machines) {
    if (systemMachines.has(m.machineId)) continue;
    for (const opt of m.options) {
      if (opt.kind === "model" || !opt.available) continue;
      const slotKind = opt.kind as FallbackSlotKind;
      const acctMatches = [...mergedAccounts.values()].filter(
        (a) => a.kind === opt.kind && (a.machineId === undefined || a.machineId === m.machineId),
      );
      for (const acct of acctMatches) {
        const slot: AgentFallbackSlot = {
          id: `draft:plan:${opt.kind}:${m.machineId}:${acct.id}`,
          position: currentSlots.length,
          kind: slotKind,
          provider: null,
          credentialId: null,
          credentialLabel: null,
          machineId: m.machineId,
          machineName: m.name,
          machineAccountId: acct.id,
          accountLabel: acct.label,
          model: null,
          effort: null,
          ready: true,
          unavailableReason: null,
        };
        const key = fallbackSlotKey(slot);
        if (used.has(key)) continue;
        used.add(key);
        const choice = planOfAccount({ kind: opt.kind, provider: acct.provider ?? null });
        planCandidates.push({
          key,
          mark: planMark(choice),
          label: acct.title,
          description: m.name,
          accountProvider: acct.provider ?? null,
          slot,
        });
      }
      // Devin always uses an explicit connected account; never the computer's own sign-in (ADR doug-0170).
      if (opt.kind === "devin") continue;
      const ownSlot: AgentFallbackSlot = {
        id: `draft:plan:${opt.kind}:${m.machineId}:own`,
        position: currentSlots.length,
        kind: slotKind,
        provider: null,
        credentialId: null,
        credentialLabel: null,
        machineId: m.machineId,
        machineName: m.name,
        machineAccountId: null,
        accountLabel: null,
        model: null,
        effort: null,
        ready: true,
        unavailableReason: null,
      };
      const ownKey = fallbackSlotKey(ownSlot);
      if (!used.has(ownKey)) {
        used.add(ownKey);
        const own = fallbackPlanDisplay(t, opt.kind, null, mergedAccounts);
        planCandidates.push({
          key: ownKey,
          mark: own.mark,
          label: own.title,
          description: m.name,
          slot: ownSlot,
        });
      }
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
