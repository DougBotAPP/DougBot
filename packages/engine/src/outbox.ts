import { startInFlight } from "@dougbot/adapters/in-flight";
import { and, type Database, type Executor, eq, inArray, rowsOf, type SQL, schema, sql } from "@dougbot/db";
import { ProviderError } from "@dougbot/providers";
import { runAutomatically } from "./audit-chain";
import { errorNumber } from "./errors";
import { percentile } from "./format";

const { outbox } = schema;
const TEAM_IMPORT = "doug_team.skills";

export type OutboxJob = typeof outbox.$inferSelect;

/**
 * Postgres outbox + job queue (docs/adr/0005-postgres-outbox.md).
 *
 * - `enqueue` runs inside the caller's transaction, so the job exists iff the
 *   change that caused it committed.
 * - Workers claim due rows with `FOR UPDATE SKIP LOCKED` and a lease, renewed
 *   while the handler runs; a worker that dies mid-job stops renewing, loses
 *   the lease and another worker retries it. Not the job of an agent run
 *   still running: the stale-run sweep takes that one (`orphanedRunJobSql`).
 * - Renewing, finishing and failing a job are fenced by its claim (`held`):
 *   a late worker never overwrites a later claim, its own included.
 * - Failures retry with backoff until `max_attempts`, then the row is `failed`.
 *
 * Handlers must be idempotent: a job can run more than once (lease expiry).
 */
export interface EnqueueInput {
  /** Null only for jobs outside any organization (e.g. a password-reset email). */
  orgId: string | null;
  kind: string;
  payload: Record<string, unknown>;
  /** Enqueueing the same key twice is a no-op. */
  dedupeKey?: string;
  runAt?: Date;
  maxAttempts?: number;
}

/** Answers whether the row was written: a job whose key another one already holds is not (`false`). */
export async function enqueue(db: Executor, input: EnqueueInput): Promise<boolean> {
  const rows = await db
    .insert(outbox)
    .values({
      orgId: input.orgId,
      kind: input.kind,
      payload: input.payload,
      dedupeKey: input.dedupeKey,
      nextAttemptAt: input.runAt ?? new Date(),
      maxAttempts: input.maxAttempts ?? 8,
    })
    .onConflictDoNothing()
    .returning({ id: outbox.id });
  return rows.length > 0;
}

/**
 * A claimed job is invisible to other workers for this long; `runJob` renews it every third of it while the handler
 * runs. Also how late the jobs of a worker that died come back.
 */
export const DEFAULT_LEASE_MS = 2 * 60_000;

/** A handler still running after this (hung on a socket) stops renewing: its lease expires and another worker retries. */
export const MAX_RENEWED_MS = 6 * 3600_000;

/** Delay before attempt n+1 after n failed attempts (last value repeats). */
export const RETRY_BACKOFF_MS = [5_000, 30_000, 2 * 60_000, 10 * 60_000, 30 * 60_000, 60 * 60_000, 3 * 3600_000];

export const retryDelayMs = (attempts: number) =>
  RETRY_BACKOFF_MS[Math.min(Math.max(attempts, 1), RETRY_BACKOFF_MS.length) - 1] ?? 60_000;

export interface ClaimOptions {
  workerId: string;
  batchSize?: number;
  leaseMs?: number;
  now?: Date;
  /** At most this many quick jobs in this claim: the pump's room for them (`LaneLimits`). Undefined: no cap. */
  maxQuick?: number;
  /** Kinds this process leaves to the others: a worker process leaves `APP_JOB_KINDS` to the app. */
  skipKinds?: string[];
  /**
   * At most this many long jobs in this claim (`LONG_JOB_KINDS`), background ones included: the pump's
   * free long slots. Undefined: no cap (batches, tests).
   */
  maxLong?: number;
  /** Team archives still fitting in this worker's memory budget. */
  maxTeamImports?: number;
  /**
   * At most this many background jobs in this claim (`backgroundJobSql`): the pump's free background
   * slots. Undefined: no cap (batches, tests).
   */
  maxBackground?: number;
  /** Measurements: `queue_wait_ms` for each claimed job (from when it was due to when a worker took it). */
  onTiming?(name: string, ms: number, attrs: Record<string, unknown>): void;
}

/** A claimed job, and its lane: long work and background work count against the pump's slots for them. */
export type ClaimedJob = OutboxJob & { long: boolean; background: boolean };

/**
 * Kinds that can hold a slot for minutes, or that sweeps queue by the hundred with nobody waiting on them
 * (ADR 0053 §10). They share the long slots, so a quick job (a message's routing, its notifications, search
 * indexing, push, email) never waits behind them. Every other kind is quick. Background work is long too.
 */
export const LONG_JOB_KINDS = [
  "video.studio",
  "doug_council.run",
  "agent_run.execute",
  "routine.run",
  "autonomy.later",
  "agent_work.check_in",
  "agent.follow_up",
  // A WhatsApp answer waits on the agent's brain and then types at a person's pace (doug-0002).
  "whatsapp.agent_reply",
  "context.consolidate",
  "context.reflect",
  "context.summarize_ahead",
  // A closed session's compaction (docs/adr/doug-0056-conversation-sessions.md): a model call, nobody waits on it.
  "session.compact",
  "search.reindex",
  "storage.migrate",
  "skills.update",
  // A Doug team's third-party skills, read from GitHub after the team is made (docs/adr/doug-0030-time-doug.md): the
  // same reads as an update, and a quick job never waits behind them.
  TEAM_IMPORT,
  "vault.sync",
  "org.delete",
  "account.delete",
  "channel.delete",
  "org.files.purge",
  "user.files.purge",
  // The right hand's sweeps: a card per member at the same hour, a look at each workspace every few minutes.
  "team_week.post",
  "team_day.post",
  "team_watch.check",
];

const longJobSql = inArray(outbox.kind, LONG_JOB_KINDS);
const LONG_KINDS = new Set(LONG_JOB_KINDS);
/** The only kinds `backgroundJobSql` can take (all long). */
const BACKGROUND_KINDS = new Set(["routine.run", "agent_run.execute", "doug_council.run"]);

/**
 * Kinds only a process serving the app runs (`SERVER_ROLE=all`), never a worker: a push waits while its person has the
 * app open, and in core only the process holding their socket knows that (`Presence`, in memory).
 */
export const APP_JOB_KINDS = ["push.send"];

