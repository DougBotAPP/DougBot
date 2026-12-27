import type { Agent, AiAccounts, Credential, OrgPlanUsage, PlanUsage } from "@dougbot/client";
import { groupPlans } from "@dougbot/client/lib/ai-accounts";
import { accountName, accountOwner, connectedPlanLines, groupUsageAccounts } from "@dougbot/client/lib/plan-usage";
import { modelLimitOf, planOf } from "@dougbot/client/lib/plans";
import { providerLabel } from "@dougbot/client/lib/providers";
import { modelQuota, type PlanLevel, planState, planWindows } from "@dougbot/ui/plan-state";
import type { TFunction } from "i18next";

export const WINDOW_MINUTES: Record<string, number> = {
  five_hour: 300,
  seven_day: 10_080,
  seven_day_opus: 10_080,
  seven_day_sonnet: 10_080,
  monthly: 43_200,
};

export interface RailAiRow {
  key: string;
  logo: string;
  provider: string | null;
  name: string;
  plan: string | null;
  usage: PlanUsage | null;
  apiKey: boolean;
  monthTokens?: number;
  equivalentUsd?: number | null;
}

export interface ApiSpendSummary {
  tokens: number;
  maxBudgetPercent: number;
  costUsd?: number;
  budgetUsd?: number;
  agentCount: number;
}

export const leftOf = (used: number): number => Math.max(0, Math.round(100 - used));

export function ringLevel(used: number, limited = false): PlanLevel {
  const left = 100 - used;
  if (limited || left <= 0) return "limited";
  if (left < 10) return "critical";
  return left < 30 ? "almost" : "ok";
}

export function paceOf(w: { kind: string; label?: string; resetsAt?: string }, now: number): number | null {
  const mq = modelQuota(w);
  const length = WINDOW_MINUTES[w.kind] ?? (mq ? WINDOW_MINUTES[mq.kind] : undefined);
  if (!length || !w.resetsAt) return null;
  const left = (Date.parse(w.resetsAt) - now) / 60_000;
  if (!(left > 0) || left > length * 1.05) return null;
  return Math.min(100, (left / length) * 100);
}

export function resetIn(t: TFunction, iso: string | undefined, now: number): string {
  if (!iso) return "";
  const ms = Date.parse(iso) - now;
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const total = Math.ceil(ms / 60_000);
  const days = Math.floor(total / 1_440);
  const hours = Math.floor((total % 1_440) / 60);
  const minutes = total % 60;
  if (days > 0) return t("lab.aiUsageResetDays", { days, hours });
  if (hours > 0) return t("lab.aiUsageResetHours", { hours, minutes });
  return t("lab.aiUsageResetMinutes", { minutes });
}

export function hasModelLimits(usage: PlanUsage | null, provider: string | null, now = Date.now()): boolean {
  if (!usage?.models || !planOf(provider)?.limitsPerModel) return false;
  return Object.keys(usage.models).some((id) => modelLimitOf(usage.models, id, now) !== null);
}

export function rowLevel(row: RailAiRow, now = Date.now()): PlanLevel {
  if (!row.usage) return "ok";
  const windows = planWindows(row.usage, now);
  const hasOwn = windows.some((w) => w.kind !== "other");
  if (hasOwn || row.usage.limited === true) {
    const { state, used } = planState(row.usage, now);
    return ringLevel(used, state === "limited");
  }
  if (windows[0]) return ringLevel(windows[0].used);
  return hasModelLimits(row.usage, row.provider, now) ? "limited" : "ok";
}

const LEVEL_RANK: readonly PlanLevel[] = ["ok", "almost", "critical", "limited"];

export const worseLevel = (a: PlanLevel, b: PlanLevel): PlanLevel =>
  LEVEL_RANK.indexOf(b) > LEVEL_RANK.indexOf(a) ? b : a;

export const worstRowLevel = (rows: readonly RailAiRow[], now = Date.now()): PlanLevel =>
  rows.reduce<PlanLevel>((worst, row) => worseLevel(worst, rowLevel(row, now)), "ok");

function keyRows(keys: readonly Credential[]): RailAiRow[] {
  const live = keys.filter((k) => !k.revokedAt && !k.copyOf);
  const providerCounts = new Map<string, number>();
  for (const k of live) providerCounts.set(k.provider, (providerCounts.get(k.provider) ?? 0) + 1);
  return live.map((k) => {
    const maker = providerLabel(k.provider);
    const twins = (providerCounts.get(k.provider) ?? 0) > 1;
    const name = k.provider === "custom" ? k.label : twins && k.label !== maker ? `${maker} · ${k.label}` : maker;
    return {
      key: `key:${k.id}`,
      logo: k.provider,
      provider: k.provider,
      name,
      plan: null,
      usage: null,
      apiKey: true,
    };
  });
}

