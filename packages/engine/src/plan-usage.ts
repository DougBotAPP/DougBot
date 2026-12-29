import { isAccountKind, type PlanUsage, type PlanWindow, type PlanWindowKind } from "@dougbot/adapters";
import { and, type Database, eq, gte, isNull, or, type SQL, schema, sql } from "@dougbot/db";
import { listPriceModelOf, nanoUsdToUsd, planModelCostNanoUsd, summedCostNanoUsd } from "@dougbot/providers";
import { modelLimitOf } from "@dougbot/providers/plans";
import type * as AppApi from "@dougbot/ui/app-api";
import { ACCESS_COLUMNS, canTalkTo, seesAgentDetails, speakerOf } from "./audience";
import { ownSignInProven } from "./brains/select";
import { sha256 } from "./crypto";
import { NotFoundError } from "./errors";
import { groupBy } from "./groups";
import { LISTED_ACCOUNT_STATUSES, servesOf } from "./machine-accounts";
import { can, type Membership, requirePermission } from "./organizations";
import { ownSignInAccount } from "./own-sign-in";
import { ownSignInServes, planAccounts } from "./plan-access";
import { promptCacheBy, promptCacheOf } from "./prompt-cache-usage";
import { agentBudgetsThisMonth, budgetPercent, monthStartUtc } from "./usage";
import { WEB_USAGE_PROVIDER } from "./web-tools";

const { usageRecords, agents, agentRuns, agentConsultations, machines, users } = schema;

/*
 * The usage views (ADR 0063): Configurações › Uso (every plan account by
 * computer, then the API per agent) and an agent's "Uso" tab (its month by
 * account and day, the account it thinks with now). The windows are what the
 * runner last said about each account (`machine_accounts.usage`, and
 * `machines.executors.ownUsage` for a computer's own sign-in); plan tokens
 * say which account they spent (`usage_records.machine_id`,
 * `brain_account_id`). Providers only give the whole account's percentage,
 * so an agent's part of a window is an estimate: that percentage × the
 * agent's share of what the account spent since the window started, weighted
 * by API prices. Everyone sees tokens and percentages; an account's email
 * only its owner; money only `view_usage`.
 */

/** Where usage went that is no plan account: the organization's API. */
const API_SOURCE = "api";
/** An account's key: `machineId:kind:accountId`, or `machineId:kind:computer` for that computer's own sign-in. */
export const sourceKeyOf = (machineId: string, kind: string, accountId: string | null) =>
  `${machineId}:${kind}:${accountId ?? "computer"}`;

/** How long a window is, to know when it started; a provider's own (`other`) has no known length. */
const WINDOW_MINUTES: Partial<Record<PlanWindowKind, number>> = {
  five_hour: 300,
  seven_day: 10_080,
  seven_day_opus: 10_080,
  seven_day_sonnet: 10_080,
  monthly: 30 * 1440,
};
/** A model's own weekly window counts only that model's use. */
const WINDOW_MODEL: Partial<Record<PlanWindowKind, string>> = { seven_day_opus: "opus", seven_day_sonnet: "sonnet" };

export type PlanWindowParts = AppApi.PlanWindowParts;

export type PlanAccountInfo = AppApi.PlanAccountInfo;

export type UseKind = AppApi.PlanUseKind;
const USE_KINDS: readonly UseKind[] = ["handoffs", "people", "routines"];
/** The share of the week (in points of its percent) handoffs must reach, leading the other kinds, to suggest asking the agent directly. */
const HANDOFF_HINT_PERCENT = 30;

export type PlanAccountUsage = AppApi.PlanAccountUsage;

interface Counts {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}
export const tokensOf = (u: Counts) => u.input + u.output + u.cacheRead + u.cacheWrite;

/** What these tokens (an hour's or a day's) would cost through the API, in nano-USD; null for a model without a price. */
export function apiNano(model: string | null, u: Counts): number | null {
  const id = listPriceModelOf(model);
  if (id)
    return summedCostNanoUsd(id, {
      inputTokens: u.input,
      outputTokens: u.output,
      cacheReadTokens: u.cacheRead,
      cacheWriteTokens: u.cacheWrite,
    });
  // A plan model outside the API catalog (OpenCode Go): its list prices, from the provider's own table.
  return planModelCostNanoUsd(model, {
    inputTokens: u.input,
    outputTokens: u.output,
    cacheReadTokens: u.cacheRead,
    cacheWriteTokens: u.cacheWrite,
  });
}

/** Priced rows summed; null when none had a price. */
function equivalentNano(rows: (Counts & { model: string | null })[]) {
  let total: number | null = null;
  for (const r of rows) {
    const e = apiNano(r.model, r);
    if (e !== null) total = (total ?? 0) + e;
  }
  return total;
}