/** The id under `key` in a job's payload (null for a malformed payload). */
const payloadId = (key: "runId" | "routineRunId") => {
  const field = sql.raw(`'${key}'`);
  return sql`case when ${outbox.payload}->>${field} ~ '^[0-9a-fA-F-]{36}$' then (${outbox.payload}->>${field})::uuid end`;
};

/** The run an `agent_run.execute` job executes (null for a malformed payload). */
const runOfJob = payloadId("runId");

/**
 * Background work (ADR 0053 §10): a routine firing (`routine.run`), or the execution of a routine's
 * background run (`agent_run.execute` of a run with `agent_runs.background`). A person's message never
 * waits behind it: it holds at most half of a worker's long slots. Councils share that limit. All are in `LONG_JOB_KINDS`.
 * A widget's test before it is made (a draft, ADR 0135 §16) isn't: its creator watches the preview build, so its
 * routine's firing and its run take a person's slots.
 */
const backgroundJobSql = sql`(${outbox.kind} = 'doug_council.run' or (${outbox.kind} = 'routine.run' and not exists (
    select 1 from ${schema.routineRuns} rr join ${schema.dashboardWidgets} w on w.routine_id = rr.routine_id and w.draft
    where rr.id = ${payloadId("routineRunId")}))
  or (${outbox.kind} = 'agent_run.execute' and exists (
    select 1 from ${schema.agentRuns} r where r.id = ${runOfJob} and r.background and not exists (
      select 1 from ${schema.dashboardWidgets} w join ${schema.routineRuns} rr on rr.routine_id = w.routine_id
      where w.org_id = r.org_id and w.draft and rr.agent_run_id = r.id))))`;

/**
 * The job of a run still `running`. When its worker stops holding it without handing it back (it died, or a step
 * outlived the shutdown's drain), the stale-run sweep takes it (`recoverStaleRuns`: a tool cut in half fails the
 * run instead of running twice), never a plain retry.
 */
const orphanedRunJobSql = sql`(${outbox.kind} = 'agent_run.execute' and exists (
  select 1 from ${schema.agentRuns} r where r.id = ${runOfJob} and r.status = 'running'))`;

const LEASE_LOST = "lease expired on the final attempt";

/** Each lane's jobs, less the kinds this process leaves to the others (`ClaimOptions.skipKinds`). */
function laneJobs(skipKinds: string[] = []): Record<Lane, SQL> {
  const mine = skipKinds.length > 0 ? sql` and not ${inArray(outbox.kind, skipKinds)}` : sql``;
  return {
    quick: sql`not ${longJobSql}${mine}`,
    long: sql`${longJobSql} and not ${backgroundJobSql}${mine}`,
    background: sql`${backgroundJobSql}${mine}`,
  };
}

/**
 * Claims due jobs: pending ones whose time has come, and processing ones whose lease expired (except a dead
 * worker's agent run, `orphanedRunJobSql`). Quick jobs first, then long ones up to `maxLong` in the slots left,
 * then background ones up to `maxBackground` in the long room left.
 */
export async function claimJobs(db: Database, options: ProcessOptions): Promise<ClaimedJob[]> {
  const now = options.now ?? new Date();
  const batch = options.batchSize ?? 20;
  const lanes = laneJobs(options.skipKinds);
  // A lane is claimed only when a job of its kinds may be due: most rounds of a pump (every job that ends starts one)
  // find nothing, and each lane's claim is a statement that ranks workspaces' turns.
  const due = await dueKindCounts(db, now, options.skipKinds);
  if (due.length === 0) return [];
  let quickDue = 0;
  let longDue = 0;
  let dueBgCandidates = 0;
  for (const row of due) {
    if (LONG_KINDS.has(row.kind)) longDue += row.n;
    else quickDue += row.n;
    if (BACKGROUND_KINDS.has(row.kind)) dueBgCandidates += row.n;
  }
  const quickRoom = Math.min(batch, options.maxQuick ?? batch);
  const quick =
    quickRoom > 0 && quickDue > 0
      ? await claimWhere(db, options, now, lanes.quick, quickRoom, false, false, quickDue === 1)
      : [];
  const longRoom = Math.min(batch - quick.length, options.maxLong ?? batch);
  // An import holds the archive and its chunks (up to 50 MiB each), plus the expanded skill.
  // Keep the normal order for the first turns. Fill the rest with non-imports only, even if a
  // new import arrives between counting and claiming. Never lease jobs just to wait for memory.
  const maxImports = options.maxTeamImports ?? longRoom;
  const first =
    maxImports >= longRoom || due.some((row) => row.kind === TEAM_IMPORT) ? Math.min(longRoom, maxImports) : 0;
  const long =
    first > 0 && longDue > 0 ? await claimWhere(db, options, now, lanes.long, first, true, true, longDue === 1) : [];
  if (first < longRoom && due.some((row) => row.kind !== TEAM_IMPORT && LONG_KINDS.has(row.kind))) {
    const filter = sql`${lanes.long} and ${outbox.kind} <> ${TEAM_IMPORT}`;
    long.push(...(await claimWhere(db, options, now, filter, longRoom - long.length, true)));
  }
  const room = Math.min(longRoom - long.length, options.maxBackground ?? batch);
  // Every due row of `BACKGROUND_KINDS` (`agent_run.execute`, `routine.run`) is either long or background.
  // If `long` already claimed as many rows of those kinds as were due, no background row can be due right now.
  let claimedBgCandidates = 0;
  for (const job of long) if (BACKGROUND_KINDS.has(job.kind)) claimedBgCandidates++;
  const bgRemaining = dueBgCandidates - claimedBgCandidates;
  const background =
    room > 0 && bgRemaining > 0
      ? await claimWhere(db, options, now, lanes.background, room, false, true, bgRemaining === 1)
      : [];
  const claimed: ClaimedJob[] = [
    ...quick.map((job) => ({ ...job, long: false, background: false })),
    ...long.map((job) => ({ ...job, long: true, background: false })),
    ...background.map((job) => ({ ...job, long: true, background: true })),
  ];

  // A job whose lease expired after its final attempt is not retried again. Its worker died or hung on it, which
  // nothing else sees: it is told as a failed job.
  const runnable: ClaimedJob[] = [];
  for (const job of claimed) {
    if (job.attempts > job.maxAttempts) {
      await db
        .update(outbox)
        .set({ status: "failed", lockedUntil: null, lastError: job.lastError ?? LEASE_LOST })
        .where(eq(outbox.id, job.id));
      options.onError?.(job, new Error(LEASE_LOST), "failed");
    } else {
      runnable.push(job);
      options.onTiming?.("queue_wait_ms", Math.max(0, now.getTime() - job.nextAttemptAt.getTime()), {
        jobId: job.id,
        kind: job.kind,
        attempt: job.attempts,
        long: job.long,
        background: job.background,
      });
    }
  }
  return runnable;
}