export function buildRailUsageRows({
  t,
  planUsage,
  mine,
  agents,
  meUserId,
  credentials,
}: {
  t: TFunction;
  planUsage: OrgPlanUsage | undefined;
  mine: AiAccounts | undefined;
  agents: readonly Pick<Agent, "name" | "ownerUserId" | "brain">[];
  meUserId: string;
  credentials: readonly Credential[];
}): RailAiRow[] {
  const grouped = planUsage ? groupUsageAccounts(planUsage.accounts, mine).filter((a) => !a.signedOut) : [];
  const baseNames = grouped.map((a) => accountName(t, a));
  const byBase = new Map<string, { count: number; machines: Map<string, number> }>();
  for (let i = 0; i < grouped.length; i++) {
    const base = baseNames[i] as string;
    const machineId = grouped[i]?.machineId ?? "";
    let entry = byBase.get(base);
    if (!entry) {
      entry = { count: 0, machines: new Map() };
      byBase.set(base, entry);
    }
    entry.count++;
    entry.machines.set(machineId, (entry.machines.get(machineId) ?? 0) + 1);
  }
  const seenKeys = new Set<string>();
  const seenAccountIds = new Set<string>();
  const seenOwn = new Set<string>();
  const seenMachineAccount = new Set<string>();

  const planRows: RailAiRow[] = grouped.map((a, idx) => {
    seenKeys.add(a.key);
    if (a.accountId) {
      seenAccountIds.add(a.accountId);
      seenMachineAccount.add(`${a.machineId}:${a.accountId}`);
    } else {
      seenOwn.add(`${a.machineId}:${a.kind}`);
    }
    const base = baseNames[idx] as string;
    const entry = byBase.get(base);
    let name = base;
    if (entry && entry.count > 1) {
      const sameComputer = (entry.machines.get(a.machineId) ?? 0) > 1;
      const detail = a.mine && a.email ? a.email : accountOwner(t, a);
      name =
        sameComputer && detail
          ? `${base} · ${detail}`
          : a.machineName
            ? `${base} ${t("aiAccounts.page.on", { computer: a.machineName })}`
            : detail
              ? `${base} · ${detail}`
              : base;
    }
    return {
      key: a.key,
      logo: a.provider ?? a.kind,
      provider: a.provider ?? null,
      name,
      plan: a.plan,
      usage: a.usage,
      apiKey: false,
      monthTokens: a.monthTokens,
      ...(a.equivalentUsd !== undefined ? { equivalentUsd: a.equivalentUsd } : {}),
    };
  });

  const personal = connectedPlanLines(t, mine, agents, meUserId);
  const mineAccounts = mine?.accounts ?? [];
  const planGroups = groupPlans(mineAccounts);
  const planGroupByKey = new Map(planGroups.map((g) => [g.key, g]));
  const mineAccountById = new Map(mineAccounts.map((a) => [a.id, a]));
  const extraPlans: RailAiRow[] = [];
  for (const p of personal) {
    const ownMatched = seenOwn.has(p.key);
    const matchedGroup = planGroupByKey.get(p.key);
    const matchedAccount = matchedGroup?.logins[0] ?? mineAccountById.get(p.key);
    const accountMatched =
      seenKeys.has(p.key) ||
      seenAccountIds.has(p.key) ||
      Boolean(matchedGroup?.logins.some((l) => seenAccountIds.has(l.id))) ||
      (matchedAccount !== undefined && seenMachineAccount.has(`${matchedAccount.machineId}:${matchedAccount.id}`));
    if (ownMatched || accountMatched) continue;
    extraPlans.push({
      key: p.key,
      logo: p.logo,
      provider: matchedAccount?.provider ?? null,
      name: p.name,
      plan: matchedAccount?.plan ?? null,
      usage: p.usage,
      apiKey: false,
    });
  }

  return [...planRows, ...extraPlans, ...keyRows(credentials)];
}

export function apiSpendSummary(planUsage: OrgPlanUsage | undefined): ApiSpendSummary | null {
  if (!planUsage || planUsage.api.length === 0) return null;
  const tokens = planUsage.api.reduce((sum, a) => sum + a.tokens, 0);
  const maxBudgetPercent = planUsage.api.reduce((max, a) => Math.max(max, a.budgetPercent), 0);
  let costUsd: number | undefined;
  let budgetUsd: number | undefined;
  if (planUsage.money) {
    let cost = 0;
    let budget = 0;
    let hasMoney = false;
    for (const a of planUsage.api) {
      if (typeof a.costUsd === "number" && Number.isFinite(a.costUsd)) {
        cost += a.costUsd;
        hasMoney = true;
      }
      if (typeof a.budgetUsd === "number" && Number.isFinite(a.budgetUsd)) {
        budget += a.budgetUsd;
      }
    }
    if (hasMoney) {
      costUsd = cost;
      if (budget > 0) budgetUsd = budget;
    }
  }
  return {
    tokens,
    maxBudgetPercent,
    agentCount: planUsage.api.length,
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(budgetUsd !== undefined ? { budgetUsd } : {}),
  };
}

export function apiBudgetLevel(summary: ApiSpendSummary | null): PlanLevel {
  if (!summary) return "ok";
  return ringLevel(summary.maxBudgetPercent, summary.maxBudgetPercent >= 100);
}
