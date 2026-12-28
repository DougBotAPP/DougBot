import { type Database, rowsOf, type SQL, schema, sql } from "@dougbot/db";
import { INTEGRATION_DELIVERY_JOB } from "./integrations/author";

// Rows of finished work a server no longer needs, deleted past a time the operator sets
// (docs/adr/doug-0205-retention-of-finished-work.md).

const { outbox, agentRuns, agentRunSteps, agentWorks, sessions, verifications, organizationJoinCodeEvents } = schema;

/**
 * Jobs queued only as what they are about is made (a message, a run, an organization's day): nothing can ask for one
 * again months later, so their rows may go. Every other kind with a dedupe key keeps its row for good: the key is what
 * stops a welcome, a reminder or a charge from happening twice. A new kind is kept until it is listed here.
 */
export const JOBS_ASKED_ONCE = [
  "message.posted",
  "notifications.message",
  "search.index",
  "threads.assess",
  "agent_run.execute",
  "context.consolidate",
  INTEGRATION_DELIVERY_JOB,
];

export interface PruneOptions {
  /** Finished this many days ago or more; 0: nothing goes. */
  days: number;
  now?: Date;
  /** Rows looked at by one statement: each is its own transaction, so nothing waits long on a first pass. */
  batch?: number;
  /** Asked between statements: true ends the pass (a server stopping); the next one starts over. */
  stop?: () => boolean;
}

/**
 * Walks `table` from its oldest row to `cutoff`, by (created_at, id), a page a statement. `remove` deletes what may go
 * of the page (the CTE `page (id, created_at)`) and returns a row for each. By the time of creation, which is indexed
 * on both tables, and not by id: rows made in SQL have random ones.
 */
async function sweep(
  db: Database,
  { days, now = new Date(), batch = 2_000, stop }: PruneOptions,
  table: SQL,
  remove: (cutoff: SQL) => SQL,
): Promise<number> {
  if (days <= 0) return 0;
  const cutoff = sql`${new Date(now.getTime() - days * 86_400_000).toISOString()}::timestamptz`;
  let total = 0;
  let after = sql``;
  while (!stop?.()) {
    const [page] = rowsOf<{ last_at: string | null; last_id: string | null; seen: number; gone: number }>(
      await db.execute(sql`with page as materialized (
          select t.id, t.created_at from ${table} t where t.created_at < ${cutoff} ${after}
          order by t.created_at, t.id limit ${batch}
        ), gone as (${remove(cutoff)})
        select (select count(*)::int from page) as seen, (select count(*)::int from gone) as gone,
          l.created_at::text as last_at, l.id as last_id
        from (select 1) one left join (select * from page order by created_at desc, id desc limit 1) l on true`),
    );
    total += page?.gone ?? 0;
    if (!page?.last_at || page.seen < batch) break;
    after = sql`and (t.created_at, t.id) > (${page.last_at}::timestamptz, ${page.last_id}::uuid)`;
  }
  return total;
}

/**
 * Deletes finished jobs past their time: the ones with no dedupe key, and the kinds nothing asks for twice
 * (`JOBS_ASKED_ONCE`). Returns how many went.
 */
export const pruneFinishedJobs = (db: Database, options: PruneOptions) =>
  sweep(
    db,
    options,
    sql`${outbox}`,
    (cutoff) => sql`delete from ${outbox} o using page where o.id = page.id and o.status in ('done', 'failed')
      and coalesce(o.completed_at, o.next_attempt_at) < ${cutoff}
      and (o.dedupe_key is null or o.kind in (${sql.join(
        JOBS_ASKED_ONCE.map((kind) => sql`${kind}`),
        sql`, `,
      )}))
      returning 1`,
  );

/**
 * Deletes the steps of runs that ended past their time, never of one whose long work still goes on. The run, its
 * message, its usage and its audit rows stay. Returns how many steps went.
 */
export const pruneRunSteps = (db: Database, options: PruneOptions) =>
  sweep(
    db,
    // A run can have thousands of steps.
    { batch: 200, ...options },
    sql`${agentRuns}`,
    (cutoff) => sql`delete from ${agentRunSteps} s using page join ${agentRuns} r on r.id = page.id
      where s.run_id = page.id and r.status in ('done', 'failed', 'canceled')
        and coalesce(r.finished_at, r.updated_at) < ${cutoff}
        and not exists (select 1 from ${agentWorks} w where w.id = r.work_id and w.status in ('queued', 'live'))
      returning 1`,
  );