interface UsageRow extends Counts {
  agentId: string;
  /** An account's key, `plan:<kind>` (plan rows from before accounts were recorded) or `api`. */
  key: string;
  plan: boolean;
  machineId: string | null;
  kind: string;
  use: UseKind;
  model: string | null;
  costNano: number;
  /** `YYYY-MM-DD`, or `YYYY-MM-DDTHH` by hour (UTC). */
  bucket: string;
}

async function readUsage(db: Database, orgId: string, since: Date, scope?: SQL, hourly = false): Promise<UsageRow[]> {
  // A literal, never a parameter: Postgres must see the same expression in the select and the group by.
  const fmt = sql.raw(hourly ? `'YYYY-MM-DD"T"HH24'` : `'YYYY-MM-DD'`);
  const bucket = sql<string>`to_char(${usageRecords.createdAt} at time zone 'UTC', ${fmt})`;
  // Literals inline for the same reason as `fmt`. The join is on the runs' primary key.
  const use = sql<UseKind>`case
    when ${usageRecords.runId} is null then 'people'
    when exists (select 1 from ${agentConsultations} where ${agentConsultations.targetRunId} = ${usageRecords.runId}) then 'handoffs'
    when ${agentRuns.background} and ${agentRuns.workId} is null then 'routines'
    when exists (select 1 from ${schema.messages} where ${schema.messages.id} = ${agentRuns.triggerMessageId}
      and ${schema.messages.orgId} = ${agentRuns.orgId} and ${schema.messages.authorType} = 'agent'
      and ${schema.messages.meta} #>> '{notice,kind}' = 'routine_handoff') then 'routines'
    else 'people' end`;
  const rows = await db
    .select({
      agentId: usageRecords.agentId,
      billedTo: usageRecords.billedTo,
      machineId: usageRecords.machineId,
      accountId: usageRecords.brainAccountId,
      provider: usageRecords.provider,
      model: usageRecords.model,
      bucket,
      use,
      input: sql<string>`sum(${usageRecords.inputTokens})`,
      output: sql<string>`sum(${usageRecords.outputTokens})`,
      cacheRead: sql<string>`sum(${usageRecords.cacheReadTokens})`,
      cacheWrite: sql<string>`sum(${usageRecords.cacheWriteTokens})`,
      cost: sql<string>`sum(${usageRecords.costNanoUsd})`,
    })
    .from(usageRecords)
    .leftJoin(agentRuns, eq(agentRuns.id, usageRecords.runId))
    .where(
      and(
        eq(usageRecords.orgId, orgId),
        gte(usageRecords.createdAt, since),
        sql`${usageRecords.agentId} is not null`,
        // A plan's rows, the router's too (they spend its limits), and the agent's own calls: Jev's and the router's
        // on a key are recorded with its id but are no API use of its own (`agentBudgetsThisMonth`).
        or(eq(usageRecords.billedTo, "plan"), eq(usageRecords.kind, "agent")),
        sql`${usageRecords.provider} <> ${WEB_USAGE_PROVIDER}`,
        scope,
      ),
    )
    .groupBy(
      usageRecords.agentId,
      usageRecords.billedTo,
      usageRecords.machineId,
      usageRecords.brainAccountId,
      usageRecords.provider,
      usageRecords.model,
      bucket,
      use,
    );
  return rows.map((r) => {
    const plan = r.billedTo === "plan";
    return {
      agentId: r.agentId ?? "",
      key: !plan ? API_SOURCE : r.machineId ? sourceKeyOf(r.machineId, r.provider, r.accountId) : `plan:${r.provider}`,
      plan,
      machineId: plan ? r.machineId : null,
      kind: r.provider,
      use: r.use,
      model: r.model,
      costNano: Number(r.cost),
      bucket: r.bucket,
      input: Number(r.input),
      output: Number(r.output),
      cacheRead: Number(r.cacheRead),
      cacheWrite: Number(r.cacheWrite),
    };
  });
}

type Context = Awaited<ReturnType<typeof loadContext>>;

