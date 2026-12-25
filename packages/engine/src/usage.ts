import { and, type Database, eq, gte, isNotNull, isNull, lt, schema, sql } from "@dougbot/db";
import { caches } from "./cache";
import { can, getMembership, requirePermission } from "./organizations";
import { readRefusal } from "./standing";
import {
  agentBudgetsPrefixCache,
  agentSpendPrefixCache,
  parseBigIntSum,
  usagePrefixWatermark,
} from "./usage-prefix-cache";
import { WEB_USAGE_PROVIDER } from "./web-tools";

const { usageRecords, agents, organizationSettings } = schema;

/** Budget of agents without their own, until an admin sets the organization's default (US$ 50). */
export const DEFAULT_AGENT_BUDGET_NANO_USD = 50_000_000_000;

/**
 * Whether this person may see money (US$ spent, budgets): admins and owners
 * (`view_usage`). Everyone else sees budget use as a percentage only.
 */
export async function canViewCost(db: Database, actorId: string, orgId: string) {
  const membership = await getMembership(db, actorId, orgId);
  return membership !== null && !readRefusal(membership.standing) && can(membership, "view_usage");
}

/** The organization's default monthly budget per agent, in nano-USD (cached). */
export async function orgDefaultAgentBudget(db: Database, orgId: string): Promise<number> {
  return (await caches.orgs.getOrLoad(`${orgId}:agent-budget`, async () => {
    const [row] = await db
      .select({ budget: organizationSettings.defaultAgentBudgetNanoUsd })
      .from(organizationSettings)
      .where(eq(organizationSettings.orgId, orgId));
    return row?.budget ?? DEFAULT_AGENT_BUDGET_NANO_USD;
  })) as number;
}

/** Every agent has a budget: its own, else the organization's default. */
export async function effectiveAgentBudget(
  db: Database,
  agent: { orgId: string; monthlyBudgetNanoUsd: number | null },
): Promise<number> {
  return agent.monthlyBudgetNanoUsd ?? (await orgDefaultAgentBudget(db, agent.orgId));
}

/** The agent row with its effective budget in `monthlyBudgetNanoUsd` (gateway). */
export async function withEffectiveBudget<A extends { orgId: string; monthlyBudgetNanoUsd: number | null }>(
  db: Database,
  agent: A,
): Promise<A & { monthlyBudgetNanoUsd: number }> {
  return { ...agent, monthlyBudgetNanoUsd: await effectiveAgentBudget(db, agent) };
}

/** Share of a budget used, in percent with one decimal (may pass 100 when a budget is lowered). */
export const budgetPercent = (spentNanoUsd: number, budgetNanoUsd: number) =>
  budgetNanoUsd <= 0 ? (spentNanoUsd > 0 ? 100 : 0) : Math.round((spentNanoUsd / budgetNanoUsd) * 1000) / 10;

/** Web tools have agent usage rows for their payer's statement, outside the agent's model budget (ADR 0109). */
export const nonWebUsage = () => sql`${usageRecords.provider} <> ${WEB_USAGE_PROVIDER}`;
export const agentModelUsage = () => sql`(${usageRecords.kind} = 'agent' and ${nonWebUsage()})`;

async function queryAgentModelSpendRange(
  db: Database,
  orgId: string,
  from: Date,
  to?: Date,
): Promise<Map<string, bigint>> {
  const rows = await db
    .select({
      agentId: usageRecords.agentId,
      spent: sql<string>`coalesce(sum(${usageRecords.costNanoUsd}), 0)`,
    })
    .from(usageRecords)
    .where(
      and(
        eq(usageRecords.orgId, orgId),
        isNotNull(usageRecords.agentId),
        agentModelUsage(),
        gte(usageRecords.createdAt, from),
        ...(to ? [lt(usageRecords.createdAt, to)] : []),
      ),
    )
    .groupBy(usageRecords.agentId);
  const out = new Map<string, bigint>();
  for (const r of rows) {
    if (r.agentId) out.set(r.agentId, parseBigIntSum(r.spent));
  }
  return out;
}

