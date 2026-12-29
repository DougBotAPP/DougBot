import { type Database, prepareSql, rowsOf, type SQL, schema, sql } from "@dougbot/db";
import { autonomySettings } from "./autonomy-settings";
import { preparedFor } from "./cache";

/**
 * A deferred wake looks again this often for an hour (`LATER_LOOKS`), then every `LATER_SLOW_LOOK_MS`; after a day
 * (`LATER_MAX_LOOKS`) it starts anyway. Work held only for room is never dropped, nor told apart as noise; a note
 * another agent waits on ends sooner, with why (`CONSULTATION_HUNG_MS`).
 */
export const LATER_LOOK_MS = 2 * 60_000;
export const LATER_LOOKS = 30;
export const LATER_SLOW_LOOK_MS = 15 * 60_000;
export const LATER_MAX_LOOKS = LATER_LOOKS + 23 * 4;

export const laterDelay = (look: number) => (look < LATER_LOOKS ? LATER_LOOK_MS : LATER_SLOW_LOOK_MS);

/** Unrequested runs an agent may hold open at once, parked ones included, per slot of its cap (`maxUnrequested`). */
export const UNREQUESTED_OPEN_PER_SLOT = 5;

export type WakeCounts = { autonomy: unknown; working: number; open_count: number };

export function atCapacity(row: WakeCounts) {
  const max = autonomySettings(row.autonomy).maxUnrequested;
  return row.working >= max || row.open_count >= max * UNREQUESTED_OPEN_PER_SLOT;
}

// Start from active runs, probing only their triggers. Replayed wake signals count once.
// At dispatch, check only the target that actually went through the brakes (ADR 0131 §7).
export function wakeCounts(orgId: SQL, agentId: SQL, messageId?: string) {
  const wake = (id: SQL) => sql`exists (select from ${schema.autonomySignals} s
    where s.org_id = ${orgId} and s.agent_id = ${agentId} and s.kind = 'wake' and s.message_id = ${id})`;
  return sql`select
      (select autonomy_brakes from ${schema.agents} where org_id = ${orgId} and id = ${agentId}) as autonomy,
      count(*) filter (where r.status in ('queued','running'))::int as working,
      count(*)::int as open_count
    from ${schema.agentRuns} r
    where r.org_id = ${orgId} and r.agent_id = ${agentId}
      and r.status in ('queued','running','waiting_approval','waiting_input')
      and ${wake(sql`r.trigger_message_id`)}
      ${messageId ? sql`and ${wake(sql`${messageId}`)}` : sql``}`;
}

const counts = preparedFor((db) =>
  prepareSql(db, "wake_counts", wakeCounts(sql`${sql.placeholder("orgId")}`, sql`${sql.placeholder("agentId")}`)),
);

export async function unrequestedAtCap(db: Database, orgId: string, agentId: string) {
  const [row] = rowsOf<WakeCounts>(await counts(db).execute({ orgId, agentId }));
  return row && atCapacity(row);
}