async function loadContext(db: Database, orgId: string) {
  const [machineRows, { accounts: accountRows, standIn }, agentRows] = await Promise.all([
    db
      .select({
        id: machines.id,
        name: machines.name,
        pairer: machines.pairedByUserId,
        pairerName: users.name,
        executors: machines.executors,
      })
      .from(machines)
      .leftJoin(users, eq(users.id, machines.pairedByUserId))
      .where(and(eq(machines.orgId, orgId), isNull(machines.deletedAt))),
    planAccounts(db, orgId, LISTED_ACCOUNT_STATUSES),
    db
      .select({
        id: agents.id,
        name: agents.name,
        machineId: agents.machineId,
        brain: agents.brain,
        accountId: agents.brainAccountId,
        ownerId: agents.ownerUserId,
        archivedAt: agents.archivedAt,
        audience: ACCESS_COLUMNS,
      })
      .from(agents)
      .where(eq(agents.orgId, orgId)),
  ]);
  const sameAs = new Map<string, string>();
  const byMachine = groupBy(
    accountRows.map((a) => a.row),
    (r) => r.machineId,
  );
  for (const m of machineRows) {
    const account = ownSignInAccount(m, byMachine.get(m.id) ?? []);
    if (account) sameAs.set(sourceKeyOf(m.id, "claude_code", null), sourceKeyOf(m.id, "claude_code", account.id));
  }
  return {
    machines: new Map(machineRows.map((m) => [m.id, m])),
    accounts: new Map(accountRows.map((a) => [a.row.id, a])),
    sameAs,
    standIn,
    agents: new Map(agentRows.map((a) => [a.id, a])),
  };
}

/** The key a usage row or an agent's account goes by: a computer's own sign-in that is an account, that account's. */
const keyOf = (ctx: Context, key: string) => ctx.sameAs.get(key) ?? key;

/** Usage rows by the keys the views show (`keyOf`). */
const rekeyed = (ctx: Context, rows: UsageRow[]) =>
  ctx.sameAs.size ? rows.map((r) => ({ ...r, key: keyOf(ctx, r.key) })) : rows;

/**
 * The account an agent thinks with today; null on the API, or on a computer's own sign-in that isn't its owner's.
 * With no account picked, where the computer never proved its own sign-in, the account that stands in for it
 * (`accountWithNonePicked`, docs/adr/doug-0009-own-sign-in-falls-to-an-account.md): the one its turns think with.
 */
function currentKey(ctx: Context, agentId: string): string | null {
  const a = ctx.agents.get(agentId);
  if (!a || a.archivedAt || !a.machineId || !isAccountKind(a.brain)) return null;
  // A computer's own sign-in thinks only for the agents of the person who connected it (ADR 0059 §3).
  const machine = ctx.machines.get(a.machineId);
  const ownServes = Boolean(machine) && ownSignInServes({ pairedByUserId: machine?.pairer ?? null }, a.ownerId);
  if (
    !a.accountId &&
    machine &&
    machine.executors?.mode !== "system" &&
    !(ownServes && ownSignInProven(machine.executors, a.brain))
  ) {
    const pick = ctx.standIn(a.machineId, a.brain, a.ownerId);
    if (pick) return sourceKeyOf(a.machineId, a.brain, pick.id);
  }
  if (!a.accountId && !ownServes) return null;
  return keyOf(ctx, sourceKeyOf(a.machineId, a.brain, a.accountId));
}

interface FoundAccount {
  info: PlanAccountInfo;
  usage: PlanUsage | null;
}

/** An account by its key, as the viewer (null: nobody) may see it, with its last windows; null once it is gone. */
function accountOf(ctx: Context, key: string, viewerId: string | null): FoundAccount | null {
  const [machineId = "", kind, ref] = key.split(":");
  const machine = ctx.machines.get(machineId);
  if (!machine || !isAccountKind(kind)) return null;
  if (ref === "computer") {
    return {
      info: {
        key,
        machineId,
        machineName: machine.name,
        kind,
        accountId: null,
        label: null,
        plan: kind === "claude_code" ? (machine.executors?.claude?.plan ?? null) : null,
        provider: null,
        ownerName: machine.pairerName,
        mine: viewerId !== null && machine.pairer === viewerId,
        email: null,
        signedOut: kind === "claude_code" && machine.executors?.claude?.loggedIn === false,
        serves: null,
        seat: null,
      },
      usage: machine.executors?.ownUsage?.[kind] ?? null,
    };
  }
  const found = ref ? ctx.accounts.get(ref) : undefined;
  if (!found || found.row.machineId !== machineId || found.row.kind !== kind) return null;
  const { row, ownerName } = found;
  const mine = viewerId !== null && row.createdBy === viewerId;
  return {
    info: {
      key,
      machineId,
      machineName: machine.name,
      kind,
      accountId: row.id,
      label: row.label,
      plan: row.plan,
      provider: row.provider,
      ownerName,
      mine,
      email: mine ? row.email : null,
      signedOut: row.status === "signed_out",
      serves: servesOf(row.serves),
      seat:
        row.email && !row.provider
          ? sha256(
              `${row.orgId}:${row.machineId}:${row.kind}:${row.email.toLowerCase()}:${row.providerOrgId ?? ""}`,
            ).slice(0, 24)
          : null,
    },
    usage: row.usage ?? null,
  };
}