/** Maximum ephemeral rows deleted per statement so backlog cleanup never holds long table/row locks. */
export const EPHEMERAL_PRUNE_BATCH = 5_000;
/** Expired sessions are kept this many days past `expires_at` before pruning. */
export const SESSION_RETENTION_DAYS = 7;
/** Expired verification tokens are kept this many days past `expires_at` before pruning. */
export const VERIFICATION_RETENTION_DAYS = 1;
/** Join-code rate-limit events older than this many days are pruned. */
export const JOIN_CODE_EVENT_RETENTION_DAYS = 90;

export interface EphemeralPruneOptions {
  /** Age past expiry/creation in days (default depends on table). 0 disables pruning. */
  days?: number;
  now?: Date;
  /** Rows deleted per statement (default `EPHEMERAL_PRUNE_BATCH`). */
  batch?: number;
  /** Asked between statements: true stops the pass cleanly during shutdown. */
  stop?: () => boolean;
}

async function pruneByCutoff(
  db: Database,
  { days, now = new Date(), batch = EPHEMERAL_PRUNE_BATCH, stop }: EphemeralPruneOptions & { days: number },
  removeBatch: (cutoff: SQL, limit: number) => SQL,
): Promise<number> {
  if (days <= 0) return 0;
  const limit = Math.max(1, Math.floor(batch));
  const cutoff = sql`${new Date(now.getTime() - days * 86_400_000).toISOString()}::timestamptz`;
  let total = 0;
  while (!stop?.()) {
    const [row] = rowsOf<{ gone: number }>(await db.execute(removeBatch(cutoff, limit)));
    const gone = row?.gone ?? 0;
    total += gone;
    if (gone < limit) break;
  }
  return total;
}

/** Deletes expired Better Auth sessions past `expires_at` by `days` (default 7) in bounded batches. */
export const pruneExpiredSessions = (db: Database, options: EphemeralPruneOptions = {}) =>
  pruneByCutoff(
    db,
    { days: SESSION_RETENTION_DAYS, ...options },
    (cutoff, limit) => sql`with victim as materialized (
        select id from ${sessions}
        where expires_at < ${cutoff}
        limit ${limit}
        for update skip locked
      ), gone as (
        delete from ${sessions} t using victim v where t.id = v.id
        returning 1
      )
      select count(*)::int as gone from gone`,
  );

/** Deletes expired verification tokens past `expires_at` by `days` (default 1) in bounded batches. */
export const pruneExpiredVerifications = (db: Database, options: EphemeralPruneOptions = {}) =>
  pruneByCutoff(
    db,
    { days: VERIFICATION_RETENTION_DAYS, ...options },
    (cutoff, limit) => sql`with victim as materialized (
        select id from ${verifications}
        where expires_at < ${cutoff}
        limit ${limit}
        for update skip locked
      ), gone as (
        delete from ${verifications} t using victim v where t.id = v.id
        returning 1
      )
      select count(*)::int as gone from gone`,
  );

/** Deletes old join-code rate-limit events past `at` by `days` (default 90) in bounded batches. */
export const pruneOldJoinCodeEvents = (db: Database, options: EphemeralPruneOptions = {}) =>
  pruneByCutoff(
    db,
    { days: JOIN_CODE_EVENT_RETENTION_DAYS, ...options },
    (cutoff, limit) => sql`with victim as materialized (
        select id from ${organizationJoinCodeEvents}
        where at < ${cutoff}
        limit ${limit}
        for update skip locked
      ), gone as (
        delete from ${organizationJoinCodeEvents} t using victim v where t.id = v.id
        returning 1
      )
      select count(*)::int as gone from gone`,
  );

/** Bounds ephemeral auth and join-code tables in bounded batches, stopping cleanly between batches on shutdown. */
export async function pruneEphemeralTables(
  db: Database,
  options: Omit<EphemeralPruneOptions, "days"> = {},
): Promise<{ sessions: number; verifications: number; joinCodeEvents: number }> {
  const expiredSessions = await pruneExpiredSessions(db, options);
  const expiredVerifications = await pruneExpiredVerifications(db, options);
  const joinCodeEvents = await pruneOldJoinCodeEvents(db, options);
  return { sessions: expiredSessions, verifications: expiredVerifications, joinCodeEvents };
}