function mergeSpendMaps(base: ReadonlyMap<string, bigint>, delta: ReadonlyMap<string, bigint>): Map<string, bigint> {
  const out = new Map(base);
  for (const [id, spent] of delta) out.set(id, (out.get(id) ?? 0n) + spent);
  return out;
}

/**
 * This month's spend and effective budget of every active agent, in
 * nano-USD, keyed by agent id. The workspace's 100% is the sum of the budgets.
 * Only the agent's own calls count: the router's and Jev's, recorded with its
 * id, are not billed to its budget.
 */
export async function agentBudgetsThisMonth(db: Database, orgId: string, now = new Date()) {
  const monthStart = monthStartUtc(now);
  const watermark = usagePrefixWatermark(now, monthStart);
  const [fallback, activeAgents, spendByAgent] = await Promise.all([
    orgDefaultAgentBudget(db, orgId),
    db
      .select({ agentId: agents.id, budget: agents.monthlyBudgetNanoUsd })
      .from(agents)
      .where(and(eq(agents.orgId, orgId), isNull(agents.archivedAt))),
    (async () => {
      if (watermark) {
        const prefix = await agentBudgetsPrefixCache.getOrAdvance(
          `${orgId}:budgets`,
          monthStart.toISOString().slice(0, 7),
          monthStart,
          watermark,
          (from, to) => queryAgentModelSpendRange(db, orgId, from, to),
          mergeSpendMaps,
        );
        if (prefix) {
          const tail = await queryAgentModelSpendRange(db, orgId, watermark);
          return tail.size === 0 ? prefix : mergeSpendMaps(prefix, tail);
        }
      }
      return queryAgentModelSpendRange(db, orgId, monthStart);
    })(),
  ]);
  return new Map(
    activeAgents.map((r) => [
      r.agentId,
      {
        spentNanoUsd: Number(spendByAgent.get(r.agentId) ?? 0n),
        budgetNanoUsd: r.budget ?? fallback,
        isDefault: r.budget === null,
      },
    ]),
  );
}

/** The workspace's budget use: what its agents spent this month over the sum of their budgets. */
export async function workspaceBudgetPercent(db: Database, orgId: string, now = new Date()) {
  let spent = 0;
  let budget = 0;
  for (const a of (await agentBudgetsThisMonth(db, orgId, now)).values()) {
    spent += a.spentNanoUsd;
    budget += a.budgetNanoUsd;
  }
  return budgetPercent(spent, budget);
}

/**
 * The usage rows that are the workspace's own spend, for the sums a screen shows it (the Usage page, a widget's cost,
 * a stretch's spend against an agent's budget): what its keys paid (`org`) and what its Doug Wallet paid (`wallet`,
 * docs/adr/doug-0135-doug-wallet.md §7). Never what the server's own keys paid (`platform`, the only rows the platform
 * cap counts, `limits.ts`), a plan (`plan`) or the reserve AI's own line (`house`, doug-0047).
 */
export const WORKSPACE_SPEND = ["org", "wallet"] as const;

/** Start of the calendar month (UTC) containing `now`: budgets reset then. */
export const monthStartUtc = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
export const periodOf = (now: Date) => monthStartUtc(now).toISOString().slice(0, 10);

/** One snapshot for the requested UTC month. A crashed worker's hold can expire
 * before the next gateway call cleans it up. Leave the counter untouched here. */
export async function agentBudgetState(db: Database, orgId: string, agentId: string, at = new Date()) {
  const { agentBudgetPeriods: periods, budgetReservations: holds } = schema;
  const period = periodOf(at);
  const [row] = await db
    .select({
      spentNanoUsd: periods.spentNanoUsd,
      reservedNanoUsd: sql<number>`greatest(0, ${periods.reservedNanoUsd} - coalesce((
        select sum(${holds.amountNanoUsd}) from ${holds}
        where ${holds.orgId} = ${orgId} and ${holds.agentId} = ${agentId}
          and ${holds.periodStart} = ${period} and ${holds.expiresAt} < ${at.toISOString()}::timestamptz
      ), 0))`.mapWith(Number),
    })
    .from(periods)
    .where(and(eq(periods.orgId, orgId), eq(periods.agentId, agentId), eq(periods.periodStart, period)));
  return row ?? { spentNanoUsd: 0, reservedNanoUsd: 0 };
}