/** When a window started: `minutes` before it resets (unknown reset: the last `minutes`); null for an unknown length. */
function windowStart(w: PlanWindow, now: number): number | null {
  const minutes = WINDOW_MINUTES[w.kind];
  if (!minutes) return null;
  const start = (w.resetsAt ? Date.parse(w.resetsAt) : now) - minutes * 60_000;
  return Number.isFinite(new Date(start).getTime()) ? start : null;
}

const windowReset = (w: PlanWindow, now: number) => w.usedPercent <= 0 || (w.resetsAt && Date.parse(w.resetsAt) <= now);

/** Price the account's rows once for both the agent and use-kind shares of this window. */
function windowShares(w: PlanWindow, hourly: UsageRow[], now: number) {
  const start = windowStart(w, now);
  if (start === null) return null;
  const from = new Date(start).toISOString().slice(0, 13);
  const only = WINDOW_MODEL[w.kind];
  const rows = windowReset(w, now)
    ? []
    : hourly
        .filter((r) => r.bucket >= from && (!only || r.model?.includes(only)))
        .map((r) => ({ agentId: r.agentId, use: r.use, tokens: tokensOf(r), nano: apiNano(r.model, r) }));
  // A model without a price (Codex with no model chosen is stored as `codex`) weighs its tokens at the window's
  // average priced rate: a price is thousands of nano-USD per token, so a bare token count would weigh nothing.
  let pricedNano = 0;
  let pricedTokens = 0;
  for (const r of rows) {
    if (r.nano === null) continue;
    pricedNano += r.nano;
    pricedTokens += r.tokens;
  }
  const rate = pricedTokens > 0 ? pricedNano / pricedTokens : 1;
  const agents = new Map<string, number>(),
    kinds = new Map<UseKind, number>();
  let total = 0;
  for (const r of rows) {
    const weight = r.nano ?? r.tokens * rate;
    agents.set(r.agentId, (agents.get(r.agentId) ?? 0) + weight);
    kinds.set(r.use, (kinds.get(r.use) ?? 0) + weight);
    total += weight;
  }
  const parts = (weights: Map<string, number>) =>
    [...weights]
      .map(([id, weight]) => ({ id, percent: Math.round(((w.usedPercent * weight) / total) * 10) / 10 }))
      .filter((p) => p.percent > 0)
      .sort((a, b) => b.percent - a.percent);
  return { agents: parts(agents), kinds: parts(kinds), rows };
}

/** One account is exact, including its terminal alias. For a batch, group the candidates by canonical key afterwards. */
function planScope(ctx: Context, plans: PlanAccountInfo[], since: Date) {
  const { machineId, provider, brainAccountId, billedTo, createdAt } = usageRecords;
  const single = plans.length === 1 ? plans[0] : undefined;
  const terminal = (a: PlanAccountInfo) => keyOf(ctx, sourceKeyOf(a.machineId, a.kind, null)) === a.key;
  const ids = new Set<string>();
  for (const a of plans) {
    if (a.accountId) ids.add(a.accountId);
    if (terminal(a)) ids.add(a.machineId);
  }
  // Index candidates only. Computers and accounts can have identical UUIDs. readUsage keeps the exact instant.
  return and(
    eq(billedTo, "plan"),
    sql`${machineId} is not null`,
    sql`coalesce(${brainAccountId}, ${machineId}) = any(${`{${[...ids].join(",")}}`}::uuid[])`,
    sql`(${createdAt} at time zone 'UTC')::date >= (${since.toISOString()}::timestamptz at time zone 'UTC')::date`,
    single && eq(machineId, single.machineId),
    single && eq(provider, single.kind),
    single &&
      or(
        single.accountId ? eq(brainAccountId, single.accountId) : undefined,
        terminal(single) ? isNull(brainAccountId) : undefined,
      ),
  );
}

/** Only accounts with estimates need hourly rows. ADR 0063 rounds the first bucket down to the UTC hour. */
async function hourlySince(db: Database, ctx: Context, orgId: string, accounts: FoundAccount[], now: Date) {
  let earliest = Infinity;
  const plans: PlanAccountInfo[] = [];
  for (const { info, usage } of accounts) {
    let start = Infinity;
    for (const w of usage?.windows ?? []) {
      if (!windowReset(w, now.getTime())) start = Math.min(start, windowStart(w, now.getTime()) ?? Infinity);
    }
    if (!Number.isFinite(start)) continue;
    earliest = Math.min(earliest, start);
    plans.push(info);
  }
  if (!plans.length) return [];
  const since = new Date(Math.max(Math.floor(earliest / 3_600_000) * 3_600_000, now.getTime() - 32 * 86_400_000));
  return rekeyed(ctx, await readUsage(db, orgId, since, planScope(ctx, plans, since), true));
}