/**
 * The kinds (and counts) of the jobs that may be due at `now`, less `skipKinds`: every job a claim could take is of
 * one of them (pending and due, or leased past its lease). Read on the outbox's two partial indexes of open jobs.
 */
async function dueKindCounts(
  db: Database,
  now: Date,
  skipKinds: string[] = [],
): Promise<{ kind: string; n: number }[]> {
  const at = sql`${now.toISOString()}::timestamptz`;
  const rows = await db
    .select({ kind: outbox.kind, n: sql<number>`count(*)::int` })
    .from(outbox)
    .where(
      sql`(${outbox.status} = 'pending' and ${outbox.nextAttemptAt} <= ${at})
        or (${outbox.status} = 'processing' and ${outbox.lockedUntil} < ${at} and not ${orphanedRunJobSql})`,
    )
    .groupBy(outbox.kind);
  return skipKinds.length === 0 ? rows : rows.filter((row) => !skipKinds.includes(row.kind));
}

/**
 * Whose turn a job takes: its workspace's. Jobs of no workspace (an email to an address, an account's contact) take
 * theirs by kind, so a backfill of one kind waits on itself alone. Bytewise ("C"), not the database's collation: every
 * claim sorts the lane's due jobs by it.
 */
const turnKey = sql`coalesce(${outbox.orgId}::text, ${outbox.kind}) collate "C"`;

/**
 * One statement (no transaction round trips): lock due rows matching `filter`, skipping locked ones; lease them.
 * Workspaces take turns (ADR 0163): each one's due jobs are ranked oldest first, after the jobs of the lane it
 * already runs on any worker, so a workspace that holds more than another one waiting claims after it, and one
 * workspace's burst, however long, queues only that workspace. Ranked without locks (a window can't take
 * `FOR UPDATE`), then locked and checked again: only the first turns, twice the claim and some, so the lock looks each
 * one up by its id, with room for the ones another worker is taking.
 */
function claimWhere(
  db: Database,
  options: ClaimOptions,
  now: Date,
  filter: SQL,
  limit: number,
  foreground = false,
  mayHaveRuns = true,
  singleDue = false,
) {
  const leaseUntil = new Date(now.getTime() + (options.leaseMs ?? DEFAULT_LEASE_MS));
  const at = sql`${now.toISOString()}::timestamptz`;
  const expiredProcessing = mayHaveRuns
    ? sql`(${outbox.status} = 'processing' and ${outbox.lockedUntil} < ${at} and not ${orphanedRunJobSql})`
    : sql`(${outbox.status} = 'processing' and ${outbox.lockedUntil} < ${at})`;
  const due = sql`((${outbox.status} = 'pending' and ${outbox.nextAttemptAt} <= ${at})
      or ${expiredProcessing})
    and ${filter}`;
  if (singleDue) {
    // Only one due job in this lane: workspace turn ranking cannot change the order, so skip the `busy`/`turns` CTEs.
    return db
      .update(outbox)
      .set({
        status: "processing",
        attempts: sql`${outbox.attempts} + 1`,
        lockedUntil: leaseUntil,
        lockedBy: options.workerId,
      })
      .where(
        sql`${outbox.id} in (
          select ${outbox.id} from ${outbox}
          where ${due}
          order by ${outbox.nextAttemptAt}, ${outbox.id}
          limit 1
          for update skip locked)`,
      )
      .returning();
  }
  // ponytail: every due job of the lane is read and sorted by workspace (the claim read them all before turns too: the
  // due condition's two states can't come in order from the partial indexes); about 60 ms for 100,000 on PGlite. Past
  // backlogs like that, an index on (workspace, due) and a lateral per workspace.
  // A pinned control lookup or verified pointer resume can pass one speech pause's worth of
  // new work in its own workspace. Real due times still drive eligibility, timing
  // and ties between workspaces. Retries and expired leases get no preference.
  const rankAt = foreground
    ? sql`case when ${outbox.kind} = 'agent_run.execute' and ${outbox.attempts} = 0
        and (${outbox.payload}->'pointResume' = 'true'::jsonb or ${outbox.payload}->'pointLookup' = 'true'::jsonb)
        then ${outbox.nextAttemptAt} - interval '360 milliseconds' else ${outbox.nextAttemptAt} end`
    : sql`${outbox.nextAttemptAt}`;
  const room = limit * 2 + 64;
  return db
    .update(outbox)
    .set({
      status: "processing",
      attempts: sql`${outbox.attempts} + 1`,
      lockedUntil: leaseUntil,
      lockedBy: options.workerId,
    })
    .where(
      sql`${outbox.id} in (
        with busy as materialized (
          select ${turnKey} as key, count(*)::int as n from ${outbox}
          where ${outbox.status} = 'processing' and ${outbox.lockedUntil} >= ${at} and ${filter}
          group by 1
        ), turns as materialized (
          select c.id, c.due_at, coalesce(b.n, 0) + c.nth as turn
          from (
            select ${outbox.id} as id, ${turnKey} as key, ${outbox.nextAttemptAt} as due_at,
              row_number() over (partition by ${turnKey} order by ${rankAt}, ${outbox.id}) as nth
            from ${outbox} where ${due}
          ) c left join busy b on b.key = c.key
          where c.nth <= ${room}
          order by turn, c.due_at
          limit ${room}
        )
        select ${outbox.id} from ${outbox} join turns t on t.id = ${outbox.id}
        where ${due}
        order by t.turn, t.due_at
        limit ${limit}
        for update of ${outbox} skip locked)`,
    )
    .returning();
}

/**
 * This claim of the job, still held. A worker's id is one per process, so the attempt it was claimed for tells this
 * claim from a later one by the same worker.
 */
const held = (job: OutboxJob) =>
  and(
    eq(outbox.id, job.id),
    eq(outbox.status, "processing"),
    eq(outbox.lockedBy, job.lockedBy ?? ""),
    eq(outbox.attempts, job.attempts),
  );

/** Extends a running job's lease, unless it was taken over. Returns whether it still holds the job. */
export async function renewLease(
  db: Database,
  job: OutboxJob,
  leaseMs = DEFAULT_LEASE_MS,
  now = new Date(),
): Promise<boolean> {
  const rows = await db
    .update(outbox)
    .set({ lockedUntil: new Date(now.getTime() + leaseMs) })
    .where(held(job))
    .returning({ id: outbox.id });
  return rows.length > 0;
}

