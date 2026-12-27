import { type Database, type Executor, inArray, rowsOf, schema, sql } from "@dougbot/db";
import { forgetSpentModels } from "./model-quota";
import { enqueue } from "./outbox";
import { type AgentRun, outageParkedOf, outageParkedSql } from "./runs";

const { agentRuns, outbox } = schema;

type Parked = Record<string, unknown> & {
  outage?: { since: number; n: number; waitId: string; noteId?: string };
};

const STRIP_OUTAGE_KEYS = [
  "autoModel",
  "failoverTried",
  "customFallbackTried",
  "activeFallbackSlotKey",
  "failedTries",
  "standInRefused",
  "keyStandInRefused",
  "houseStandInRefused",
  "house",
  "fallback",
  "planStandIn",
  "modelSwap",
  "lackedModel",
  "modelStandIn",
] as const;

const stripKeysSql = sql`ARRAY[${sql.join(
  STRIP_OUTAGE_KEYS.map((k) => sql`${k}`),
  sql`, `,
)}]::text[]`;

/**
 * The AI behind runs parked on a provider outage changed (an agent's model, brain or key, a person's own AI for the
 * right hand, a workspace key): they try again now, on the new one (docs/adr/doug-0122). What the old AI left on the
 * run goes: its pick of model, the stand-ins it used up, its place in a key's line and a quota it knew of.
 * `agentIds`: only those agents' runs; without, every parked run of the workspace (a key changed).
 */
export async function wakeParkedOnAiChange(db: Executor, orgId: string, agentIds?: string[]): Promise<string[]> {
  if (!agentIds) forgetSpentModels(orgId);
  if (agentIds && agentIds.length === 0) return [];
  const nowMs = String(Date.now());
  const agentFilter = agentIds ? sql`and ${inArray(agentRuns.agentId, agentIds)}` : sql``;
  return db.transaction(async (tx) => {
    const updated = rowsOf<{ id: string; wait_id: string }>(
      await tx.execute(sql`
        with picked as (
          select id
          from ${agentRuns}
          where org_id = ${orgId}::uuid
            and ${outageParkedSql}
            ${agentFilter}
            and jsonb_typeof(transcript->'outage'->'waitId') = 'string'
            and transcript->'outage'->>'waitId' <> ''
          limit 200
          for update
        )
        update ${agentRuns}
        set
          transcript = (coalesce(${agentRuns}.transcript, '{}'::jsonb) - ${stripKeysSql})
            || jsonb_build_object(
              'outage',
              jsonb_build_object(
                'since', ${nowMs}::bigint,
                'n', greatest(
                  case
                    when jsonb_typeof(${agentRuns}.transcript->'outage'->'n') = 'number'
                    then (${agentRuns}.transcript->'outage'->>'n')::int
                    else 1
                  end,
                  1
                ),
                'waitId', ${agentRuns}.transcript->'outage'->'waitId'
              ) || case
                when jsonb_typeof(${agentRuns}.transcript->'outage'->'noteId') = 'string'
                  and ${agentRuns}.transcript->'outage'->>'noteId' <> ''
                then jsonb_build_object('noteId', ${agentRuns}.transcript->'outage'->'noteId')
                else '{}'::jsonb
              end
            ),
          waiting_machine_id = null
        from picked
        where ${agentRuns}.org_id = ${orgId}::uuid
          and ${agentRuns}.id = picked.id
        returning ${agentRuns}.id, ${agentRuns}.transcript->'outage'->>'waitId' as wait_id`),
    );
    if (updated.length > 0) {
      const nextAttemptAt = new Date();
      await tx
        .insert(outbox)
        .values(
          updated.map((r) => ({
            orgId,
            kind: "agent_run.execute",
            payload: { runId: r.id, wait: r.wait_id },
            dedupeKey: `agent_run.execute:${r.id}:ai-changed:${Bun.randomUUIDv7()}`,
            nextAttemptAt,
            maxAttempts: 4,
          })),
        )
        .onConflictDoNothing();
    }
    return updated.map((r) => r.id);
  });
}

/**
 * A person wrote to a run parked on a provider outage or a spent quota: one try now, one per message, on whatever the
 * choice of model is by then (docs/adr/doug-0122, addendum 2026-12-04).
 */
export async function wakeParkedOnMessage(db: Database, run: AgentRun, messageId: string): Promise<boolean> {
  if (!outageParkedOf(run)) return false;
  const outage = (run.transcript as Parked | null)?.outage;
  if (typeof outage?.waitId !== "string" || !outage.waitId) return false;
  await enqueue(db, {
    orgId: run.orgId,
    kind: "agent_run.execute",
    payload: { runId: run.id, wait: outage.waitId },
    dedupeKey: `agent_run.execute:${run.id}:outage-msg:${messageId}`,
    maxAttempts: 4,
  });
  return true;
}
