import { and, type Database, type Executor, eq, inArray, rowsOf, schema, sql } from "@dougbot/db";
import { forgetSpentModels } from "./model-quota";
import { enqueue } from "./outbox";
import { type AgentRun, outageParkedOf, outageParkedSql } from "./runs";

const { agentRuns } = schema;

type Parked = Record<string, unknown> & {
  outage?: { since: number; n: number; waitId: string; noteId?: string };
};

/**
 * The AI behind runs parked on a provider outage changed (an agent's model, brain or key, a person's own AI for the
 * right hand, a workspace key): they try again now, on the new one (docs/adr/doug-0122). What the old AI left on the
 * run goes: its pick of model, the stand-ins it used up, its place in a key's line and a quota it knew of.
 * `agentIds`: only those agents' runs; without, every parked run of the workspace (a key changed).
 */
export async function wakeParkedOnAiChange(db: Executor, orgId: string, agentIds?: string[]): Promise<string[]> {
  if (!agentIds) forgetSpentModels(orgId);
  if (agentIds && agentIds.length === 0) return [];
  // One update locks and rechecks every eligible wait. Feed its exact tokens into the
  // outbox in the same statement so a failed insert rolls back every reset.
  const outage = sql`(${agentRuns.transcript}->'outage')`;
  const eligible = and(
    eq(agentRuns.orgId, orgId),
    outageParkedSql,
    agentIds ? inArray(agentRuns.agentId, agentIds) : undefined,
    sql`jsonb_typeof(${outage}->'waitId') = 'string' and ${outage}->>'waitId' <> ''`,
  );
  const result = await db.execute(sql`
    with changed as (
      update ${agentRuns} set transcript = (transcript - array[
        'autoModel','failoverTried','customFallbackTried','activeFallbackSlotKey','failedTries',
        'standInRefused','keyStandInRefused','houseStandInRefused','house','fallback','planStandIn',
        'modelSwap','lackedModel','modelStandIn'
      ]::text[]) || jsonb_build_object('outage', jsonb_strip_nulls(jsonb_build_object(
        'since', ${Date.now()}::bigint,
        'n', case when jsonb_typeof(${outage}->'n') = 'number'
          then greatest(1, (${outage}->>'n')::numeric) else 1 end,
        'waitId', ${outage}->>'waitId',
        'noteId', nullif(${outage}->>'noteId','')
      )))
      where ${eligible}
      returning id, org_id, ${outage}->>'waitId' as token
    )
    insert into ${schema.outbox} (id,org_id,kind,payload,dedupe_key,max_attempts)
    select gen_random_uuid(), org_id, 'agent_run.execute', jsonb_build_object('runId',id,'wait',token),
      'agent_run.execute:' || id || ':ai-changed:' || gen_random_uuid(), 4 from changed
    returning payload->>'runId' as id`);
  return rowsOf<{ id: string }>(result).map((r) => r.id);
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