/** Keep only live model limits. Archived agents retain their names on earlier calls. */
function usageForView(
  ctx: Context,
  usage: PlanUsage | null,
  rows: UsageRow[],
  hourly: UsageRow[],
  now: number,
  mayTalk: (agentId: string) => boolean,
): Pick<PlanAccountUsage, "usage" | "kinds" | "hint"> {
  const windows = (usage?.windows ?? []).map((w) => ({ w, shares: windowShares(w, hourly, now) }));
  let reading: PlanAccountUsage["usage"] = null;
  if (usage) {
    const { models = {}, ...rest } = usage;
    const held = Object.entries(models).filter(([id]) => modelLimitOf(models, id, now));
    reading = {
      ...rest,
      windows: windows.map(({ w, shares }) => ({
        ...w,
        agents:
          shares?.agents.map(({ id, percent }) => ({ agentId: id, name: ctx.agents.get(id)?.name ?? "", percent })) ??
          null,
      })),
      ...(held.length > 0 ? { models: Object.fromEntries(held) } : {}),
    };
  }
  // Prefer the weekly split, otherwise the first window with parts.
  const parted = windows.filter((p) => p.shares?.kinds.length);
  const shown = parted.find((p) => p.w.kind === "seven_day") ?? parted[0];
  const percentOf = (kind: UseKind) => (shown ? (shown.shares?.kinds.find((p) => p.id === kind)?.percent ?? 0) : null);
  const kinds = USE_KINDS.map((kind) => ({
    kind,
    tokens: rows.filter((r) => r.use === kind).reduce((s, r) => s + tokensOf(r), 0),
    percent: percentOf(kind),
  })).filter((k) => k.tokens > 0 || (k.percent ?? 0) > 0);
  const handoffs = percentOf("handoffs") ?? 0;
  // The hint's words say "this week": another window's lead says nothing about the week.
  const leads =
    shown?.w.kind === "seven_day" &&
    handoffs >= HANDOFF_HINT_PERCENT &&
    handoffs >= (percentOf("people") ?? 0) &&
    handoffs >= (percentOf("routines") ?? 0);
  if (!leads) return { usage: reading, kinds, hint: null };
  const handed = new Map<string, number>();
  for (const r of shown.shares?.rows ?? [])
    if (r.use === "handoffs") handed.set(r.agentId, (handed.get(r.agentId) ?? 0) + r.tokens);
  const top = [...handed].sort((a, b) => b[1] - a[1])[0]?.[0];
  return { usage: reading, kinds, hint: top && mayTalk(top) ? { kind: "handoffs", agentId: top } : null };
}

/** Who the viewer may message among the workspace's agents (null viewer: nobody). */
function talkableBy(ctx: Context, viewer: string | null, membership: Membership | null) {
  if (viewer === null) return () => false;
  const speaker = speakerOf(membership);
  return (agentId: string) => {
    const a = ctx.agents.get(agentId);
    return !!a && !a.archivedAt && canTalkTo(a.audience, viewer, speaker);
  };
}

/** Resolve each agent once. Include current users even before the first charged call. */
const currentAgents = (ctx: Context) => groupBy(ctx.agents.keys(), (id) => currentKey(ctx, id) ?? undefined);

function accountUsage(
  ctx: Context,
  { info, usage }: FoundAccount,
  money: boolean,
  rows: UsageRow[],
  hourly: UsageRow[],
  using: string[],
  now: Date,
  mayTalk: (agentId: string) => boolean,
): PlanAccountUsage {
  const usingNow = new Set(using);
  const tokens = new Map<string, number>();
  for (const r of rows) tokens.set(r.agentId, (tokens.get(r.agentId) ?? 0) + tokensOf(r));
  for (const id of usingNow) if (!tokens.has(id)) tokens.set(id, 0);
  const list = [...tokens]
    .map(([agentId, n]) => ({
      agentId,
      name: ctx.agents.get(agentId)?.name ?? "",
      tokens: n,
      now: usingNow.has(agentId),
    }))
    .sort((a, b) => b.tokens - a.tokens || Number(b.now) - Number(a.now) || a.name.localeCompare(b.name));
  const equivalent = money ? equivalentNano(rows) : null;
  return {
    ...info,
    agents: list,
    monthTokens: list.reduce((s, a) => s + a.tokens, 0),
    ...usageForView(ctx, usage, rows, hourly, now.getTime(), mayTalk),
    ...(money ? { equivalentUsd: equivalent === null ? null : nanoUsdToUsd(equivalent) } : {}),
  };
}

