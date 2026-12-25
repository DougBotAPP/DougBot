/**
 * What the model calls in flight may still use of a usage cap (docs/adr/doug-0134-usage-caps.md, addendum 2026-12-18).
 *
 * A cap is read from recorded usage, and a call's usage is recorded when it ends: calls that started together each
 * read the same total and all passed. Here each one holds its worst case before its provider is asked, under a lock
 * per workspace, and a call that others' holds leave no room for waits for them. So together they pass a cap by at
 * most the last call, as one call alone can.
 */
import { and, type Database, eq, gt, lte, schema, sql } from "@dougbot/db";
import { UsageCapExceededError } from "./errors";
import {
  anyLimits,
  blockingCap,
  evaluateUsageCaps,
  formatUsageCapMessage,
  orgUsageCaps,
  orgUsageCapTotals,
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
  const config = await orgUsageCaps(db, orgId);
  if (!anyLimits(config.workspace) && !(agentId && anyLimits(config.agents[agentId]))) return null;
  if (personWaiting && config.stops !== "everything") return null;

  const waitMs = request.waitMs ?? USAGE_CAP_HOLD_WAIT_MS;
  for (let waited = 0; ; waited += POLL_MS) {
    const taken = await take(db, orgId, request);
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
      if (enforce) {
        // Emit threshold/reached marks outside the advisory lock transaction without re-reading totals.
        await recordCapMarks(db, orgId, taken.states, taken.config.stops, {
          now: taken.at,
          log,
          alertPercents: taken.config.alertPercents,
        }).catch(() => {});
        if (!(personWaiting && taken.config.stops !== "everything")) {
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

type TakeOutcome =
  | { id: string }
  | { reached: true; blocked: UsageCapState; states: UsageCapState[]; config: UsageCapsConfig; at: Date }
  | { reached: false; full: UsageCapState };

/** One try, alone in the workspace: the hold, or the cap in its way (`full`: only by what others hold). */
function take(db: Database, orgId: string, { agentId, estimate, now }: UsageCapHoldRequest): Promise<TakeOutcome> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`usage-cap:${orgId}`}))`);
    const at = now();
    await tx.delete(usageCapHolds).where(and(eq(usageCapHolds.orgId, orgId), lte(usageCapHolds.expiresAt, at)));
    // The holds before the totals: a call records its usage, then lets go, so one ending in between counts twice for a
    // moment and never not at all.
    const held = await tx
      .select({
        agentId: usageCapHolds.agentId,
        nanoUsd: sql<string>`sum(${usageCapHolds.nanoUsd})`,
        tokens: sql<string>`sum(${usageCapHolds.tokens})`,
      })
      .from(usageCapHolds)
      .where(and(eq(usageCapHolds.orgId, orgId), gt(usageCapHolds.expiresAt, at)))
      .groupBy(usageCapHolds.agentId);
    const config = await orgUsageCaps(tx, orgId);
    const states = evaluateUsageCaps(config, await orgUsageCapTotals(tx, orgId, at), at, agentId);
    const blocked = blockingCap(states);
    if (blocked) return { reached: true, blocked, states, config, at };
    const full = states.find((state) => {
      // Sum integer billing units before converting to dollars. 0.1 + 0.7 would admit another call at 0.8.
      const usd = state.unit === "usd";
      const scale = usd ? 1e9 : 1;
      let total = Math.round(state.used * scale);
      for (const h of held) {
        if (state.scope === "workspace" || h.agentId === agentId) total += Number(usd ? h.nanoUsd : h.tokens);
      }
      return total / scale >= state.limit;
    });
    if (full) return { reached: false, full };
    const id = Bun.randomUUIDv7();
    await tx.insert(usageCapHolds).values({
      id,
      orgId,
      agentId,
      nanoUsd: Math.ceil(estimate.nanoUsd),
      tokens: Math.ceil(estimate.tokens),
      expiresAt: new Date(at.getTime() + USAGE_CAP_HOLD_TTL_MS),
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
