import { and, type Database, eq, schema, sql } from "@dougbot/db";
import { RUN_HEARTBEAT_MS } from "./cancel";

const { agentRuns } = schema;

interface HeartbeatBatch {
  active: Set<string>;
  timer: ReturnType<typeof setInterval> | null;
  intervalMs: number;
  inFlight: boolean;
}

const batches = new WeakMap<Database, HeartbeatBatch>();

function batchFor(db: Database, intervalMs: number): HeartbeatBatch {
  let state = batches.get(db);
  if (!state) {
    state = { active: new Set(), timer: null, intervalMs, inFlight: false };
    batches.set(db, state);
  }
  return state;
}

/**
 * Updates `agent_runs.heartbeat_at` for every active run on `db` in a single batched `UPDATE`
 * (`WHERE id = ANY($ids::uuid[]) AND status = 'running'`) instead of one timer and query per run.
 * Returns the number of run ids included in the batch (0 when idle or already flushing).
 */
export async function flushRunHeartbeats(db: Database): Promise<number> {
  const state = batches.get(db);
  if (!state || state.active.size === 0 || state.inFlight) return 0;
  const ids = [...state.active];
  state.inFlight = true;
  try {
    await db
      .update(agentRuns)
      .set({ heartbeatAt: new Date() })
      .where(and(sql`${agentRuns.id} = any(${`{${ids.join(",")}}`}::uuid[])`, eq(agentRuns.status, "running")))
      .catch(() => undefined);
    return ids.length;
  } finally {
    state.inFlight = false;
  }
}

/**
 * Registers `runId` on the per-database batched heartbeat interval (`RUN_HEARTBEAT_MS`).
 * Keeps at most one unref'd `setInterval` per `Database` and clears it once no runs remain active.
 */
export function registerRunHeartbeat(db: Database, runId: string, intervalMs = RUN_HEARTBEAT_MS): () => void {
  const state = batchFor(db, intervalMs);
  state.active.add(runId);
  if (state.timer === null) {
    state.intervalMs = intervalMs;
    const timer = setInterval(() => void flushRunHeartbeats(db), intervalMs);
    timer.unref?.();
    state.timer = timer;
  }
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    state.active.delete(runId);
    if (state.active.size === 0 && state.timer !== null) {
      clearInterval(state.timer);
      state.timer = null;
    }
  };
}