/** Marks a job done, unless it was taken over after its lease expired. */
export async function completeJob(db: Database, job: OutboxJob, now = new Date()): Promise<boolean> {
  const rows = await db
    .update(outbox)
    .set({ status: "done", completedAt: now, lockedUntil: null, lastError: null, lastErrorStatus: null })
    .where(held(job))
    .returning({ id: outbox.id });
  return rows.length > 0;
}

/** Back in the queue, due `now`, with the attempt it was claimed for given back: its worker stopped, not the job. */
const handedBack = (now: Date) => ({
  status: "pending" as const,
  attempts: sql`greatest(${outbox.attempts} - 1, 0)`,
  lockedUntil: null,
  lockedBy: null,
  nextAttemptAt: now,
});

/** A handler that stopped because its worker is shutting down throws an error with `handback: true`. */
export const isHandback = (error: unknown) => (error as { handback?: unknown } | null)?.handback === true;

/**
 * Records a failure: schedules a retry with backoff, or marks the job `failed`. A handback (`isHandback`) is no
 * failure: the job is due again at once, the attempt not spent.
 */
export async function failJob(
  db: Database,
  job: OutboxJob,
  error: unknown,
  options: { retryable: boolean; now?: Date },
): Promise<"retry" | "failed"> {
  const now = options.now ?? new Date();
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 2000);
  // An adapter's error says the status its provider answered (`EmailError`, `PushError`): kept beside the words.
  const said = { lastError: message, lastErrorStatus: errorNumber(error, "status", 100, 599) };
  if (isHandback(error)) {
    await db
      .update(outbox)
      .set({ ...handedBack(now), ...said })
      .where(held(job));
    return "retry";
  }
  const final = !options.retryable || job.attempts >= job.maxAttempts;
  const normal = now.getTime() + retryDelayMs(job.attempts);
  // A 429 can arrive just before a quota window resets. Don't spend attempts while it is still closed.
  const announced = error instanceof ProviderError ? error.retryNotBefore : undefined;
  const next =
    announced && Number.isFinite(announced)
      ? Math.max(normal, Math.min(announced, now.getTime() + Math.max(...RETRY_BACKOFF_MS)))
      : normal;
  await db
    .update(outbox)
    .set(
      final
        ? { status: "failed", ...said, lockedUntil: null }
        : {
            status: "pending",
            ...said,
            lockedUntil: null,
            nextAttemptAt: new Date(next),
          },
    )
    .where(held(job));
  return final ? "failed" : "retry";
}

/**
 * A stopping worker's jobs still running: back in the queue at once for the next instance instead of waiting out
 * their lease. Not a run still `running` (`orphanedRunJobSql`): its step may still be under way, a tool that
 * ignores the shutdown included, so the sweep decides once its beat stops. Returns how many.
 */
export async function releaseJobs(db: Database, workerId: string, now = new Date()): Promise<number> {
  const rows = await db
    .update(outbox)
    .set(handedBack(now))
    .where(and(eq(outbox.status, "processing"), eq(outbox.lockedBy, workerId), sql`not ${orphanedRunJobSql}`))
    .returning({ id: outbox.id });
  return rows.length;
}

/** Throw from a handler to fail the job without retrying. `status`: the HTTP status behind it, when a provider refused. */
export class PermanentJobError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "PermanentJobError";
  }
}

export interface JobContext {
  /** True on the job's last allowed attempt: handlers should give up cleanly instead of rethrowing. */
  finalAttempt: boolean;
  /** Whether this claim still holds the job: a stale-run recovery may have taken it since. */
  owned?(): Promise<boolean>;
  /** The handler gave up on `error` without throwing (it ended its work as failed): told like a failed job. */
  failed?(error: unknown): void;
}

export type JobHandler = (job: OutboxJob, ctx: JobContext) => Promise<void>;
export type JobHandlers = Record<string, JobHandler>;

const isRetryable = (error: unknown) => {
  if (error instanceof PermanentJobError) return false;
  const flag = (error as { retryable?: unknown } | null)?.retryable;
  return typeof flag === "boolean" ? flag : true;
};

export interface ProcessOptions extends ClaimOptions {
  onError?: (job: OutboxJob, error: unknown, outcome: "retry" | "failed") => void;
}

/** Maximum jobs completed in a single batched UPDATE statement. */
const MAX_COMPLETE_BATCH = 64;

/**
 * Extends the leases of multiple running jobs in one fenced UPDATE, returning the `${id}:${attempts}` keys
 * of the claims still held by this worker. Lost claims are omitted so callers stop renewing them.
 */
export async function renewLeasesBatch(
  db: Database,
  jobs: OutboxJob[],
  leaseMs = DEFAULT_LEASE_MS,
  now = new Date(),
): Promise<Set<string>> {
  if (jobs.length === 0) return new Set();
  if (jobs.length === 1) {
    const job = jobs[0] as OutboxJob;
    const owned = await renewLease(db, job, leaseMs, now);
    return owned ? new Set([`${job.id}:${job.attempts}`]) : new Set();
  }
  const lockedBy = jobs[0]?.lockedBy;
  if (!lockedBy || jobs.some((j) => j.lockedBy !== lockedBy)) {
    const renewed = await Promise.all(
      jobs.map(async (j) => ((await renewLease(db, j, leaseMs, now)) ? `${j.id}:${j.attempts}` : null)),
    );
    return new Set(renewed.filter((k): k is string => k !== null));
  }
  const ids = `{${jobs.map((j) => j.id).join(",")}}`;
  const attempts = `{${jobs.map((j) => j.attempts).join(",")}}`;
  const until = new Date(now.getTime() + leaseMs).toISOString();
  const rows = rowsOf<{ id: string; attempts: number }>(
    await db.execute(sql`update ${outbox} o
      set locked_until = ${until}::timestamptz
      from unnest(${ids}::uuid[], ${attempts}::int[]) as v(id, attempts)
      where o.id = v.id
        and o.status = 'processing'
        and o.locked_by = ${lockedBy}
        and o.attempts = v.attempts
      returning o.id, o.attempts`),
  );
  return new Set(rows.map((r) => `${r.id}:${Number(r.attempts)}`));
}

/**
 * Marks a batch of jobs done in one fenced UPDATE (guarded by `id`, `status`, `locked_by`, and `attempts`).
 * Claims taken over after their lease expired are left untouched.
 */
