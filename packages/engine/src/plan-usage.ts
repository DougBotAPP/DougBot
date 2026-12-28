import {
  type AccountKind,
  isAccountKind,
  type PlanUsage,
  type PlanWindow,
  type PlanWindowKind,
} from "@dougbot/adapters";
import { and, type Database, eq, gte, inArray, isNull, rowsOf, schema, sql } from "@dougbot/db";
import { listPriceModelOf, nanoUsdToUsd, planModelCostNanoUsd, summedCostNanoUsd } from "@dougbot/providers";
import { modelLimitOf } from "@dougbot/providers/plans";
import type * as AppApi from "@dougbot/ui/app-api";
import { agentIdsWithDetails, canTalkTo, speakerFor } from "./audience";
import { ownSignInProven, pickOwnSignInStandIn } from "./brains/select";
import { sha256 } from "./crypto";
import { NotFoundError } from "./errors";
import { LISTED_ACCOUNT_STATUSES, type PlanServes, servesOf } from "./machine-accounts";
import { requirePermission } from "./organizations";
import { ownSignInAccount } from "./own-sign-in";
import { accountServes, ownSignInServes } from "./plan-access";
import { type PromptCacheStats, promptCacheBy, promptCacheOf } from "./prompt-cache-usage";
import { agentBudgetsThisMonth, budgetPercent, canViewCost, monthStartUtc } from "./usage";
import { WEB_USAGE_PROVIDER } from "./web-tools";

const { usageRecords, agents, agentRuns, agentConsultations, machines, machineAccounts, users } = schema;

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

export interface PlanWindowParts extends PlanWindow {
  /** Each agent's estimated part of `usedPercent`, biggest first; null for a window of unknown length (no estimate). */
  agents: { agentId: string; name: string; percent: number }[] | null;
}

export interface PlanAccountInfo {
  key: string;
  machineId: string;
  machineName: string;
  kind: AccountKind;
  /** Null: the computer's own sign-in ("Conta deste computador"). */
  accountId: string | null;
  /** Null for the computer's own sign-in (the app names it). */
  label: string | null;
  plan: string | null;
  /** A key account's coding plan (`zai`, `kimi`…). */
  provider: string | null;
  /** Whose it is: its owner, or the person who connected the computer for its own sign-in. */
  ownerName: string | null;
  /** The viewer owns it. */
  mine: boolean;
  /** Its owner's eyes only. */
  email: string | null;
  signedOut: boolean;
  /** Who it thinks for (ADR 0059 §3); null for the computer's own sign-in, which thinks for its pairer's agents. */
  serves: PlanServes | null;
  /**
   * The same seat signed in on one computer by anyone in the workspace (its maker, plan and email, opaque): logins with
   * one `seat` are one account, whoever connected them. Per computer, as "Quem usa" changes a computer's logins
   * (`sameLogins`). Null where that isn't known (a key, or no email yet).
   */
  seat: string | null;
}

/**
 * What a plan's use was for: work one agent handed another (the run a consultation started), a routine's run (in the
 * background, no long work behind it), or the rest, people's conversations (calls with no run too: the router).
 */
export type UseKind = "handoffs" | "people" | "routines";
const USE_KINDS: readonly UseKind[] = ["handoffs", "people", "routines"];
/** The share of the week (in points of its percent) handoffs must reach, leading the other kinds, to suggest asking the agent directly. */
const HANDOFF_HINT_PERCENT = 30;

export interface PlanAccountUsage extends PlanAccountInfo {
  /**
   * The plan's windows as last reported, each with the agents' parts, and the models at a limit of their own that
   * still hold (`models`: the quota per model, which the windows can't show); null: not known yet.
   */
  usage: (Omit<PlanUsage, "windows"> & { windows: PlanWindowParts[] }) | null;
  /** This month per agent, biggest first; `now`: the agent thinks with this account today. */
  agents: { agentId: string; name: string; tokens: number; now: boolean }[];
  monthTokens: number;
  /**
   * This month's tokens by what they were for, with each kind's estimated part of the window the agents' list splits
   * (the week, else the first with parts; null: none has parts). Kinds with neither are left out.
   */
  kinds: { kind: UseKind; tokens: number; percent: number | null }[];
  /**
   * Handoffs between agents led the week with at least 30 points: the agent that took most of that handed work,
   * for the viewer to ask directly. Null otherwise, or when the viewer may not talk to it.
   */
  hint: { kind: "handoffs"; agentId: string } | null;
  /** `view_usage` only: what the month's tokens would cost through the API; null when no model has a price. */
  equivalentUsd?: number | null;
}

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

