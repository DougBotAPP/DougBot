import { and, type Database, type Executor, eq, rowsOf, schema, sql } from "@dougbot/db";
import { modelProvider, ProviderError, parseCustomModel } from "@dougbot/providers";
import type { Agent } from "./agents";
import { enqueue } from "./outbox";

const { agentRuns } = schema;

/**
 * The line for one API key while its provider rate-limits it. Runs parked on the same limit all woke on their own
 * timers and tripped it again, so only one tries at a time: the head (a run a person waits on, then the longest parked)
 * makes the call. It passes and the next goes `KEY_LINE_SPACING_MS` later (`kickKeyLine`); it fails and it parks on the
 * outage ladder, the others behind it. Nothing else slows an agent down: a run joins only once its key was refused.
 * Every run keeps a wake job of its own, so a head that ends any other way loses no one.
 */
export const KEY_LINE_SPACING_MS = 5_000;

/** The longest a run a person waits on stays parked on a limit: a new message may wait behind it, never for an hour. */
export const KEY_LINE_PERSON_MINUTES = 15;

/** How often a run looks again while the head's call is out. A look reads the database, never the provider. */
export const KEY_LINE_LOOK_MS = 30_000;

/** A head that said nothing for this long died with its process: the next one goes. */
export const KEY_LINE_TRY_MS = 5 * 60_000;

/**
 * What a parked run keeps for its line (`transcript.outage`). `at`: when its wake job looks next, moved by every look,
 * so an `at` long past means no job is coming for it; `triedAt`: its call is out.
 */
export interface KeyLinePlace {
  line?: string;
  at?: number;
  people?: boolean;
  triedAt?: number;
}

/** A failure that says the key is at its rate limit, not that the provider is down. */
export const rateLimited = (error: unknown) =>
  error instanceof ProviderError && error.status === 429 && error.retryable;

/** The key a run's calls go on: an endpoint's own, the one pinned to its agent, else its provider's default. */
export const keyLineOf = (agent: Pick<Agent, "credentialId" | "model">) =>
  parseCustomModel(agent.model)?.credentialId ??
  agent.credentialId ??
  `default:${modelProvider(agent.model) ?? agent.model}`;

const outage = (field: string) => sql`${agentRuns.transcript}->'outage'->>${sql.raw(`'${field}'`)}`;
const inLine = (orgId: string, line: string) => and(eq(agentRuns.orgId, orgId), sql`${outage("line")} = ${line}`);
const peopleSql = sql`coalesce((${outage("people")})::boolean, false)`;
const sinceSql = sql`coalesce((${outage("since")})::bigint, 0)`;
const rankSql = sql<number>`(case when ${peopleSql} then 0 else 1 end)`;
const atSql = sql`coalesce((${outage("at")})::bigint, 0)`;

/**
 * Holds its place: parked here with a job still coming. A run that came back and then parked on something else (its
 * budget, for a month) keeps its `outage` until a model call answers, and must not hold the runs behind it.
 */
const holdsPlace = (now: number) =>
  and(sql`${agentRuns.transcript}->>'waitingForBrain' is null`, sql`${atSql} > ${now - KEY_LINE_TRY_MS}::bigint`);

const setOutage = (db: Executor, id: string, field: "at" | "triedAt", value: number) =>
  db
    .update(agentRuns)
    .set({
      transcript: sql`jsonb_set(${agentRuns.transcript}, ${`{outage,${field}}`}::text[], ${String(value)}::jsonb)`,
    })
    .where(eq(agentRuns.id, id));

/**
 * Whether this parked run may try now. Null: go, and the runs behind it wait for it. Otherwise `retryAt` says when to
 * look again: right after the run ahead tries, or soon while another's call is out. A run a person waits on goes
 * ahead of agents' work and doesn't wait on an agent's call that is out, only on another person's: a dozen messages to
 * one agent are all people's, and they are the burst this line is for.
 */
export async function keyLineGate(
  db: Database,
  run: { id: string; orgId: string },
  line: string,
  now = Date.now(),
): Promise<{ retryAt: number } | null> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`key-line:${run.orgId}:${line}`}))`);
    const [own] = await tx.select({ rank: rankSql, since: sinceSql }).from(agentRuns).where(eq(agentRuns.id, run.id));
    if (!own) return null;
    const person = Number(own.rank) === 0;
    const cutoff = now - KEY_LINE_TRY_MS;
    const [scan] = rowsOf<{ ahead_at: string | number | null; has_out: boolean }>(
      await tx.execute(sql`
        with candidates as materialized (
          select
            ${agentRuns.id} as id,
            ${agentRuns.status} as status,
            ${peopleSql} as people,
            ${rankSql} as rank,
            ${sinceSql} as since,
            ${atSql} as at,
            coalesce((${outage("triedAt")})::bigint, 0) as tried_at,
            (${agentRuns.transcript}->>'waitingForBrain' is null) as no_brain_wait
          from ${agentRuns}
          where ${agentRuns.orgId} = ${run.orgId}
            and ${agentRuns.status} in ('waiting_input', 'running')
            and ${agentRuns.id} <> ${run.id}
            and ${outage("line")} = ${line}
        )
        select
          (
            select c.at
            from candidates c
            where c.status = 'waiting_input'
              and c.no_brain_wait
              and c.at > ${cutoff}::bigint
              and (c.rank, c.since, c.id) < (${own.rank}::int, ${own.since}::bigint, ${run.id}::uuid)
            order by c.rank, c.since, c.id
            limit 1
          ) as ahead_at,
          exists (
            select 1
            from candidates c
            where c.tried_at > ${cutoff}::bigint
              ${person ? sql`and c.people` : sql``}
          ) as has_out
      `),
    );
    const later = async (retryAt: number) => {
      await setOutage(tx, run.id, "at", retryAt);
      return { retryAt };
    };
    if (scan && scan.ahead_at !== null && scan.ahead_at !== undefined) {
      return later(Math.max(now, Number(scan.ahead_at) || 0) + KEY_LINE_SPACING_MS);
    }
    if (scan?.has_out) return later(now + (person ? KEY_LINE_SPACING_MS : KEY_LINE_LOOK_MS));
    await setOutage(tx, run.id, "triedAt", now);
    return null;
  });
}

/** The head's call passed: the next in the line tries once the spacing is over. One job per wait. */
export async function kickKeyLine(db: Executor, orgId: string, line: string) {
  const [head] = await db
    .select({ id: agentRuns.id, waitId: sql<string | null>`${outage("waitId")}` })
    .from(agentRuns)
    .where(and(inLine(orgId, line), eq(agentRuns.status, "waiting_input"), holdsPlace(Date.now())))
    .orderBy(rankSql, sinceSql, agentRuns.id)
    .limit(1);
  if (!head?.waitId) return;
  await enqueue(db, {
    orgId,
    kind: "agent_run.execute",
    payload: { runId: head.id, wait: head.waitId },
    dedupeKey: `agent_run.execute:${head.id}:key-line:${head.waitId}`,
    runAt: new Date(Date.now() + KEY_LINE_SPACING_MS),
    maxAttempts: 4,
  });
}