// ── Configurações › Uso ──────────────────────────────────────────────────────

export type ApiAgentUsage = AppApi.ApiAgentUsage;

/** An agent's API month as Uso shows it: tokens and budget use for everyone, money only with `view_usage`. */
const apiUsageOf = (
  agentId: string,
  name: string,
  tokens: number,
  b: { spentNanoUsd: number; budgetNanoUsd: number; isDefault: boolean },
  money: boolean,
): ApiAgentUsage => ({
  agentId,
  name,
  tokens,
  budgetPercent: budgetPercent(b.spentNanoUsd, b.budgetNanoUsd),
  ...(money
    ? { costUsd: nanoUsdToUsd(b.spentNanoUsd), budgetUsd: nanoUsdToUsd(b.budgetNanoUsd), budgetIsDefault: b.isDefault }
    : {}),
});

export type OrgCostBreakdown = AppApi.OrgCostBreakdown;

export type OrgPlanUsageView = AppApi.OrgPlanUsageView;

async function readCostBreakdown(db: Database, orgId: string, since: Date): Promise<OrgCostBreakdown> {
  const isFree = sql<boolean>`${usageRecords.costNanoUsd} = 0`;
  const rows = await db
    .select({
      billedTo: usageRecords.billedTo,
      model: usageRecords.model,
      isFree,
      calls: sql<number>`count(*)::int`,
      input: sql<string>`coalesce(sum(${usageRecords.inputTokens}), 0)`,
      output: sql<string>`coalesce(sum(${usageRecords.outputTokens}), 0)`,
      cacheRead: sql<string>`coalesce(sum(${usageRecords.cacheReadTokens}), 0)`,
      cacheWrite: sql<string>`coalesce(sum(${usageRecords.cacheWriteTokens}), 0)`,
      cost: sql<string>`coalesce(sum(${usageRecords.costNanoUsd}), 0)`,
    })
    .from(usageRecords)
    .where(
      and(
        eq(usageRecords.orgId, orgId),
        gte(usageRecords.createdAt, since),
        sql`${usageRecords.provider} <> ${WEB_USAGE_PROVIDER}`,
      ),
    )
    .groupBy(usageRecords.billedTo, usageRecords.model, isFree);

  let planEquivalentNano: number | null = null;
  let subscriptionTokens = 0;
  let subscriptionCalls = 0;
  let paidApiNano = 0;
  let paidCreditsNano = 0;
  let platformNano = 0;
  let paidTokens = 0;
  let paidCalls = 0;
  let freeModelsTokens = 0;
  let freeModelsCalls = 0;

  for (const r of rows) {
    const counts: Counts = {
      input: Number(r.input),
      output: Number(r.output),
      cacheRead: Number(r.cacheRead),
      cacheWrite: Number(r.cacheWrite),
    };
    const tokens = tokensOf(counts);
    const calls = Number(r.calls);
    const costNano = Number(r.cost);

    if (r.billedTo === "plan") {
      subscriptionTokens += tokens;
      subscriptionCalls += calls;
      const eqNano = apiNano(r.model, counts);
      if (eqNano !== null) planEquivalentNano = (planEquivalentNano ?? 0) + eqNano;
      continue;
    }

    if (r.isFree || costNano === 0) {
      freeModelsTokens += tokens;
      freeModelsCalls += calls;
      continue;
    }

    paidTokens += tokens;
    paidCalls += calls;
    if (r.billedTo === "wallet" || r.billedTo === "house") {
      paidCreditsNano += costNano;
    } else if (r.billedTo === "platform") {
      platformNano += costNano;
    } else {
      paidApiNano += costNano;
    }
  }

  const apiEquivalentUsd =
    subscriptionCalls === 0 ? 0 : planEquivalentNano === null ? null : nanoUsdToUsd(planEquivalentNano);

  return {
    apiEquivalentUsd,
    subscriptionTokens,
    subscriptionCalls,
    paidActualUsd: nanoUsdToUsd(paidApiNano + paidCreditsNano),
    paidApiUsd: nanoUsdToUsd(paidApiNano),
    paidCreditsUsd: nanoUsdToUsd(paidCreditsNano),
    ...(platformNano > 0 ? { platformUsd: nanoUsdToUsd(platformNano) } : {}),
    paidTokens,
    paidCalls,
    freeModelsTokens,
    freeModelsCalls,
  };
}