async function readUsage(
  db: Database,
  orgId: string,
  since: Date,
  opts: { agentId?: string; hourly?: boolean; planOnly?: boolean } = {},
): Promise<UsageRow[]> {
  // Pre-aggregate usage_records per (dimensions, run_id) first so each distinct run_id evaluates
  // the consultation and routine-handoff EXISTS checks once instead of once per model call, and
  // bound messages.created_at around agent_runs.created_at so Postgres prunes monthly partitions.
  const fmt = sql.raw(opts.hourly ? `'YYYY-MM-DD"T"HH24'` : `'YYYY-MM-DD'`);
  const sinceIso = since.toISOString();
  const rows = rowsOf<{
    agentId: string | null;
    billedTo: string;
    machineId: string | null;
    accountId: string | null;
    provider: string;
    model: string | null;
    bucket: string;
    use: UseKind;
    input: string;
    output: string;
    cacheRead: string;
    cacheWrite: string;
    cost: string;
  }>(
    await db.execute(sql`with agg as materialized (
      select
        u.agent_id,
        u.billed_to,
        u.machine_id,
        u.brain_account_id,
        u.provider,
        u.model,
        to_char(u.created_at at time zone 'UTC', ${fmt}) as bucket,
        u.run_id,
        sum(u.input_tokens) as input_tokens,
        sum(u.output_tokens) as output_tokens,
        sum(u.cache_read_tokens) as cache_read_tokens,
        sum(u.cache_write_tokens) as cache_write_tokens,
        sum(u.cost_nano_usd) as cost_nano_usd
      from ${usageRecords} u
      where u.org_id = ${orgId}::uuid
        and u.created_at >= ${sinceIso}::timestamptz
        and u.agent_id is not null
        -- A plan's rows, the router's too (they spend its limits), and the agent's own calls: Jev's and the router's
        -- on a key are recorded with its id but are no API use of its own (agentBudgetsThisMonth).
        and (u.billed_to = 'plan' or u.kind = 'agent')
        and u.provider <> ${WEB_USAGE_PROVIDER}
        ${opts.agentId ? sql`and u.agent_id = ${opts.agentId}::uuid` : sql``}
        ${opts.planOnly ? sql`and u.billed_to = 'plan'` : sql``}
      group by 1, 2, 3, 4, 5, 6, 7, 8
    )
    select
      a.agent_id as "agentId",
      a.billed_to as "billedTo",
      a.machine_id as "machineId",
      a.brain_account_id as "accountId",
      a.provider as "provider",
      a.model as "model",
      a.bucket as "bucket",
      case
        when a.run_id is null then 'people'
        when exists (select 1 from ${agentConsultations} c where c.target_run_id = a.run_id) then 'handoffs'
        when r.background and r.work_id is null then 'routines'
        when r.id is not null and exists (
          select 1 from ${schema.messages} m
          where m.id = r.trigger_message_id
            and m.org_id = r.org_id
            and m.created_at >= r.created_at - interval '7 days'
            and m.created_at <= r.created_at + interval '1 minute'
            and m.author_type = 'agent'
            and m.meta #>> '{notice,kind}' = 'routine_handoff'
        ) then 'routines'
        else 'people'
      end as "use",
      sum(a.input_tokens)::text as "input",
      sum(a.output_tokens)::text as "output",
      sum(a.cache_read_tokens)::text as "cacheRead",
      sum(a.cache_write_tokens)::text as "cacheWrite",
      sum(a.cost_nano_usd)::text as "cost"
    from agg a
    left join ${agentRuns} r on r.id = a.run_id
    group by 1, 2, 3, 4, 5, 6, 7, 8`),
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

interface Context {
  machines: Map<
    string,
    {
      name: string;
      pairer: string | null;
      pairerName: string | null;
      own: Partial<Record<AccountKind, PlanUsage>>;
      claudePlan: string | null;
      claudeOut: boolean;
      executors: schema.MachineExecutors | null;
    }
  >;
  accounts: Map<string, { row: typeof machineAccounts.$inferSelect; ownerName: string | null }>;
  /** Active queue accounts grouped by `${machineId}:${kind}`, pre-sorted once by `(createdAt, id)`. */
  queueAccountsByMachineKind: Map<string, (typeof machineAccounts.$inferSelect)[]>;
  /** Memoized `currentKey(ctx, agentId)` per agent. */
  currentKeyCache: Map<string, string | null>;
  /**
   * A computer's own sign-in's key → the key of the account it is (`ownSignInAccount`): the same Claude account
   * added there by the person who connected the computer is one row, never two
   * (docs/adr/doug-0009-own-sign-in-falls-to-an-account.md, addendum 2026-11-27).
   */
  sameAs: Map<string, string>;
  agents: Map<
    string,
    {
      name: string;
      machineId: string | null;
      brain: string;
      accountId: string | null;
      ownerId: string | null;
      archived: boolean;
      audience: Pick<
        typeof agents.$inferSelect,
        "audienceMode" | "audienceUserIds" | "audienceRoleIds" | "ownerUserId"
      >;
    }
  >;
}

async function loadContext(db: Database, orgId: string): Promise<Context> {
  const [machineRows, accountRows, agentRows] = await Promise.all([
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
    db
      .select({ row: machineAccounts, ownerName: users.name })
      .from(machineAccounts)
      .leftJoin(users, eq(users.id, machineAccounts.createdBy))
      .where(and(eq(machineAccounts.orgId, orgId), inArray(machineAccounts.status, LISTED_ACCOUNT_STATUSES))),
    db
      .select({
        id: agents.id,
        name: agents.name,
        machineId: agents.machineId,
        brain: agents.brain,
        accountId: agents.brainAccountId,
        ownerId: agents.ownerUserId,
        archivedAt: agents.archivedAt,
        audience: {
          audienceMode: agents.audienceMode,
          audienceUserIds: agents.audienceUserIds,
          audienceRoleIds: agents.audienceRoleIds,
          ownerUserId: agents.ownerUserId,
        },
      })
      .from(agents)
      .where(eq(agents.orgId, orgId)),
  ]);
  const sameAs = new Map<string, string>();
  const allAccountRows = accountRows.map((a) => a.row);
  for (const m of machineRows) {
    const account = ownSignInAccount(m, allAccountRows);
    if (account) sameAs.set(sourceKeyOf(m.id, "claude_code", null), sourceKeyOf(m.id, "claude_code", account.id));
  }
  const queueAccountsByMachineKind = new Map<string, (typeof machineAccounts.$inferSelect)[]>();
  for (const row of allAccountRows) {
    if (row.status !== "active" || row.accountRole !== "queue") continue;
    const groupKey = `${row.machineId}:${row.kind}`;
    let list = queueAccountsByMachineKind.get(groupKey);
    if (!list) {
      list = [];
      queueAccountsByMachineKind.set(groupKey, list);
    }
    list.push(row);
  }
  for (const list of queueAccountsByMachineKind.values()) {
    list.sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime() || x.id.localeCompare(y.id));
  }
  return {
    machines: new Map(
      machineRows.map((m) => [
        m.id,
        {
          name: m.name,
          pairer: m.pairer,
          pairerName: m.pairerName,
          own: m.executors?.ownUsage ?? {},
          claudePlan: m.executors?.claude?.plan ?? null,
          claudeOut: m.executors?.claude?.loggedIn === false,
          executors: m.executors ?? null,
        },
      ]),
    ),
    accounts: new Map(accountRows.map((a) => [a.row.id, a])),
    queueAccountsByMachineKind,
    currentKeyCache: new Map(),
    sameAs,
    agents: new Map(
      agentRows.map((a) => [
        a.id,
        {
          name: a.name,
          machineId: a.machineId,
          brain: a.brain,
          accountId: a.accountId,
          ownerId: a.ownerId,
          archived: a.archivedAt !== null,
          audience: a.audience,
        },
      ]),
    ),
  };
}

/** The key a usage row or an agent's account goes by: a computer's own sign-in that is an account, that account's. */
const keyOf = (ctx: Context, key: string) => ctx.sameAs.get(key) ?? key;

/** Usage rows by the keys the views show (`keyOf`). */
const rekeyed = (ctx: Context, rows: UsageRow[]) =>
  ctx.sameAs.size === 0 ? rows : rows.map((r) => (ctx.sameAs.has(r.key) ? { ...r, key: keyOf(ctx, r.key) } : r));

/** Groups usage rows by `r.key` in one linear pass. */
function indexByKey(rows: UsageRow[]): Map<string, UsageRow[]> {
  const byKey = new Map<string, UsageRow[]>();
  for (const r of rows) {
    let list = byKey.get(r.key);
    if (!list) {
      list = [];
      byKey.set(r.key, list);
    }
    list.push(r);
  }
  return byKey;
}

/**
 * The account an agent thinks with today; null on the API, or on a computer's own sign-in that isn't its owner's.
 * With no account picked, where the computer never proved its own sign-in, the account that stands in for it
 * (`accountWithNonePicked`, docs/adr/doug-0009-own-sign-in-falls-to-an-account.md): the one its turns think with.
 */
function resolveCurrentKey(ctx: Context, agentId: string): string | null {
  const a = ctx.agents.get(agentId);
  if (!a || a.archived || !a.machineId || !isAccountKind(a.brain)) return null;
  // A computer's own sign-in thinks only for the agents of the person who connected it (ADR 0059 §3).
  const machine = ctx.machines.get(a.machineId);
  const ownServes = Boolean(machine) && ownSignInServes({ pairedByUserId: machine?.pairer ?? null }, a.ownerId);
  if (
    !a.accountId &&
    machine &&
    machine.executors?.mode !== "system" &&
    !(ownServes && ownSignInProven(machine.executors, a.brain))
  ) {
    const owner = a.ownerId;
    const kind = a.brain;
    const candidates = ctx.queueAccountsByMachineKind.get(`${a.machineId}:${kind}`) ?? [];
    const rows: { id: string; createdBy: string | null; rank: number | null }[] = [];
    for (const r of candidates) {
      if (accountServes(r, owner)) rows.push({ id: r.id, createdBy: r.createdBy, rank: r.useOrder });
    }
    const pick = pickOwnSignInStandIn(rows, owner);
    if (pick) return sourceKeyOf(a.machineId, kind, pick.id);
  }
  if (!a.accountId && !ownServes) return null;
  return keyOf(ctx, sourceKeyOf(a.machineId, a.brain, a.accountId));
}

function currentKey(ctx: Context, agentId: string): string | null {
  const cached = ctx.currentKeyCache.get(agentId);
  if (cached !== undefined) return cached;
  const resolved = resolveCurrentKey(ctx, agentId);
  ctx.currentKeyCache.set(agentId, resolved);
  return resolved;
}

/** Groups active agent ids by their resolved `currentKey` in one pass. */
function agentsByCurrentKey(ctx: Context): Map<string, Set<string>> {
  const byKey = new Map<string, Set<string>>();
  for (const id of ctx.agents.keys()) {
    const key = currentKey(ctx, id);
    if (!key) continue;
    let set = byKey.get(key);
    if (!set) {
      set = new Set();
      byKey.set(key, set);
    }
    set.add(id);
  }
  return byKey;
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
        plan: kind === "claude_code" ? machine.claudePlan : null,
        provider: null,
        ownerName: machine.pairerName,
        mine: viewerId !== null && machine.pairer === viewerId,
        email: null,
        signedOut: kind === "claude_code" && machine.claudeOut,
        serves: null,
        seat: null,
      },
      usage: machine.own[kind] ?? null,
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
  return (w.resetsAt ? Date.parse(w.resetsAt) : now) - minutes * 60_000;
}