async function querySingleAgentSpendRange(
  db: Database,
  orgId: string,
  agentId: string,
  from: Date,
  to?: Date,
): Promise<bigint> {
  const [row] = await db
    .select({ total: sql<string>`coalesce(sum(${usageRecords.costNanoUsd}), 0)` })
    .from(usageRecords)
    .where(
      and(
        eq(usageRecords.orgId, orgId),
        eq(usageRecords.agentId, agentId),
        agentModelUsage(),
        gte(usageRecords.createdAt, from),
        ...(to ? [lt(usageRecords.createdAt, to)] : []),
      ),
    );
  return parseBigIntSum(row?.total);
}

/** What an agent's own calls spent this month, in nano-USD: what its budget pays (`agentBudgetsThisMonth`). */
export async function agentSpendThisMonth(db: Database, orgId: string, agentId: string, now = new Date()) {
  const monthStart = monthStartUtc(now);
  const watermark = usagePrefixWatermark(now, monthStart);
  if (watermark) {
    const prefix = await agentSpendPrefixCache.getOrAdvance(
      `${orgId}:agent:${agentId}`,
      monthStart.toISOString().slice(0, 7),
      monthStart,
      watermark,
      (from, to) => querySingleAgentSpendRange(db, orgId, agentId, from, to),
      (base, delta) => base + delta,
    );
    if (prefix !== null) {
      const tail = await querySingleAgentSpendRange(db, orgId, agentId, watermark);
      return Number(prefix + tail);
    }
  }
  return Number(await querySingleAgentSpendRange(db, orgId, agentId, monthStart));
}

/** Tokens and cost per agent since `since` (default: start of this month). */
export async function usageSummary(db: Database, actorId: string, orgId: string, options: { since?: Date } = {}) {
  await requirePermission(db, actorId, orgId, "view_usage");
  const since = options.since ?? monthStartUtc(new Date());
  const rows = await db
    .select({
      agentId: usageRecords.agentId,
      handle: agents.handle,
      calls: sql<number>`count(*)::int`,
      inputTokens: sql<string>`sum(${usageRecords.inputTokens})`,
      outputTokens: sql<string>`sum(${usageRecords.outputTokens})`,
      costNanoUsd: sql<string>`sum(${usageRecords.costNanoUsd})`,
    })
    .from(usageRecords)
    .innerJoin(agents, eq(agents.id, usageRecords.agentId))
    .where(and(eq(usageRecords.orgId, orgId), gte(usageRecords.createdAt, since), nonWebUsage()))
    .groupBy(usageRecords.agentId, agents.handle);
  return rows.map((r) => ({
    agentId: r.agentId ?? "",
    handle: r.handle,
    calls: r.calls,
    inputTokens: Number(r.inputTokens),
    outputTokens: Number(r.outputTokens),
    costNanoUsd: Number(r.costNanoUsd),
  }));
}

/**
 * Recomputes an agent's spend counter for this month from its usage records
 * (when a budget is set or changed, so earlier spend counts). Open
 * reservations are kept.
 */
export async function resyncBudgetCounter(db: Database, orgId: string, agentId: string, now = new Date()) {
  const spent = await agentSpendThisMonth(db, orgId, agentId, now);
  await db
    .insert(schema.agentBudgetPeriods)
    .values({ orgId, agentId, periodStart: periodOf(now), spentNanoUsd: spent })
    .onConflictDoUpdate({
      target: [schema.agentBudgetPeriods.agentId, schema.agentBudgetPeriods.periodStart],
      set: { spentNanoUsd: spent, updatedAt: now },
    });
}