export async function orgPlanUsage(
  db: Database,
  userId: string,
  orgId: string,
  now = new Date(),
): Promise<OrgPlanUsageView> {
  const membership = await requirePermission(db, userId, orgId, "read");
  const money = can(membership, "view_usage");
  const since = monthStartUtc(now);
  const [ctx, read, budgets] = await Promise.all([
    loadContext(db, orgId),
    readUsage(db, orgId, since),
    agentBudgetsThisMonth(db, orgId, now),
  ]);
  const month = rekeyed(ctx, read);
  const keys = new Set<string>();
  for (const { row } of ctx.accounts.values()) keys.add(sourceKeyOf(row.machineId, row.kind, row.id));
  for (const r of month) if (r.machineId) keys.add(r.key);
  const using = currentAgents(ctx);
  for (const key of using.keys()) keys.add(key);
  const found = [...keys].flatMap((k) => accountOf(ctx, k, userId) ?? []);
  const mayTalk = talkableBy(ctx, userId, membership);
  const [hourly, costBreakdown] = await Promise.all([
    hourlySince(db, ctx, orgId, found, now),
    money ? readCostBreakdown(db, orgId, since) : Promise.resolve(undefined),
  ]);
  const monthly = groupBy(month, (r) => r.key);
  const hours = groupBy(hourly, (r) => r.key);
  const accounts = found
    .map((a) =>
      accountUsage(
        ctx,
        a,
        money,
        monthly.get(a.info.key) ?? [],
        hours.get(a.info.key) ?? [],
        using.get(a.info.key) ?? [],
        now,
        mayTalk,
      ),
    )
    .sort(
      (a, b) =>
        a.machineName.localeCompare(b.machineName) ||
        a.machineId.localeCompare(b.machineId) ||
        b.monthTokens - a.monthTokens ||
        a.key.localeCompare(b.key),
    );

  const apiTokens = new Map<string, number>();
  for (const r of month) if (!r.plan) apiTokens.set(r.agentId, (apiTokens.get(r.agentId) ?? 0) + tokensOf(r));
  // Without `view_usage`, only the agents whose details the viewer sees (`seesAgentDetails`).
  const seen = money
    ? null
    : new Set(
        [...ctx.agents.values()].filter((a) => seesAgentDetails(a.audience, userId, membership)).map((a) => a.id),
      );
  const api = [...budgets]
    .filter(([id, b]) => (b.spentNanoUsd > 0 || (apiTokens.get(id) ?? 0) > 0) && (!seen || seen.has(id)))
    .map(([agentId, b]) =>
      apiUsageOf(agentId, ctx.agents.get(agentId)?.name ?? "", apiTokens.get(agentId) ?? 0, b, money),
    )
    .sort((a, b) => b.budgetPercent - a.budgetPercent || b.tokens - a.tokens || a.name.localeCompare(b.name));
  const cacheByAgent = promptCacheBy(month, (r) => (!seen || seen.has(r.agentId) ? r.agentId : null)).map((g) => ({
    agentId: g.key,
    name: ctx.agents.get(g.key)?.name ?? "",
    ...g.cache,
  }));
  return {
    month: since.toISOString().slice(0, 7),
    money,
    accounts,
    api,
    cache: promptCacheOf(month),
    cacheByAgent,
    cacheByModel: cacheByModelOf(month),
    ...(costBreakdown ? { costBreakdown } : {}),
  };
}

/** The prompt cache per model; rows with no model recorded go under `""`. */
const cacheByModelOf = (rows: UsageRow[]) =>
  promptCacheBy(rows, (r) => r.model ?? "").map((g) => ({ model: g.key, ...g.cache }));

// ── The agent's "Uso" tab ────────────────────────────────────────────────────

export type AgentUsageSource = AppApi.AgentUsageSource;

export type AgentPlanUsageView = AppApi.AgentPlanUsageView;

export async function agentPlanUsage(
  db: Database,
  userId: string,
  orgId: string,
  agentId: string,
  now = new Date(),
): Promise<AgentPlanUsageView> {
  return (await agentUsageFor(db, userId, orgId, agentId, now)).view;
}

/**
 * The agent's "Uso" tab as `viewer` sees it (null: nobody, so no money), with the brain it thinks with and its API
 * month against its budget (null: an archived agent has none). A viewer must be able to read the workspace.
 */