/** The account's rows by hour since a window started (`only` its model's); null for a window of unknown length. */
function windowRows(w: PlanWindow, accountHourly: UsageRow[], now: number): UsageRow[] | null {
  const start = windowStart(w, now);
  if (start === null) return null;
  const from = new Date(start).toISOString().slice(0, 13);
  const only = WINDOW_MODEL[w.kind];
  return accountHourly.filter((r) => r.bucket >= from && (!only || r.model?.includes(only)));
}

/**
 * Each part of a window, by `by` (an agent, a kind of use): its percent × that part's API-priced share of the
 * account's use since it started, biggest first; null for a window of unknown length.
 */
function partsOf(
  w: PlanWindow,
  inWindow: UsageRow[] | null,
  now: number,
  by: (r: UsageRow) => string,
): { id: string; percent: number }[] | null {
  if (inWindow === null) return null;
  // A window that already reset is empty again: its parts are the next window's to tell.
  if (w.usedPercent <= 0 || (w.resetsAt && Date.parse(w.resetsAt) <= now)) return [];
  const rows = inWindow.map((r) => ({ id: by(r), tokens: tokensOf(r), nano: apiNano(r.model, r) }));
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
  const weights = new Map<string, number>();
  let total = 0;
  for (const r of rows) {
    const weight = r.nano ?? r.tokens * rate;
    weights.set(r.id, (weights.get(r.id) ?? 0) + weight);
    total += weight;
  }
  return [...weights]
    .map(([id, weight]) => ({ id, percent: Math.round(((w.usedPercent * weight) / total) * 10) / 10 }))
    .filter((p) => p.percent > 0)
    .sort((a, b) => b.percent - a.percent);
}

