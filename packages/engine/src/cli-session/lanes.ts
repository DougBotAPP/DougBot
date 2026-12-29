import { and, desc, type Executor, eq, rowsOf, schema, sql } from "@dougbot/db";
import { cachesEnabled, hasOrgResource } from "../cache";
import { enqueue } from "../outbox";
import { addRunStep } from "../runs";

/**
 * A mailbox and lanes (docs/adr/doug-0068-agent-as-cli-session.md §7). Every message to an agent is already a delivery
 * of a queue here: the outbox's `agent_run.execute` jobs and the run inbox (`run-inbox.ts`, ADR 0005), so no second
 * queue is made. What a CLI session adds is the drain's rule, checked before a run starts working:
 *
 * - a lane is the agent's main conversation, or one side task (a long job, `work_id`, a background run, or a piece
 *   of work of its own: a task, `issue_id`; docs/adr/doug-0068 addendum 2026-11-26);
 * - one turn per lane: the conversation's runs already join the one at work (`startOrJoinRun`, doug-0038);
 * - at most `MAX_TASK_TURNS` side tasks of one agent at work at once (`task-limit`);
 * - at most `CLI_TURN_SLOTS` CLI-session turns at work on this server (`server-busy`);
 * - a plan at its limit holds the run as it always has (the executor's usage wait, `usage-limit` in its words).
 *
 * A held run stays queued with its reason (a `context` step, `heldLane`) and its job comes back every
 * `LANE_RETRY_MS`, so it starts as soon as a slot frees.
 */

export const MAX_TASK_TURNS = 4;
export const CLI_TURN_SLOTS = 64;
export const LANE_RETRY_MS = 5000;

/** The same admission count for discovery and dispatch. Dispatch holds the agent's task lock. */
export async function taskLaneCapacity(db: Executor, orgId: string, agentId: string) {
  const { agents, agentRuns, channels } = schema;
  const [limitRow] = rowsOf<{ task_limit: number | null; active_count: number }>(
    await db.execute(sql`select
        (select a.task_limit from ${agents} a where a.org_id = ${orgId}::uuid and a.id = ${agentId}::uuid) as task_limit,
        (select count(*)::int from ${agentRuns} r
          join ${channels} c on c.id = r.channel_id and c.org_id = r.org_id
          where r.org_id = ${orgId}::uuid
            and r.agent_id = ${agentId}::uuid
            and r.status in ('queued', 'running')
            and not (
              r.background = false
              and c.kind = 'dm'
              and coalesce(c.dm_key, '') like '%u:%'
              and r.thread_root_id = r.trigger_message_id
            )) as active_count`),
  );
  const taskLimit = Math.max(1, Number(limitRow?.task_limit ?? MAX_TASK_TURNS));
  const active = Number(limitRow?.active_count ?? 0);
  return { limit: taskLimit, active, available: Math.max(0, taskLimit - active) };
}

export type HoldReason = "task-limit" | "server-busy";

type QueuedRun = { delegated?: boolean } & Pick<
  typeof schema.agentRuns.$inferSelect,
  "id" | "orgId" | "agentId" | "status" | "workId" | "background" | "issueId"
>;

/** Whether a run is one of its agent's side tasks (its own lane), not its main conversation. */
export const sideTask = (run: Pick<QueuedRun, "delegated" | "workId" | "background" | "issueId">) =>
  Boolean(run.delegated) || Boolean(run.workId) || run.background || Boolean(run.issueId);

/** Why a queued run of a CLI-session agent can't start now, or null. */
export async function laneHoldReason(
  db: Executor,
  run: QueuedRun,
  limits: { maxTaskTurns?: number; slots?: number } = {},
): Promise<HoldReason | null> {
  const [counts] = rowsOf<{ server: number; tasks: number }>(
    await db.execute(sql`select
      (select count(*) from ${schema.agentRuns} r join ${schema.agents} a on a.id = r.agent_id
        where r.status = 'running' and a.cli_session) as server,
      (select count(*) from ${schema.agentRuns} r
        where r.org_id = ${run.orgId}::uuid and r.agent_id = ${run.agentId}::uuid and r.status = 'running'
          and r.id <> ${run.id}::uuid and (r.work_id is not null or r.background or r.issue_id is not null
            or exists (select 1 from ${schema.agentConsultations} c where c.target_run_id=r.id
              and c.org_id=r.org_id and c.lane_key like 'native:%'))) as tasks`),
  );
  if (Number(counts?.server ?? 0) >= (limits.slots ?? CLI_TURN_SLOTS)) return "server-busy";
  if (sideTask(run) && Number(counts?.tasks ?? 0) >= (limits.maxTaskTurns ?? MAX_TASK_TURNS)) return "task-limit";
  return null;
}

