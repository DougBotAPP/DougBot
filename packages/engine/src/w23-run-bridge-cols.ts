import { type Executor, rowsOf, sql } from "@dougbot/db";

/**
 * Lightweight side-channel columns on `agent_runs` (`bridge_calls`, `bridge_effects`, `active_ms`).
 * Keeping per-tool bridge counters/receipts and active run timing outside the TOASTed `transcript`
 * JSONB avoids de-TOASTing and rewriting the full conversation payload on every bridged tool call
 * and pause checkpoint.
 */

const ensured = new WeakMap<object, Promise<void>>();
const INT32_MAX = 2_147_483_647;

function cacheKey(db: Executor): object {
  const isTx = typeof db === "object" && db !== null && "rollback" in db;
  if (isTx) return db as object;
  const client = (db as { $client?: unknown }).$client;
  return typeof client === "object" && client !== null ? client : (db as object);
}

function isDuplicateColumnError(error: unknown): boolean {
  const err = error as { code?: unknown; cause?: { code?: unknown } } | null | undefined;
  return err?.code === "42701" || err?.cause?.code === "42701";
}

/**
 * Ensures `bridge_calls`, `bridge_effects`, and `active_ms` exist on `agent_runs`, idempotently
 * cached per database instance in a `WeakMap`. Checks `pg_attribute` first so steady-state servers
 * never acquire an `ACCESS EXCLUSIVE` lock on `agent_runs` once the columns exist.
 */
export function ensureRunBridgeCols(db: Executor): Promise<void> {
  const key = cacheKey(db);
  const existing = ensured.get(key);
  if (existing) return existing;

  const task = (async () => {
    const [present] = rowsOf<{ n: number | string }>(
      await db.execute(sql`select count(*)::int as n from pg_attribute
        where attrelid = 'agent_runs'::regclass
          and attname in ('bridge_calls', 'bridge_effects', 'active_ms')
          and not attisdropped`),
    );
    if (Number(present?.n ?? 0) >= 3) return;
    try {
      await db.execute(sql`alter table agent_runs
        add column if not exists bridge_calls integer not null default 0,
        add column if not exists bridge_effects jsonb,
        add column if not exists active_ms integer`);
    } catch (error) {
      if (!isDuplicateColumnError(error)) throw error;
    }
  })().catch((error) => {
    ensured.delete(key);
    throw error;
  });

  ensured.set(key, task);
  return task;
}

/** Writes active elapsed time (ms) onto the scalar `active_ms` column without touching `transcript`. */
export async function writeRunActiveMs(db: Executor, runId: string, ms: number): Promise<void> {
  await ensureRunBridgeCols(db);
  const clamped = Math.min(INT32_MAX, Math.max(0, Math.trunc(Number.isFinite(ms) ? ms : 0)));
  await db.execute(sql`update agent_runs set active_ms = ${clamped}::int where id = ${runId}::uuid`);
}

/** Reads active elapsed time (ms) from `active_ms`, falling back to legacy `transcript.activeMs`. */
export async function readRunActiveMs(db: Executor, runId: string, legacyActiveMs = 0): Promise<number> {
  await ensureRunBridgeCols(db);
  const [row] = rowsOf<{ active_ms: number | string | null }>(
    await db.execute(sql`select active_ms from agent_runs where id = ${runId}::uuid`),
  );
  return row?.active_ms != null ? Number(row.active_ms) : legacyActiveMs;
}