export async function completeJobsBatch(db: Database, jobs: OutboxJob[], now = new Date()): Promise<void> {
  if (jobs.length === 0) return;
  if (jobs.length === 1) {
    await completeJob(db, jobs[0] as OutboxJob, now);
    return;
  }
  const lockedBy = jobs[0]?.lockedBy;
  if (!lockedBy || jobs.some((j) => j.lockedBy !== lockedBy)) {
    await Promise.all(jobs.map((j) => completeJob(db, j, now)));
    return;
  }
  const ids = `{${jobs.map((j) => j.id).join(",")}}`;
  const attempts = `{${jobs.map((j) => j.attempts).join(",")}}`;
  const at = now.toISOString();
  await db.execute(sql`update ${outbox} o
    set status = 'done',
        completed_at = ${at}::timestamptz,
        locked_until = null,
        last_error = null,
        last_error_status = null
    from unnest(${ids}::uuid[], ${attempts}::int[]) as v(id, attempts)
    where o.id = v.id
      and o.status = 'processing'
      and o.locked_by = ${lockedBy}
      and o.attempts = v.attempts`);
}

interface LeaseRenewer {
  /** Tracks a claimed job's lease until the returned untrack callback runs, its lease is lost, or MAX_RENEWED_MS passes. */
  track(job: OutboxJob): () => void;
}

/**
 * Worker-level lease renewer: keeps one unref'd interval for all in-flight jobs on a worker and renews them
 * in a single batched UPDATE per tick instead of spawning one timer and one query per job.
 */