/** Plan rows by hour since the earliest of these windows started (at most a month back); none without windows. */
async function hourlySince(db: Database, ctx: Context, orgId: string, usages: (PlanUsage | null)[], now: Date) {
  const starts = usages.flatMap((u) => u?.windows.map((w) => windowStart(w, now.getTime()) ?? Infinity) ?? []);
  const earliest = Math.max(Math.min(...starts), now.getTime() - 32 * 86_400_000);
  if (!Number.isFinite(earliest)) return [];
  return rekeyed(ctx, await readUsage(db, orgId, new Date(earliest), { hourly: true, planOnly: true }));
}

/**
 * A plan's reading as the usage views show it: its windows with each agent's estimated part, and the models at a
 * limit of their own that still hold (`modelLimitOf`). The rest of the engine's bookkeeping stays where it is: this
 * is a reading for the person, never the switch ("Automático" and its turns decide by themselves).
 */
function usageForView(
  ctx: Context,
  usage: PlanUsage,
  rowsByWindow: (UsageRow[] | null)[],
  nowMs: number,
): NonNullable<PlanAccountUsage["usage"]> {
  const { models = {}, ...rest } = usage;
  const held = Object.entries(models).filter(([id]) => modelLimitOf(models, id, nowMs));
  return {
    ...rest,
    windows: usage.windows.map((w, i) => ({
      ...w,
      agents:
        partsOf(w, rowsByWindow[i] ?? null, nowMs, (r) => r.agentId)?.map((p) => ({
          agentId: p.id,
          // Archived agents too: their use still counts, and the app no longer lists them.
          name: ctx.agents.get(p.id)?.name ?? "",
          percent: p.percent,
        })) ?? null,
    })),
    ...(held.length > 0 ? { models: Object.fromEntries(held) } : {}),
  };
}