/**
 * The gate before a queued run starts (`executeRun`): a CLI-session agent's run past its lane's limits stays queued,
 * says why, and looks again shortly. True when it was held. Any other run passes.
 */
export async function holdForLane(
  db: Executor,
  runId: string,
  limits: { maxTaskTurns?: number; slots?: number } = {},
  now = Date.now(),
  orgId?: string,
): Promise<boolean> {
  if (orgId && cachesEnabled() && !("rollback" in db)) {
    const hasCli = await hasOrgResource(orgId, "cliSessionAgents", async () => {
      const [a] = await db
        .select({ id: schema.agents.id })
        .from(schema.agents)
        .where(and(eq(schema.agents.orgId, orgId), eq(schema.agents.cliSession, true)))
        .limit(1);
      return a !== undefined;
    });
    if (!hasCli) return false;
  }
  const [row] = await db
    .select({
      id: schema.agentRuns.id,
      orgId: schema.agentRuns.orgId,
      agentId: schema.agentRuns.agentId,
      status: schema.agentRuns.status,
      workId: schema.agentRuns.workId,
      background: schema.agentRuns.background,
      issueId: schema.agentRuns.issueId,
      delegated: sql<boolean>`exists (select 1 from ${schema.agentConsultations} c
        where c.target_run_id=${schema.agentRuns.id} and c.org_id=${schema.agentRuns.orgId} and c.lane_key like 'native:%')`,
      on: schema.agents.cliSession,
      taskLimit: schema.agents.taskLimit,
    })
    .from(schema.agentRuns)
    .innerJoin(schema.agents, eq(schema.agents.id, schema.agentRuns.agentId))
    .where(eq(schema.agentRuns.id, runId));
  if (!row?.on || row.status !== "queued") return false;
  const reason = await laneHoldReason(db, row, {
    ...limits,
    maxTaskTurns: limits.maxTaskTurns ?? row.taskLimit ?? MAX_TASK_TURNS,
  });
  if (!reason) return false;
  // Said once per reason on the run's trail (the apps and the operator read it there), however often it looks again.
  const [said] = await db
    .select({ id: schema.agentRunSteps.id })
    .from(schema.agentRunSteps)
    .where(
      and(
        eq(schema.agentRunSteps.runId, row.id),
        eq(schema.agentRunSteps.kind, "context"),
        sql`${schema.agentRunSteps.data}->>'heldLane' = ${reason}`,
      ),
    )
    .limit(1);
  if (!said) await addRunStep(db, row, "context", { heldLane: reason, since: new Date(now).toISOString() });
  const at = now + LANE_RETRY_MS;
  await enqueue(db, {
    orgId: row.orgId,
    kind: "agent_run.execute",
    payload: { runId: row.id },
    dedupeKey: `agent_run.execute:${row.id}:lane:${Math.floor(at / LANE_RETRY_MS)}`,
    runAt: new Date(at),
    maxAttempts: 4,
  });
  return true;
}

/** Why a run was held in its lane, from its steps (the latest hold), or null when it never was. */
export async function heldLaneOf(db: Executor, runId: string): Promise<HoldReason | null> {
  const [row] = await db
    .select({ reason: sql<string>`${schema.agentRunSteps.data}->>'heldLane'` })
    .from(schema.agentRunSteps)
    .where(and(eq(schema.agentRunSteps.runId, runId), sql`${schema.agentRunSteps.data} ? 'heldLane'`))
    .orderBy(desc(schema.agentRunSteps.createdAt))
    .limit(1);
  return row?.reason === "task-limit" || row?.reason === "server-busy" ? row.reason : null;
}