function createLeaseRenewer(db: Database, leaseMs: number): LeaseRenewer {
  const active = new Map<string, { job: OutboxJob; until: number }>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let renewing = false;
  const stopIfEmpty = () => {
    if (active.size === 0 && timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };
  const tick = () => {
    if (renewing || active.size === 0) return;
    const nowMs = Date.now();
    const batch: { key: string; job: OutboxJob }[] = [];
    for (const [key, entry] of active) {
      if (nowMs > entry.until) active.delete(key);
      else batch.push({ key, job: entry.job });
    }
    if (batch.length === 0) {
      stopIfEmpty();
      return;
    }
    renewing = true;
    void renewLeasesBatch(
      db,
      batch.map((b) => b.job),
      leaseMs,
      new Date(nowMs),
    )
      .then(
        (renewed) => {
          // Taken over (our lease lapsed, or a stale-run recovery ended it): stop renewing lost claims.
          for (const { key } of batch) {
            if (!renewed.has(key)) active.delete(key);
          }
          stopIfEmpty();
        },
        () => undefined,
      )
      .finally(() => {
        renewing = false;
      });
  };
  return {
    track(job) {
      const key = `${job.id}:${job.attempts}`;
      const entry = { job, until: Date.now() + MAX_RENEWED_MS };
      active.set(key, entry);
      if (timer === null) {
        timer = setInterval(tick, leaseMs / 3);
        timer.unref?.();
      }
      return () => {
        if (active.get(key) === entry) active.delete(key);
        stopIfEmpty();
      };
    },
  };
}

interface CompletionBatcher {
  complete(job: OutboxJob): Promise<void>;
  flushAll(): void;
  drain(): Promise<void>;
}

/**
 * Micro-batches job completions on the same event-loop turn via `setImmediate` (flushing immediately once
 * `maxBatchSize` is reached or `flushAll`/`drain` is called) so concurrent jobs finish in one fenced UPDATE.
 */
function createCompletionBatcher(db: Database, now?: Date, maxBatchSize = MAX_COMPLETE_BATCH): CompletionBatcher {
  const pending: { job: OutboxJob; resolve: () => void; reject: (error: unknown) => void }[] = [];
  const inFlight = new Set<Promise<void>>();
  let scheduled: ReturnType<typeof setImmediate> | null = null;
  const schedule = () => {
    if (scheduled === null) {
      scheduled = setImmediate(() => {
        scheduled = null;
        flush();
      });
    }
  };
  const flush = () => {
    if (scheduled !== null) {
      clearImmediate(scheduled);
      scheduled = null;
    }
    if (pending.length === 0) return;
    const batch = pending.splice(0, maxBatchSize);
    if (pending.length > 0) schedule();
    const p = completeJobsBatch(
      db,
      batch.map((item) => item.job),
      now ?? new Date(),
    )
      .then(
        () => {
          for (const item of batch) item.resolve();
        },
        (error) => {
          for (const item of batch) item.reject(error);
        },
      )
      .finally(() => {
        inFlight.delete(p);
      });
    inFlight.add(p);
  };
  const flushAll = () => {
    while (pending.length > 0) flush();
  };
  return {
    complete(job) {
      return new Promise<void>((resolve, reject) => {
        pending.push({ job, resolve, reject });
        if (pending.length >= maxBatchSize) flush();
        else schedule();
      });
    },
    flushAll,
    async drain() {
      while (pending.length > 0 || inFlight.size > 0) {
        flushAll();
        if (inFlight.size > 0) await Promise.all(inFlight);
      }
    },
  };
}

async function runJob(
  db: Database,
  handlers: JobHandlers,
  job: OutboxJob,
  options: ProcessOptions,
  controls?: {
    deferComplete?: boolean;
    complete?: (job: OutboxJob) => Promise<void>;
    renewer?: LeaseRenewer;
  },
): Promise<boolean> {
  const handler = handlers[job.kind];
  // A long handler (an agent run can outlast the lease) keeps its lease so no other worker re-claims it mid-run.
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  const untrack = (controls?.renewer ?? createLeaseRenewer(db, leaseMs)).track(job);
  const owned = async () => {
    const [row] = await db.select({ id: outbox.id }).from(outbox).where(held(job));
    return Boolean(row);
  };
  const done = startInFlight(`job ${job.kind}`, typeof job.payload.runId === "string" ? job.payload.runId : null);
  try {
    if (!handler) throw new PermanentJobError(`no handler for job kind ${job.kind}`);
    const failed = (error: unknown) => options.onError?.(job, error, "failed");
    // Work nobody did by hand: its audit rows name the system (or a routine, an agent) on a person's behalf, never the
    // person (docs/adr/doug-0152-auditable-ai-governance.md).
    await runAutomatically({ cause: { type: "job", id: job.id } }, () =>
      handler(job, { finalAttempt: job.attempts >= job.maxAttempts, owned, failed }),
    );
    if (controls?.complete) await controls.complete(job);
    else if (!controls?.deferComplete) await completeJob(db, job, options.now);
    return true;
  } catch (error) {
    // The database may be what failed: the failure can't be recorded then, and the lease brings the job back.
    const outcome = await failJob(db, job, error, { retryable: isRetryable(error), now: options.now }).catch(
      () => "retry" as const,
    );
    options.onError?.(job, error, outcome);
    return false;
  } finally {
    untrack();
    done();
  }
}

/** Claims one batch and runs it (jobs in parallel). Returns how many jobs were attempted. */
export async function processOutbox(db: Database, handlers: JobHandlers, options: ProcessOptions): Promise<number> {
  const jobs = await claimJobs(db, options);
  if (jobs.length === 0) return 0;
  const renewer = createLeaseRenewer(db, options.leaseMs ?? DEFAULT_LEASE_MS);
  if (jobs.length === 1) {
    await runJob(db, handlers, jobs[0] as OutboxJob, options, { renewer });
    return 1;
  }
  const outcomes = await Promise.all(
    jobs.map((job) => runJob(db, handlers, job, options, { deferComplete: true, renewer })),
  );
  const succeeded = jobs.filter((_, i) => outcomes[i]);
  if (succeeded.length > 0) await completeJobsBatch(db, succeeded, options.now);
  return jobs.length;
}

export interface OutboxPump {
  /** Claims as many due jobs as there are free slots and starts them; returns how many it started. */
  pump(): Promise<number>;
  /** Jobs running now. */
  inFlight(): number;
  /** Long jobs (`LONG_JOB_KINDS`) running now, background ones included. */
  longInFlight(): number;
  /** Resolves when every running job has finished. */
  idle(): Promise<void>;
  /**
   * One step of the self-tuning, run every `WORKER_INTERVALS_MS.outboxTune`: what each lane waited since the last
   * step resizes its slots (`resizeLanes`), and a lane that keeps waiting is told (`laneAlarm`, once across the
   * processes on the database). `lateBeats`: the process's timer beats that fired late meanwhile (`LOOP_LATE_MS`);
   * `rssBytes`: the memory held now (default: read here, `memoryHeld` first).
   */
  tune(input?: { now?: Date; lateBeats?: number; rssBytes?: number }): Promise<PumpTune>;
}

/** The pump's lanes: quick jobs, long ones (`LONG_JOB_KINDS`), and background work among the long ones (routines). */
export const LANES = ["quick", "long", "background"] as const;
export type Lane = (typeof LANES)[number];

/** A pump's slots: the ones only quick jobs take, and the ones long jobs may hold at most. */
export interface LaneSlots {
  quick: number;
  long: number;
}

/** How far each lane may grow, and all of them together. Quick jobs run up to `lanes.quick` at once. */
export interface LaneLimits {
  lanes: LaneSlots;
  total: number;
}

/** What a lane saw since the pump's last step. */
export interface LaneWindow {
  /** How long its jobs waited for a slot: the p90 of its claims, or its oldest job still due when that is longer. */
  waitMs: number;
  /** The most of its jobs running at once. */
  peak: number;
}

/** What keeps the slots from growing: a busy processor, a slow database, memory running out. */
export type Brake = "processor" | "database" | "memory";

export interface PumpTune extends LaneSlots {
  waits: Record<Lane, number>;
  resized: boolean;
  braked: Brake[];
  /** The lanes to tell about now (`laneAlarm`), this process being the one to tell. */
  slow: Lane[];
}

/** A job claimed this long after it was due found its lane full: the pump looks every second, and when woken. */
export const LANE_FULL_MS = 2_000;
/** A lane is slow past this wait for a slot; told once it stayed slow `LANE_SLOW_FOR_MS`, at most every hour. */
export const LANE_SLOW_MS: Record<Lane, number> = { quick: 5_000, long: 30_000, background: 5 * 60_000 };
export const LANE_SLOW_FOR_MS = 5 * 60_000;
export const LANE_SLOW_EVERY_MS = 3600_000;
/** A timer beat this late counts as late, and so does each beat a longer block swallowed. */
export const LOOP_LATE_MS = 100;
/** Late beats between two steps (of about 300) that mean a busy processor: more jobs would only wait on it. */
export const LOOP_LATE_BEATS_MAX = 30;
/** A `select 1` this slow: the database, or the connections to it, are what jobs wait on. */
export const POOL_SLOW_MS = 100;
/** Of the process's memory, held now: past the first nothing grows, past the second the long lane halves. */
export const MEMORY_GROW_MAX = 0.7;
export const MEMORY_SHED_AT = 0.85;
/** Quick jobs per database connection the quick lane grows to at most: they read and write more than they wait. */
export const QUICK_JOBS_PER_DB_CONNECTION = 4;
/**
 * What a run waiting on its model or its computer holds in memory, with room to spare (`run-cost.test.ts` measures
 * it). Runs hold no database connection while they wait (ADR 0163), so memory is what bounds the long lane; the live
 * memory brake (`MEMORY_GROW_MAX`) covers the runs that hold far more (images).
 */
export const RUN_MEMORY_BYTES = 4 * 1024 * 1024;
/** The share of the process's memory its long jobs may take, beside what it held at boot. */
export const RUNS_MEMORY_SHARE = 0.5;
/**
 * Jobs at once per CPU the lanes grow to, however much memory there is. A run mostly waits, but its turns, and the
 * browsers and videos of the runs beside it, take processor: on two CPUs memory alone let hundreds start.
 */
export const JOBS_PER_CPU = 24;

/** The share of a worker's long slots background jobs may hold at most (ADR 0053 §10), never less than one. */
export const backgroundSlotsOf = (longSlots: number) => Math.max(1, Math.floor(longSlots / 2));

/**
 * The memory a process may count on (`laneLimits`' `memoryBytes`, the memory brake): its container's limit, and on a
 * computer it shares with others (the database, the speech server) no more than it holds plus what is free there as it
 * starts.
 */
export const memoryBudget = (host: { limitBytes: number; rssBytes: number; freeBytes: number }) =>
  Math.min(host.limitBytes, host.rssBytes + host.freeBytes);

/**
 * How far a pump's lanes may grow from `base`: the quick lane to `QUICK_JOBS_PER_DB_CONNECTION` per connection, the
 * long one to the runs the memory left holds (`RUN_MEMORY_BYTES` each, in `RUNS_MEMORY_SHARE` of `memoryBytes` less
 * what the process holds now), and both together to `cap` when one is set, else to `JOBS_PER_CPU` for each of `cpus`
 * (absent: no limit by processor). Never below the base.
 */
export function laneLimits(
  base: LaneSlots,
  host: { memoryBytes: number; rssBytes: number; dbConnections: number; cpus?: number },
  cap?: number,
): LaneLimits {
  const runs = Math.floor((host.memoryBytes * RUNS_MEMORY_SHARE - host.rssBytes) / RUN_MEMORY_BYTES);
  const lanes = {
    quick: Math.max(base.quick, QUICK_JOBS_PER_DB_CONNECTION * host.dbConnections),
    long: Math.max(base.long, runs),
  };
  const most = Math.min(lanes.quick + lanes.long, host.cpus ? JOBS_PER_CPU * host.cpus : Number.POSITIVE_INFINITY);
  return { lanes, total: Math.max(base.quick + base.long, cap ?? most) };
}

/**
 * One step of the pump's self-tuning (ADR 0163): a lane whose jobs waited for a slot doubles, the quick lane first,
 * within its limit and the total's, unless something brakes (`busy`); a lane that waited for nothing and used at
 * most half its slots halves, and so does the long lane when memory runs out (`shed`), never below where it
 * started. Pure.
 */
export function resizeLanes(
  slots: LaneSlots,
  base: LaneSlots,
  limits: LaneLimits,
  window: Record<keyof LaneSlots, LaneWindow>,
  brake: { busy?: boolean; shed?: boolean } = {},
): LaneSlots {
  const next = { ...slots };
  const half = (lane: keyof LaneSlots) => Math.max(base[lane], Math.ceil(next[lane] / 2));
  for (const lane of ["quick", "long"] as const) {
    const room = Math.max(0, limits.total - next.quick - next.long);
    if (lane === "long" && brake.shed) next.long = half("long");
    else if (window[lane].waitMs > LANE_FULL_MS) {
      if (!brake.busy) next[lane] = Math.min(limits.lanes[lane], next[lane] + Math.min(room, Math.max(1, next[lane])));
    } else if (window[lane].peak <= next[lane] / 2) next[lane] = half(lane);
  }
  return next;
}

/**
 * Whether to tell, now, about a lane slow at each step (`laneAlarm()(slow, now)`): once it stayed slow for
 * `LANE_SLOW_FOR_MS`, then at most every `LANE_SLOW_EVERY_MS`, whether or not it recovered in between.
 */
export function laneAlarm() {
  let since: number | null = null;
  let toldAt = Number.NEGATIVE_INFINITY;
  return (slow: boolean, now: number) => {
    if (!slow) {
      since = null;
      return false;
    }
    since ??= now;
    if (now - since < LANE_SLOW_FOR_MS || now - toldAt < LANE_SLOW_EVERY_MS) return false;
    toldAt = now;
    return true;
  };
}

/**
 * Whether this process is the one to tell about a slow lane this hour, among every process on the database: the
 * first to record it (a finished outbox row, never claimed, whose dedupe key names the lane and the hour).
 */
export async function claimLaneAlarm(db: Database, lane: Lane, now: Date): Promise<boolean> {
  const hour = Math.floor(now.getTime() / LANE_SLOW_EVERY_MS);
  const rows = await db
    .insert(outbox)
    .values({
      orgId: null,
      kind: "outbox.lane_alarm",
      payload: { lane },
      status: "done",
      nextAttemptAt: now,
      completedAt: now,
      dedupeKey: `outbox.lane_alarm:${lane}:${hour}`,
    })
    .onConflictDoNothing()
    .returning({ id: outbox.id });
  return rows.length > 0;
}

/** How long the oldest job still due in each lane (`laneJobs`) has waited (0: none waits). */
async function oldestDueMs(db: Database, now: Date, lanes: Record<Lane, SQL>): Promise<Record<Lane, number>> {
  const at = sql`${now.toISOString()}::timestamptz`;
  const age = (lane: SQL) =>
    sql<number | null>`1000 * extract(epoch from ${at} - min(${outbox.nextAttemptAt}) filter (where ${lane}))::float8`;
  const [row] = await db
    .select({ quick: age(lanes.quick), long: age(lanes.long), background: age(lanes.background) })
    .from(outbox)
    .where(sql`${outbox.status} = 'pending' and ${outbox.nextAttemptAt} <= ${at}`);
  return { quick: Number(row?.quick ?? 0), long: Number(row?.long ?? 0), background: Number(row?.background ?? 0) };
}

/** How long a `select 1` takes now: waiting for a connection included. */
async function poolMs(db: Database) {
  const t = performance.now();
  await db.execute(sql`select 1`);
  return performance.now() - t;
}

/**
 * The worker's job pool: up to `maxInFlight` jobs at once, and a slot that
 * frees is refilled right away (`onSlotFree`). Unlike `processOutbox`, a
 * long job (a 5-minute agent run) never holds back the jobs claimed after it.
 * `quickSlots` of them are for quick jobs only: long jobs (`LONG_JOB_KINDS`)
 * hold the rest at most, so a message's routing never waits behind agent
 * runs. Background jobs (routines) hold at most half of the long slots
 * (`backgroundSlotsOf`), so a person's run always finds one. `tune` grows a
 * lane that waits, within `limits` (`laneLimits`), and shrinks it back once it
 * doesn't. Several pumps, in one process or many, share one database:
 * claims never overlap and workspaces take turns across all of them.
 */
export function createOutboxPump(
  db: Database,
  handlers: JobHandlers,
  options: Omit<ProcessOptions, "batchSize" | "maxQuick" | "maxLong" | "maxBackground" | "maxTeamImports"> & {
    maxInFlight?: number;
    quickSlots?: number;
    /** How far `tune` may grow the lanes (`laneLimits`); default: where they start, quick jobs in any free slot. */
    limits?: LaneLimits;
    /** The process's memory (`laneLimits`' `memoryBytes`): `tune` brakes and sheds by it. Absent: no memory brake. */
    memoryBytes?: number;
    /** What counts against `memoryBytes` now (a container's whole use); null or absent: this process's own memory. */
    memoryHeld?: () => number | null;
    onSlotFree?: () => void;
    /**
     * While true, no long job is claimed (`LONG_JOB_KINDS`): a server about to restart leaves agents' work to the
     * next instance and only finishes what it holds (ADR doug-0005). Quick jobs go on.
     */
    holdLong?: () => boolean;
  },
): OutboxPump {
  const max = options.maxInFlight ?? 20;
  const base: LaneSlots = { quick: options.quickSlots ?? 0, long: max - (options.quickSlots ?? 0) };
  const limits = options.limits ?? { lanes: { quick: max, long: base.long }, total: max };
  let slots = { ...base };
  const running = new Set<Promise<void>>();
  let longRunning = 0;
  let backgroundRunning = 0;
  // Budget up to a quarter of memory for concurrent downloads, leaving room for the app and DB.
  const importLimit = options.memoryBytes
    ? Math.max(1, Math.floor(options.memoryBytes / (512 * 1024 ** 2)))
    : limits.lanes.long;
  let importing = 0;
  let claiming = false;
  const noWaits = (): Record<Lane, number[]> => ({ quick: [], long: [], background: [] });
  let waits = noWaits();
  const peak: LaneSlots = { quick: 0, long: 0 };
  const alarms = { quick: laneAlarm(), long: laneAlarm(), background: laneAlarm() };
  const renewer = createLeaseRenewer(db, options.leaseMs ?? DEFAULT_LEASE_MS);
  const completions = createCompletionBatcher(db, options.now);
  const onTiming: NonNullable<ClaimOptions["onTiming"]> = (name, ms, attrs) => {
    if (name === "queue_wait_ms") waits[attrs.background ? "background" : attrs.long ? "long" : "quick"].push(ms);
    options.onTiming?.(name, ms, attrs);
  };
  return {
    async pump() {
      const quickRunning = running.size - longRunning;
      // Runs the long lane shed while they ran (`MEMORY_SHED_AT`) hold none of the quick lane's slots.
      const free = slots.quick + slots.long - quickRunning - Math.min(longRunning, slots.long);
      if (free <= 0 || claiming) return 0;
      const held = options.holdLong?.() === true;
      let jobs: ClaimedJob[];
      claiming = true;
      try {
        jobs = await claimJobs(db, {
          ...options,
          onTiming,
          batchSize: free,
          maxQuick: Math.max(0, limits.lanes.quick - quickRunning),
          maxLong: held ? 0 : Math.max(0, slots.long - longRunning),
          maxBackground: held ? 0 : Math.max(0, backgroundSlotsOf(slots.long) - backgroundRunning),
          maxTeamImports: importLimit - importing,
        });
      } finally {
        claiming = false;
      }
      for (const job of jobs) {
        if (job.long) longRunning++;
        if (job.background) backgroundRunning++;
        if (job.kind === TEAM_IMPORT) importing++;
        const p: Promise<void> = runJob(db, handlers, job, options, {
          complete: completions.complete,
          renewer,
        })
          .then(() => undefined)
          .finally(() => {
            running.delete(p);
            if (job.long) longRunning--;
            if (job.background) backgroundRunning--;
            if (job.kind === TEAM_IMPORT) importing--;
            options.onSlotFree?.();
          });
        running.add(p);
      }
      peak.quick = Math.max(peak.quick, running.size - longRunning);
      peak.long = Math.max(peak.long, longRunning);
      return jobs.length;
    },
    inFlight: () => running.size,
    longInFlight: () => longRunning,
    async idle() {
      while (running.size > 0) {
        completions.flushAll();
        await Promise.all(running);
      }
      await completions.drain();
    },
    async tune({
      now = new Date(),
      lateBeats = 0,
      rssBytes = options.memoryHeld?.() ?? process.memoryUsage().rss,
    } = {}) {
      const [due, dbMs] = [await oldestDueMs(db, now, laneJobs(options.skipKinds)), await poolMs(db)];
      const waited = (lane: Lane) => Math.max(percentile(waits[lane], 0.9), due[lane]);
      const w = { quick: waited("quick"), long: waited("long"), background: waited("background") };
      // Background work waiting for its share waits for the long lane to grow too.
      const window = {
        quick: { waitMs: w.quick, peak: peak.quick },
        long: { waitMs: Math.max(w.long, w.background), peak: peak.long },
      };
      const memory = options.memoryBytes ? rssBytes / options.memoryBytes : 0;
      const braked: Brake[] = [];
      if (lateBeats > LOOP_LATE_BEATS_MAX) braked.push("processor");
      if (dbMs > POOL_SLOW_MS) braked.push("database");
      if (memory > MEMORY_GROW_MAX) braked.push("memory");
      const next = resizeLanes(slots, base, limits, window, {
        busy: braked.length > 0,
        shed: memory > MEMORY_SHED_AT,
      });
      const resized = next.quick !== slots.quick || next.long !== slots.long;
      slots = next;
      waits = noWaits();
      peak.quick = running.size - longRunning;
      peak.long = longRunning;
      const slow: Lane[] = [];
      for (const lane of LANES)
        if (alarms[lane](w[lane] > LANE_SLOW_MS[lane], now.getTime()) && (await claimLaneAlarm(db, lane, now)))
          slow.push(lane);
      return { ...slots, waits: w, resized, braked, slow };
    },
  };
}

/**
 * Finished jobs (`done`, `failed`) keep their content `days` days (ADR 0005), then lose their payload and error.
 * The row stays, so its `dedupe_key` still refuses a second enqueue. Only pending and running jobs' payloads are
 * ever read. Returns how many rows it cleared.
 */
export async function clearOldOutboxPayloads(db: Executor, days = 30): Promise<number> {
  const before = new Date(Date.now() - days * 86_400_000);
  // ponytail: one daily scan with no index, add a partial index if the outbox passes a few million rows.
  const cleared = await db
    .update(outbox)
    .set({ payload: {}, lastError: null })
    .where(
      and(
        inArray(outbox.status, ["done", "failed"]),
        sql`coalesce(${outbox.completedAt}, ${outbox.createdAt}) < ${before.toISOString()}::timestamptz`,
        sql`(${outbox.payload} <> '{}'::jsonb or ${outbox.lastError} is not null)`,
      ),
    )
    .returning({ id: outbox.id });
  return cleared.length;
}

/** Runs batches until nothing is due. For tests and CLI tools; workers call `processOutbox` on an interval. */
export async function drainOutbox(
  db: Database,
  handlers: JobHandlers,
  options: Omit<ProcessOptions, "workerId"> & { workerId?: string; maxBatches?: number } = {},
): Promise<number> {
  let total = 0;
  for (let i = 0; i < (options.maxBatches ?? 100); i++) {
    const n = await processOutbox(db, handlers, { workerId: "drain", ...options });
    if (n === 0) break;
    total += n;
  }
  return total;
}