export async function agentUsageFor(
  db: Database,
  viewer: string | null,
  orgId: string,
  agentId: string,
  now = new Date(),
  /**
   * What thinks for the agent in this run when it isn't its own setting: the right hand with a person's own AI
   * (`thinkingAgent`, ADR 0137 §11). Its plan is then the one shown as now, and its brain the one said.
   */
  thinks?: { brain: string; machineId: string | null; accountId: string | null; ownerId: string | null },
): Promise<{ view: AgentPlanUsageView; brain: string; api: ApiAgentUsage | null }> {
  const since = monthStartUtc(now);
  const membership = viewer === null ? null : await requirePermission(db, viewer, orgId, "read");
  const money = can(membership, "view_usage");
  const [loaded, read, budgets] = await Promise.all([
    loadContext(db, orgId),
    readUsage(db, orgId, since, eq(usageRecords.agentId, agentId)),
    agentBudgetsThisMonth(db, orgId, now, agentId),
  ]);
  const own = loaded.agents.get(agentId);
  if (!own) throw new NotFoundError("Agent not found");
  // A copy: the loaded context may be shared with other reads.
  const ctx: Context = thinks
    ? { ...loaded, agents: new Map(loaded.agents).set(agentId, { ...own, ...thinks }) }
    : loaded;
  const rows = rekeyed(ctx, read);

  const total = rows.reduce((s, r) => s + tokensOf(r), 0);
  const curKey = currentKey(ctx, agentId);
  const groups = groupBy(rows, (r) => r.key);
  if (curKey && !groups.has(curKey)) groups.set(curKey, []);
  const budget = budgets.get(agentId);
  let equivalent: number | null = null;
  const sources: AgentUsageSource[] = [...groups].map(([key, list]) => {
    const tokens = list.reduce((s, r) => s + tokensOf(r), 0);
    const base = {
      key,
      tokens,
      share: total > 0 ? Math.round((tokens / total) * 1000) / 10 : 0,
      lastDay: list.reduce<string | null>((latest, r) => (!latest || r.bucket > latest ? r.bucket : latest), null),
      now: key === curKey,
    };
    if (key === API_SOURCE) {
      const cost = list.reduce((n, r) => n + r.costNano, 0);
      return {
        ...base,
        type: "api" as const,
        kind: null,
        account: null,
        removed: false,
        ...(budget ? { budgetPercent: budgetPercent(budget.spentNanoUsd, budget.budgetNanoUsd) } : {}),
        ...(money ? { costUsd: nanoUsdToUsd(cost) } : {}),
      };
    }
    const nano = equivalentNano(list);
    if (nano !== null) equivalent = (equivalent ?? 0) + nano;
    const account = accountOf(ctx, key, viewer)?.info ?? null;
    return {
      ...base,
      type: "plan" as const,
      kind: account?.kind ?? list.map((r) => r.kind).find(isAccountKind) ?? null,
      account,
      removed: !account && list.some((r) => r.machineId !== null),
      ...(money ? { equivalentUsd: nano === null ? null : nanoUsdToUsd(nano) } : {}),
    };
  });
  // Now first, then the biggest; a plan before the API on a tie.
  sources.sort(
    (a, b) =>
      Number(b.now) - Number(a.now) ||
      b.tokens - a.tokens ||
      Number(a.type === "api") - Number(b.type === "api") ||
      a.key.localeCompare(b.key),
  );

  const perDay = new Map<string, Record<string, number>>();
  for (const r of rows) {
    const day = perDay.get(r.bucket) ?? {};
    day[r.key] = (day[r.key] ?? 0) + tokensOf(r);
    perDay.set(r.bucket, day);
  }
  const days: AgentPlanUsageView["days"] = [];
  for (let t = since.getTime(); t <= now.getTime(); t += 86_400_000) {
    const date = new Date(t).toISOString().slice(0, 10);
    days.push({ date, tokens: perDay.get(date) ?? {} });
  }

  // The account it thinks with now: every agent's use of it, for its windows and who shares it.
  const found = curKey ? accountOf(ctx, curKey, viewer) : null;
  let current: PlanAccountUsage | null = null;
  if (found) {
    const [month, hourly] = await Promise.all([
      readUsage(db, orgId, since, planScope(ctx, [found.info], since)),
      hourlySince(db, ctx, orgId, [found], now),
    ]);
    current = accountUsage(
      ctx,
      found,
      money,
      month,
      hourly,
      currentAgents(ctx).get(found.info.key) ?? [],
      now,
      talkableBy(ctx, viewer, membership),
    );
  }
  const view: AgentPlanUsageView = {
    month: since.toISOString().slice(0, 7),
    money,
    tokens: total,
    ...(money ? { equivalentUsd: equivalent === null ? null : nanoUsdToUsd(equivalent) } : {}),
    sources,
    days,
    current,
    cache: promptCacheOf(rows),
    cacheByModel: cacheByModelOf(rows),
  };
  const agent = ctx.agents.get(agentId);
  const apiTokens = sources.find((s) => s.type === "api")?.tokens ?? 0;
  return {
    view,
    brain: agent?.brain ?? "model",
    api: budget ? apiUsageOf(agentId, agent?.name ?? "", apiTokens, budget, money) : null,
  };
}
