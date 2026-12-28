/**
 * What the model calls in flight may still use of a usage cap (docs/adr/doug-0134-usage-caps.md, addendum 2026-12-18).
 *
 * A cap is read from recorded usage, and a call's usage is recorded when it ends: calls that started together each
 * read the same total and all passed. Here each one holds its worst case before its provider is asked, under a
 * short-lived transaction lock reading O(1) trigger-maintained rollup counters (`dougbot_rollups.usage_cap_rollups`)
 * and fusing expired-hold cleanup, active-hold aggregation, cap evaluation and hold insertion into a single CTE.
 */
import { type Database, eq, rowsOf, schema, sql } from "@dougbot/db";
import { UsageCapExceededError } from "./errors";
import {
  anyLimits,
  blockingCap,
  type CapUsageBucket,
  dayKeyUtc,
  evaluateUsageCaps,
  formatUsageCapMessage,
  monthKeyUtc,
  orgUsageCaps,
  recordCapMarks,
  type UsageCapLog,
  type UsageCapState,
  type UsageCapsConfig,
} from "./usage-caps";

const { usageCapHolds } = schema;

/** A hold its process never released (it died mid-call) stops counting after this. */
export const USAGE_CAP_HOLD_TTL_MS = 15 * 60_000;
/** How long a call waits for the ones in flight before it is refused (`byHolds`). */
export const USAGE_CAP_HOLD_WAIT_MS = 20_000;
const POLL_MS = 500;

export interface UsageCapHold {
  release(): Promise<void>;
}

export interface UsageCapHoldRequest {
  agentId: string | null;
  /** A person waits on this call: under `stops: "unattended"` no cap applies to it, so it holds nothing and never waits. */
  personWaiting: boolean;
  /** Refuse when a cap is already reached. False for a run's calls: the executor checks that between its turns. */
  enforce: boolean;
  /** The most the call may use. */
  estimate: { nanoUsd: number; tokens: number };
  now: () => Date;
  log?: UsageCapLog;
  signal?: AbortSignal;
  waitMs?: number;
}

type TakeOutcome =
  | { id: string }
  | { reached: true; blocked: UsageCapState; states: UsageCapState[]; at: Date }
  | { reached: false; full: UsageCapState };

interface TakeRow {
  held_ws_nano: string | number;
  held_ws_tokens: string | number;
  held_ag_nano: string | number;
  held_ag_tokens: string | number;
  ws_day_nano: string | number;
  ws_month_nano: string | number;
  ws_day_tokens: string | number;
  ws_month_tokens: string | number;
  ag_day_nano: string | number;
  ag_month_nano: string | number;
  ag_day_tokens: string | number;
  ag_month_tokens: string | number;
  inserted: string | number;
}

const toUsd = (nanoRaw: string | number) => Math.round(Number(nanoRaw)) / 1e9;
const toTokens = (tokRaw: string | number) => Math.max(0, Math.round(Number(tokRaw)));

/**
 * Checks the caps and holds what this call may use until `release`, called once its usage is recorded. Null when no
 * cap applies to it. Throws `UsageCapExceededError` when a cap is reached (`enforce`), or with `byHolds` when only
 * other calls in flight stood in the way for all of `waitMs`.
 */
export async function holdUsageCap(
  db: Database,
  orgId: string,
  request: UsageCapHoldRequest,
): Promise<UsageCapHold | null> {
  const { agentId, personWaiting, enforce, log, signal } = request;
  let config = await orgUsageCaps(db, orgId);
  if (!anyLimits(config.workspace) && !(agentId && anyLimits(config.agents[agentId]))) return null;
  if (personWaiting && config.stops !== "everything") return null;

  const waitMs = request.waitMs ?? USAGE_CAP_HOLD_WAIT_MS;
  for (let waited = 0; ; waited += POLL_MS) {
    if (waited > 0) {
      config = await orgUsageCaps(db, orgId);
      if (!anyLimits(config.workspace) && !(agentId && anyLimits(config.agents[agentId]))) return null;
      if (personWaiting && config.stops !== "everything") return null;
    }
    const taken = await take(db, orgId, config, request);
    if ("id" in taken) {
      return {
        // Best effort: one left behind expires, and a call that ended never fails over it.
        release: async () => {
          await db
            .delete(usageCapHolds)
            .where(eq(usageCapHolds.id, taken.id))
            .catch(() => {});
        },
      };
    }
    if (taken.reached) {
      // Reached before the call or by the calls it waited for: emit marks outside the lock.
      if (enforce) {
        await recordCapMarks(db, orgId, taken.states, config.stops, {
          now: taken.at,
          log,
          alertPercents: config.alertPercents,
        }).catch(() => {});
        const c = taken.blocked;
        throw new UsageCapExceededError(
          c.id,
          c.scope,
          c.agentId,
          c.period,
          c.unit,
          c.used,
          c.limit,
          c.resetsAt,
          formatUsageCapMessage(c),
        );
      }
      return null;
    }
    // The run was stopped: its call goes on to fail as any canceled one.
    if (signal?.aborted) return null;
    if (waited >= waitMs) {
      const c = taken.full;
      throw new UsageCapExceededError(
        c.id,
        c.scope,
        c.agentId,
        c.period,
        c.unit,
        c.used,
        c.limit,
        c.resetsAt,
        "Other calls under way may use what is left of a usage cap",
        true,
      );
    }
    await Bun.sleep(Math.min(POLL_MS, waitMs));
  }
}