/**
 * The kinds of use of an account, and the hint. The window is the one the agents' list splits (`accountShares` in
 * the client): the week while it has parts, else the first window with parts.
 */
function kindsOf(
  usage: PlanUsage | null,
  rows: UsageRow[],
  rowsByWindow: (UsageRow[] | null)[],
  now: number,
  mayTalk: (agentId: string) => boolean,
): Pick<PlanAccountUsage, "kinds" | "hint"> {
  const parted = (usage?.windows ?? []).flatMap((w, i) => {
    const inWindow = rowsByWindow[i] ?? null;
    const parts = partsOf(w, inWindow, now, (r) => r.use);
    return parts && parts.length > 0 ? [{ w, inWindow, parts }] : [];
  });
  const shown = parted.find((p) => p.w.kind === "seven_day") ?? parted[0] ?? null;
  const percentOf = (kind: UseKind) => (shown ? (shown.parts.find((p) => p.id === kind)?.percent ?? 0) : null);
  const tokensByUse: Record<UseKind, number> = { handoffs: 0, people: 0, routines: 0 };
  for (const r of rows) tokensByUse[r.use] += tokensOf(r);
  const kinds = USE_KINDS.map((kind) => ({
    kind,
    tokens: tokensByUse[kind],
    percent: percentOf(kind),
  })).filter((k) => k.tokens > 0 || (k.percent ?? 0) > 0);
  const handoffs = percentOf("handoffs") ?? 0;
  // The hint's words say "this week": another window's lead says nothing about the week.
  const leads =
    shown?.w.kind === "seven_day" &&
    handoffs >= HANDOFF_HINT_PERCENT &&
    handoffs >= (percentOf("people") ?? 0) &&
    handoffs >= (percentOf("routines") ?? 0);
  if (!leads) return { kinds, hint: null };
  const handed = new Map<string, number>();
  for (const r of shown.inWindow ?? [])
    if (r.use === "handoffs") handed.set(r.agentId, (handed.get(r.agentId) ?? 0) + tokensOf(r));
  const top = [...handed].sort((a, b) => b[1] - a[1])[0]?.[0];
  return { kinds, hint: top && mayTalk(top) ? { kind: "handoffs", agentId: top } : null };
}

/** Who the viewer may message among the workspace's agents (null viewer: nobody). */
async function talkableBy(db: Database, orgId: string, ctx: Context, viewer: string | null) {
  if (!viewer) return () => false;
  const speaker = await speakerFor(db, orgId, viewer);
  return (agentId: string) => {
    const a = ctx.agents.get(agentId);
    return !!a && !a.archived && canTalkTo(a.audience, viewer, speaker);
  };
}

function accountUsage(
  ctx: Context,
  { info, usage }: FoundAccount,
  money: boolean,
  rows: UsageRow[],
  accountHourly: UsageRow[],
  usingNow: ReadonlySet<string>,
  now: Date,
  mayTalk: (agentId: string) => boolean,
): PlanAccountUsage {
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
  const equivalent = equivalentNano(rows);
  const nowMs = now.getTime();
  const rowsByWindow = usage ? usage.windows.map((w) => windowRows(w, accountHourly, nowMs)) : [];
  const shown = usage ? usageForView(ctx, usage, rowsByWindow, nowMs) : null;
  return {
    ...info,
    usage: shown,
    agents: list,
    monthTokens: list.reduce((s, a) => s + a.tokens, 0),
    ...kindsOf(usage, rows, rowsByWindow, nowMs, mayTalk),
    ...(money ? { equivalentUsd: equivalent === null ? null : nanoUsdToUsd(equivalent) } : {}),
  };
}

// ── Configurações › Uso ──────────────────────────────────────────────────────

export interface ApiAgentUsage {
  agentId: string;
  name: string;
  /** API tokens this month. */
  tokens: number;
  /** This month's spend over its budget. */
  budgetPercent: number;
  /** `view_usage` only. */
  costUsd?: number;
  budgetUsd?: number;
  budgetIsDefault?: boolean;
}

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