/**
 * One atomic try under a narrowed advisory lock: acquires the lock first (so the next statement gets a fresh
 * READ COMMITTED snapshot after the previous holder committed), then in a single CTE clears expired holds,
 * aggregates live holds + O(1) rollups, and inserts the hold when room exists.
 */
function take(
  db: Database,
  orgId: string,
  config: UsageCapsConfig,
  { agentId, estimate, now }: UsageCapHoldRequest,
): Promise<TakeOutcome> {
  const hasWs = anyLimits(config.workspace);
  const ws = config.workspace;
  const ag = agentId ? config.agents[agentId] : undefined;
  const lockKey = hasWs || !agentId ? `usage-cap:${orgId}` : `usage-cap:${orgId}:${agentId}`;

  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${lockKey}))`);
    const at = now();
    const atIso = at.toISOString();
    const expiresAt = new Date(at.getTime() + USAGE_CAP_HOLD_TTL_MS);
    const expiresIso = expiresAt.toISOString();
    const dayStart = dayKeyUtc(at);
    const monthStart = `${monthKeyUtc(at)}-01`;
    const id = Bun.randomUUIDv7();
    const estNano = Math.ceil(estimate.nanoUsd);
    const estTokens = Math.ceil(estimate.tokens);

    const rollupQuery = hasWs
      ? sql`
          select period_kind, agent_key, cost_nano_usd, tokens
          from dougbot_rollups.usage_cap_rollups
          where org_id = ${orgId}::uuid and period_kind = 'd' and period_start = ${dayStart}::date and row_count > 0
          union all
          select period_kind, agent_key, cost_nano_usd, tokens
          from dougbot_rollups.usage_cap_rollups
          where org_id = ${orgId}::uuid and period_kind = 'm' and period_start = ${monthStart}::date and row_count > 0
        `
      : sql`
          select period_kind, agent_key, cost_nano_usd, tokens
          from dougbot_rollups.usage_cap_rollups
          where org_id = ${orgId}::uuid and period_kind = 'd' and period_start = ${dayStart}::date
            and agent_key = ${agentId}::uuid and row_count > 0
          union all
          select period_kind, agent_key, cost_nano_usd, tokens
          from dougbot_rollups.usage_cap_rollups
          where org_id = ${orgId}::uuid and period_kind = 'm' and period_start = ${monthStart}::date
            and agent_key = ${agentId}::uuid and row_count > 0
        `;

    // The holds and totals are read in one post-lock snapshot: a call records its usage before releasing its hold,
    // so one ending in between counts twice for a moment and never not at all.
    const rows = rowsOf<TakeRow>(
      await tx.execute(sql`
        with expired as (
          delete from ${usageCapHolds}
          where org_id = ${orgId}::uuid and expires_at <= ${atIso}::timestamptz
        ), held as (
          select
            coalesce(sum(nano_usd), 0)::bigint as ws_nano,
            coalesce(sum(tokens), 0)::bigint as ws_tokens,
            coalesce(sum(nano_usd) filter (where agent_id = ${agentId}::uuid), 0)::bigint as ag_nano,
            coalesce(sum(tokens) filter (where agent_id = ${agentId}::uuid), 0)::bigint as ag_tokens
          from ${usageCapHolds}
          where org_id = ${orgId}::uuid and expires_at > ${atIso}::timestamptz
        ), rollups as (
          select
            coalesce(sum(cost_nano_usd) filter (where period_kind = 'd'), 0)::bigint as ws_day_nano,
            coalesce(sum(cost_nano_usd) filter (where period_kind = 'm'), 0)::bigint as ws_month_nano,
            coalesce(sum(tokens) filter (where period_kind = 'd'), 0)::bigint as ws_day_tokens,
            coalesce(sum(tokens) filter (where period_kind = 'm'), 0)::bigint as ws_month_tokens,
            coalesce(sum(cost_nano_usd) filter (where period_kind = 'd' and agent_key = ${agentId}::uuid), 0)::bigint as ag_day_nano,
            coalesce(sum(cost_nano_usd) filter (where period_kind = 'm' and agent_key = ${agentId}::uuid), 0)::bigint as ag_month_nano,
            coalesce(sum(tokens) filter (where period_kind = 'd' and agent_key = ${agentId}::uuid), 0)::bigint as ag_day_tokens,
            coalesce(sum(tokens) filter (where period_kind = 'm' and agent_key = ${agentId}::uuid), 0)::bigint as ag_month_tokens
          from (${rollupQuery}) r
        ), gate as (
          select
            h.ws_nano as held_ws_nano,
            h.ws_tokens as held_ws_tokens,
            h.ag_nano as held_ag_nano,
            h.ag_tokens as held_ag_tokens,
            r.ws_day_nano,
            r.ws_month_nano,
            r.ws_day_tokens,
            r.ws_month_tokens,
            r.ag_day_nano,
            r.ag_month_nano,
            r.ag_day_tokens,
            r.ag_month_tokens,
            (
              (${ws.dailyUsd ?? null}::float8 is null or (r.ws_day_nano + greatest(0, h.ws_nano))::float8 / 1e9 < ${ws.dailyUsd ?? null}::float8)
              and (${ws.monthlyUsd ?? null}::float8 is null or (r.ws_month_nano + greatest(0, h.ws_nano))::float8 / 1e9 < ${ws.monthlyUsd ?? null}::float8)
              and (${ws.dailyTokens ?? null}::float8 is null or (greatest(0, r.ws_day_tokens) + greatest(0, h.ws_tokens))::float8 < ${ws.dailyTokens ?? null}::float8)
              and (${ws.monthlyTokens ?? null}::float8 is null or (greatest(0, r.ws_month_tokens) + greatest(0, h.ws_tokens))::float8 < ${ws.monthlyTokens ?? null}::float8)
              and (${ag?.dailyUsd ?? null}::float8 is null or (r.ag_day_nano + greatest(0, h.ag_nano))::float8 / 1e9 < ${ag?.dailyUsd ?? null}::float8)
              and (${ag?.monthlyUsd ?? null}::float8 is null or (r.ag_month_nano + greatest(0, h.ag_nano))::float8 / 1e9 < ${ag?.monthlyUsd ?? null}::float8)
              and (${ag?.dailyTokens ?? null}::float8 is null or (greatest(0, r.ag_day_tokens) + greatest(0, h.ag_tokens))::float8 < ${ag?.dailyTokens ?? null}::float8)
              and (${ag?.monthlyTokens ?? null}::float8 is null or (greatest(0, r.ag_month_tokens) + greatest(0, h.ag_tokens))::float8 < ${ag?.monthlyTokens ?? null}::float8)
            ) as ok
          from held h cross join rollups r
        ), ins as (
          insert into ${usageCapHolds} (id, org_id, agent_id, nano_usd, tokens, expires_at)
          select ${id}::uuid, ${orgId}::uuid, ${agentId}::uuid, ${String(estNano)}::bigint, ${String(estTokens)}::bigint, ${expiresIso}::timestamptz
          from gate
          where ok
          returning id
        )
        select g.*, (select count(*)::int from ins) as inserted
        from gate g
      `),
    );
    const row = rows[0];
    if (row && Number(row.inserted) > 0) return { id };

    const workspaceBucket: CapUsageBucket = {
      dayUsd: toUsd(row?.ws_day_nano ?? 0),
      monthUsd: toUsd(row?.ws_month_nano ?? 0),
      dayTokens: toTokens(row?.ws_day_tokens ?? 0),
      monthTokens: toTokens(row?.ws_month_tokens ?? 0),
    };
    const agentsMap = new Map<string, CapUsageBucket>();
    if (agentId) {
      agentsMap.set(agentId, {
        dayUsd: toUsd(row?.ag_day_nano ?? 0),
        monthUsd: toUsd(row?.ag_month_nano ?? 0),
        dayTokens: toTokens(row?.ag_day_tokens ?? 0),
        monthTokens: toTokens(row?.ag_month_tokens ?? 0),
      });
    }
    const states = evaluateUsageCaps(config, { workspace: workspaceBucket, agents: agentsMap }, at, agentId);
    const blocked = blockingCap(states);
    if (blocked) return { reached: true, blocked, states, at };
    const full = states.find((state) => {
      // Sum integer billing units before converting to dollars. 0.1 + 0.7 would admit another call at 0.8.
      const usd = state.unit === "usd";
      const scale = usd ? 1e9 : 1;
      const heldVal =
        state.scope === "workspace"
          ? Number(usd ? (row?.held_ws_nano ?? 0) : (row?.held_ws_tokens ?? 0))
          : Number(usd ? (row?.held_ag_nano ?? 0) : (row?.held_ag_tokens ?? 0));
      const total = Math.round(state.used * scale) + heldVal;
      return total / scale >= state.limit;
    });
    if (full) return { reached: false, full };
    await tx.insert(usageCapHolds).values({
      id,
      orgId,
      agentId,
      nanoUsd: estNano,
      tokens: estTokens,
      expiresAt,
    });
    return { id };
  });
}

/**
 * Wraps a gateway call so that every hold it takes (`keep`) is released when it ends, however it ends: after its
 * usage is recorded, since that is part of the call.
 */
export function releasingHolds<C, R>(
  call: (keep: (hold: UsageCapHold | null) => void, input: C) => Promise<R>,
): (input: C) => Promise<R> {
  return async (input) => {
    const holds: UsageCapHold[] = [];
    try {
      return await call((hold) => void (hold && holds.push(hold)), input);
    } finally {
      await Promise.all(holds.map((hold) => hold.release()));
    }
  };
}