export interface OrgPlanUsageView {
  /** `YYYY-MM` (UTC). */
  month: string;
  /** The viewer sees money (`view_usage`). */
  money: boolean;
  /** Every plan account worth showing, by computer: the accounts added there, and a computer's own sign-in agents used this month or think with now. */
  accounts: PlanAccountUsage[];
  /** The agents that spent through the API this month. */
  api: ApiAgentUsage[];
  /** The month's prompt cache across every agent, plan and API alike. */
  cache: PromptCacheStats;
  /** The same per agent the viewer sees, the biggest prompt first. */
  cacheByAgent: ({ agentId: string; name: string } & PromptCacheStats)[];
  /** The same per model, the biggest prompt first. */
  cacheByModel: ({ model: string } & PromptCacheStats)[];
  /** `view_usage` only: 4-way separation of API-equivalent subscription value, subscription tokens, actual paid spend, and free models. */
  costBreakdown?: OrgCostBreakdown;
}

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
  await requirePermission(db, userId, orgId, "read");
  const since = monthStartUtc(now);
  const [ctx, money, read, budgets] = await Promise.all([
    loadContext(db, orgId),
    canViewCost(db, userId, orgId),
    readUsage(db, orgId, since),
    agentBudgetsThisMonth(db, orgId, now),
  ]);
  const month = rekeyed(ctx, read);
  const agentsByKey = agentsByCurrentKey(ctx);
  const keys = new Set<string>();
  for (const { row } of ctx.accounts.values()) keys.add(sourceKeyOf(row.machineId, row.kind, row.id));
  for (const r of month) if (r.machineId) keys.add(r.key);
  for (const key of agentsByKey.keys()) keys.add(key);
  const found = [...keys].flatMap((k) => accountOf(ctx, k, userId) ?? []);
  const [hourly, mayTalk, costBreakdown] = await Promise.all([
    hourlySince(
      db,
      ctx,
      orgId,
      found.map((a) => a.usage),
      now,
    ),
    talkableBy(db, orgId, ctx, userId),
    money ? readCostBreakdown(db, orgId, since) : Promise.resolve(undefined),
  ]);
  const monthByKey = indexByKey(month);
  const hourlyByKey = indexByKey(hourly);
  const emptyRows: UsageRow[] = [];
  const emptyAgents: ReadonlySet<string> = new Set();
  const accounts = found
    .map((a) =>
      accountUsage(
        ctx,
        a,
        money,
        monthByKey.get(a.info.key) ?? emptyRows,
        hourlyByKey.get(a.info.key) ?? emptyRows,
        agentsByKey.get(a.info.key) ?? emptyAgents,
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
  const seen = money ? null : await agentIdsWithDetails(db, userId, orgId);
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

export interface AgentUsageSource {
  /** An account's key, `plan:<kind>` (plan rows from before accounts were recorded) or `api`. */
  key: string;
  type: "plan" | "api";
  kind: AccountKind | null;
  /** Null: the API, an account no longer there (`removed`), or plan usage from before accounts were recorded. */
  account: PlanAccountInfo | null;
  /** A plan account that was removed (or its computer). */
  removed: boolean;
  tokens: number;
  /** Share of the agent's month, 0–100. */
  share: number;
  /** The last day it was used this month (`YYYY-MM-DD`). */
  lastDay: string | null;
  /** The account it thinks with now. */
  now: boolean;
  /** `view_usage` only. Plan: what it would cost through the API (null: no price); API: what it cost. */
  equivalentUsd?: number | null;
  costUsd?: number;
  /** API: this month's spend over the agent's budget. */
  budgetPercent?: number;
}

export interface AgentPlanUsageView {
  month: string;
  money: boolean;
  tokens: number;
  /** `view_usage` only: its plan tokens priced at API rates (null: no price). */
  equivalentUsd?: number | null;
  /** Now first, then the biggest. */
  sources: AgentUsageSource[];
  /** Every day of the month so far (UTC): tokens per source key. */
  days: { date: string; tokens: Record<string, number> }[];
  /** The account it thinks with now, with its windows and every agent's part; null on the API. */
  current: PlanAccountUsage | null;
  /** Its month's prompt cache. */
  cache: PromptCacheStats;
  /** The same per model, the biggest prompt first. */
  cacheByModel: ({ model: string } & PromptCacheStats)[];
}

export async function agentPlanUsage(
  db: Database,
  userId: string,
  orgId: string,
  agentId: string,
  now = new Date(),
): Promise<AgentPlanUsageView> {
  await requirePermission(db, userId, orgId, "read");
  return (await agentUsageFor(db, userId, orgId, agentId, now)).view;
}

/**
 * The agent's "Uso" tab as `viewer` sees it (null: nobody, so no money), with the brain it thinks with and its API
 * month against its budget (null: an archived agent has none). The caller checks the viewer may read.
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
  const [loaded, money, read, budgets] = await Promise.all([
    loadContext(db, orgId),
    viewer ? canViewCost(db, viewer, orgId) : false,
    readUsage(db, orgId, since, { agentId }),
    agentBudgetsThisMonth(db, orgId, now),
  ]);
  const own = loaded.agents.get(agentId);
  if (!own) throw new NotFoundError("Agent not found");
  // A copy: the loaded context may be shared with other reads.
  const ctx: Context = thinks
    ? {
        ...loaded,
        agents: new Map(loaded.agents).set(agentId, { ...own, ...thinks }),
        currentKeyCache: new Map(),
      }
    : loaded;
  const rows = rekeyed(ctx, read);

  const total = rows.reduce((s, r) => s + tokensOf(r), 0);
  const curKey = currentKey(ctx, agentId);
  const groups = indexByKey(rows);
  if (curKey && !groups.has(curKey)) groups.set(curKey, []);
  const budget = budgets.get(agentId);
  let equivalent: number | null = null;
  const sources: AgentUsageSource[] = [...groups].map(([key, list]) => {
    const tokens = list.reduce((s, r) => s + tokensOf(r), 0);
    const base = {
      key,
      tokens,
      share: total > 0 ? Math.round((tokens / total) * 1000) / 10 : 0,
      lastDay:
        list
          .map((r) => r.bucket)
          .sort()
          .at(-1) ?? null,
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
    const [month, hourly, mayTalk] = await Promise.all([
      readUsage(db, orgId, since, { planOnly: true }).then((r) => rekeyed(ctx, r)),
      hourlySince(db, ctx, orgId, [found.usage], now),
      talkableBy(db, orgId, ctx, viewer),
    ]);
    const usingNow = new Set<string>();
    for (const id of ctx.agents.keys()) if (currentKey(ctx, id) === found.info.key) usingNow.add(id);
    current = accountUsage(
      ctx,
      found,
      money,
      month.filter((r) => r.key === found.info.key),
      hourly.filter((r) => r.key === found.info.key),
      usingNow,
      now,
      mayTalk,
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
