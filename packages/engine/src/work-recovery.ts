import type { PubSub } from "@dougbot/adapters";
import {
  and,
  asc,
  type Database,
  type Executor,
  eq,
  gte,
  inArray,
  isNull,
  lte,
  rowsOf,
  schema,
  sql,
} from "@dougbot/db";
import { serverText } from "@dougbot/i18n";
import { recordAudit } from "./audit";
import { RUNNER_RESTARTING } from "./brains/claude-code";
import { invalidateChannelLatest } from "./cache";
import { hasUnrecoveredFailure, type RunStepSummary } from "./continuation";
import { publishChannelEvent, publishMessageCreated } from "./events";
import {
  continuedTranscript,
  type Transcript,
  WORK_RECOVERY_BACKOFF_MS,
  WORK_RECOVERY_MAX_RETRIES,
  WORK_RECOVERY_STALE_MS,
} from "./executor";
import { cutText, pgSafeJson } from "./format";
import { setWorkIssueState } from "./issues";
import { getMessage, insertMessage, messageView } from "./messages";
import { enqueue } from "./outbox";
import { lineLocale } from "./requester";
import { missStaleRoutineRun } from "./routine-firing";
import { ACTIVE_RUN_STATUSES } from "./run-inbox";
import {
  type AgentRun,
  addRunStep,
  INTERRUPTED_BY_RESTART,
  isTerminal,
  personStopOf,
  replyThreadOf,
  STUCK_ERROR,
} from "./runs";
import { standingRefusal } from "./standing";
import { withoutSteerNote } from "./steer-framing";
import { USAGE_WAIT_CODES } from "./usage-pause";
import { announceWork, reopenWork, updatesThreadOf, type WorkRow } from "./works";

const { agentRuns, agentRunSteps, agents, agentWorks, artifacts, machines, messages, outbox } = schema;

/** Overdue threshold for `agent_works.next_update_at` before a live work with no progress is revisited. */
export const WORK_STALE_UPDATE_MS = 20 * 60_000;
/** Max runs resumed immediately per agent in a single sweep; excess items are queued with stagger. */
export const SWEEP_IMMEDIATE_PER_AGENT = 1;
/** Max runs resumed immediately per computer in a single sweep; excess items are queued with stagger. */
export const SWEEP_IMMEDIATE_PER_MACHINE = 2;
/** Delay added per overflow slot when rate-limiting reconnect/boot resumes. */
export const SWEEP_STAGGER_MS = 30_000;

/** Error codes/reasons on run steps or run errors indicating an interruption caused by a computer drop or restart. */
const DROP_ERROR_REASONS = new Set([
  "brain_dropped",
  "brain_unavailable",
  "brain_interrupted",
  "machine_offline",
  "machine_dropped",
  RUNNER_RESTARTING,
  "interrupted",
  "empty_after_error",
]);

/** Error codes/reasons that are permanent or explicit stops and must NEVER be auto-recovered by a sweep. */
const NON_RECOVERABLE_ERRORS = new Set([
  "no_ai",
  "person_limit",
  "budget_exceeded",
  "model_refused",
  "agent_archived",
  "plan_limit",
  "usage_pause",
  // The run's own verdict on itself (it went in circles, or ran out of turns): a mark a dropped turn left earlier in
  // its transcript (`interruptedTurn`, `lastBrainError`, which an empty turn after a drop keeps) must not resume it.
  STUCK_ERROR,
  "too_many_tool_calls",
]);

export interface RevisitOpenWorkOptions {
  /**
   * Scope to every agent and org tied to this connected computer (machine reconnect / hello).
   * Omit on server boot to sweep all online computers and server-interrupted open works/runs.
   */
  machineId?: string;
  /** What triggered this sweep, recorded in run steps, task history, and audit log. */
  trigger?: "reconnect" | "boot" | "sweep";
  /** Clock override (tests). */
  now?: Date;
  /** Ignore works/runs older than this window (default 6 h). */
  maxAgeMs?: number;
  /** Maximum automatic recovery retries per work/run (default 5). */
  maxRetries?: number;
  /** Threshold past `next_update_at` before an idle live work is revisited (default 20 min). */
  staleUpdateMs?: number;
  /** Immediate resumes allowed per agent before staggering via `runAt` (default 1). */
  maxImmediatePerAgent?: number;
  /** Immediate resumes allowed per computer before staggering via `runAt` (default 2). */
  maxImmediatePerMachine?: number;
  /** Stagger interval (ms) per queued overflow slot (default 30 s). */
  staggerMs?: number;
}

export interface RevisitOpenWorkResult {
  /** Existing runs resumed in place (waiting for machine / stalled). */
  resumedRuns: string[];
  /** New continuation runs started for interrupted works or runs. */
  continuedRuns: string[];
  /** Background works reopened from wrongly-closed `done` (no result) or recoverable `failed`. */
  reopenedWorks: string[];
  /** Live background works kicked because `next_update_at` passed long ago with no progress. */
  kickedWorks: string[];
  /** Number of resumes scheduled in the future by per-agent / per-computer rate limiting. */
  staggered: number;
}

/**
 * Checks whether a run's error or recent steps indicate a recoverable computer-drop / restart interruption
 * (never a person cancel, budget/plan limit, archived agent, or missing AI).
 */
export function isRecoverableDropFailure(
  run: Pick<AgentRun, "status" | "error" | "transcript">,
  steps: readonly RunStepSummary[],
): { recoverable: boolean; reason: string } {
  if (run.status === "canceled" || personStopOf(run.error)) return { recoverable: false, reason: "canceled" };
  if (run.error && NON_RECOVERABLE_ERRORS.has(run.error)) return { recoverable: false, reason: run.error };
  const err = run.error ?? "";
  if (err === INTERRUPTED_BY_RESTART || err.startsWith("Interrupted by a server")) {
    return { recoverable: true, reason: "server_restart" };
  }
  if (
    err.startsWith("brain_unavailable:") ||
    err.startsWith("brain_interrupted:") ||
    err.includes("machine_offline") ||
    err.includes(RUNNER_RESTARTING)
  ) {
    // Do not recover permanent setup errors wrapped in brain_unavailable (e.g., not logged in, cli missing).
    if (/(not_logged_in|cli_missing|no_computer|tools_not_locked|exec_disabled)/i.test(err)) {
      return { recoverable: false, reason: "setup_error" };
    }
    return { recoverable: true, reason: err.split(":")[0] || "brain_unavailable" };
  }
  const tr = run.transcript as {
    interruptedTurn?: unknown;
    lastBrainError?: { code?: string; reason?: string };
    waitingForBrain?: { code?: string };
  } | null;
  if (
    tr?.waitingForBrain?.code &&
    ["machine_offline", "machine_dropped", RUNNER_RESTARTING].includes(tr.waitingForBrain.code)
  ) {
    return { recoverable: true, reason: tr.waitingForBrain.code };
  }
  if (tr?.lastBrainError?.reason && DROP_ERROR_REASONS.has(tr.lastBrainError.reason)) {
    return { recoverable: true, reason: tr.lastBrainError.reason };
  }
  if (tr?.interruptedTurn) return { recoverable: true, reason: "brain_dropped" };

  // Scan steps for drop/offline/restart error steps with no recovery after them.
  if (hasUnrecoveredFailure(steps)) {
    for (let i = steps.length - 1; i >= 0; i--) {
      const s = steps[i];
      if (s?.kind !== "error") continue;
      const reason = typeof s.data.reason === "string" ? s.data.reason : "";
      const code = typeof s.data.code === "string" ? s.data.code : "";
      if (DROP_ERROR_REASONS.has(reason) || DROP_ERROR_REASONS.has(code)) {
        return { recoverable: true, reason: reason || code };
      }
      if (err === "empty_reply") {
        return { recoverable: true, reason: "empty_after_error" };
      }
    }
  }
  return { recoverable: false, reason: "not_drop" };
}

/** Per-sweep rate limiter: first N per agent/computer run immediately; extra ones are staggered via `runAt`. */
class SweepRateLimiter {
  private readonly immediateByAgent = new Map<string, number>();
  private readonly immediateByMachine = new Map<string, number>();
  private readonly staggeredByAgent = new Map<string, number>();
  private readonly staggeredByMachine = new Map<string, number>();
  staggered = 0;

  constructor(
    private readonly now: Date,
    private readonly maxPerAgent: number,
    private readonly maxPerMachine: number,
    private readonly staggerMs: number,
  ) {}

  schedule(agentId: string, machineId: string | null, minDelayMs = 0): { runAt: Date; delayMs: number } {
    const mKey = machineId ?? "__server__";
    const aImm = this.immediateByAgent.get(agentId) ?? 0;
    const mImm = this.immediateByMachine.get(mKey) ?? 0;

    if (minDelayMs === 0 && aImm < this.maxPerAgent && mImm < this.maxPerMachine) {
      this.immediateByAgent.set(agentId, aImm + 1);
      this.immediateByMachine.set(mKey, mImm + 1);
      return { runAt: this.now, delayMs: 0 };
    }

    const aSlot = (this.staggeredByAgent.get(agentId) ?? 0) + 1;
    const mSlot = (this.staggeredByMachine.get(mKey) ?? 0) + 1;
    this.staggeredByAgent.set(agentId, aSlot);
    this.staggeredByMachine.set(mKey, mSlot);

    const delayMs = Math.max(minDelayMs, Math.max(aSlot, mSlot) * this.staggerMs);
    this.staggered++;
    return { runAt: new Date(this.now.getTime() + delayMs), delayMs };
  }
}

/** Acquires a transaction-scoped advisory lock for one recovery target so concurrent sweeps/replicas never double-start. */
const lockRecoveryTarget = (tx: Executor, targetKey: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`work-recovery:${targetKey}`}))`);

/** Whether a pending or actively locked `agent_run.execute` job already exists for `runId`. */
async function hasLiveExecuteJob(
  tx: Executor,
  runId: string,
  now: Date,
  options: {
    /**
     * The computer is back: the jobs that only look again when the outage grace ends (`drop_grace`, `offline_note`)
     * are no reason to wait for that. Counted, every restart of ours left the run idle for the whole grace.
     */
    computerBack?: boolean;
  } = {},
): Promise<boolean> {
  const [job] = await tx
    .select({ id: outbox.id })
    .from(outbox)
    .where(
      and(
        eq(outbox.kind, "agent_run.execute"),
        sql`${outbox.payload}->>'runId' = ${runId}`,
        sql`(${outbox.status} = 'pending' or (${outbox.status} = 'processing' and ${outbox.lockedUntil} > ${now.toISOString()}::timestamptz))`,
        options.computerBack
          ? sql`not (${outbox.status} = 'pending' and ${outbox.nextAttemptAt} > ${now.toISOString()}::timestamptz
              and (starts_with(coalesce(${outbox.dedupeKey}, ''), ${`agent_run.execute:${runId}:drop_grace:`})
                or starts_with(coalesce(${outbox.dedupeKey}, ''), ${`agent_run.execute:${runId}:offline_note:`})))`
          : undefined,
      ),
    )
    .limit(1);
  return Boolean(job);
}

/** Lightweight run fields read by `revisitOpenWork` so sweeps never pull full TOASTed `transcript` payloads. */
type SweepRun = Pick<AgentRun, "id" | "orgId" | "agentId" | "workId" | "status" | "error" | "waitingMachineId"> & {
  transcript: Record<string, unknown> | null;
  alreadyRecovered: boolean;
};

const nonRecoverableErrorList = sql.join(
  [...NON_RECOVERABLE_ERRORS].map((code) => sql`${code}`),
  sql`, `,
);

const skipTranscriptSql = sql`(${agentRuns.status} = 'canceled' or coalesce(${agentRuns.error}, '') in (${nonRecoverableErrorList}))`;

const projectedTranscript = (parts: {
  waitingForBrain: unknown;
  workRecovery: unknown;
  lastBrainError: unknown;
  hasInterruptedTurn: boolean | string | null;
}): Record<string, unknown> | null => {
  const tr: Record<string, unknown> = {};
  if (parts.waitingForBrain && typeof parts.waitingForBrain === "object") tr.waitingForBrain = parts.waitingForBrain;
  if (parts.workRecovery && typeof parts.workRecovery === "object") tr.workRecovery = parts.workRecovery;
  if (parts.lastBrainError && typeof parts.lastBrainError === "object") tr.lastBrainError = parts.lastBrainError;
  if (parts.hasInterruptedTurn === true || parts.hasInterruptedTurn === "t") tr.interruptedTurn = true;
  return Object.keys(tr).length > 0 ? tr : null;
};

/** Reads the latest run per `(orgId, workId)` in one query, projecting only the small fields needed for recovery checks. */
async function latestRunsForWorks(
  db: Executor,
  works: readonly Pick<WorkRow, "id" | "orgId">[],
): Promise<Map<string, SweepRun>> {
  const out = new Map<string, SweepRun>();
  if (works.length === 0) return out;
  const orgIds = [...new Set(works.map((w) => w.orgId))];
  const workIds = [...new Set(works.map((w) => w.id))];
  const rows = rowsOf<{
    id: string;
    org_id: string;
    agent_id: string;
    work_id: string | null;
    status: AgentRun["status"];
    error: string | null;
    waiting_machine_id: string | null;
    waiting_for_brain: unknown;
    work_recovery: unknown;
    last_brain_error: unknown;
    has_interrupted_turn: boolean | string | null;
    already_recovered: boolean | string | null;
  }>(
    await db.execute(sql`
      select distinct on (${agentRuns.orgId}, ${agentRuns.workId})
        ${agentRuns.id} as id,
        ${agentRuns.orgId} as org_id,
        ${agentRuns.agentId} as agent_id,
        ${agentRuns.workId} as work_id,
        ${agentRuns.status} as status,
        ${agentRuns.error} as error,
        ${agentRuns.waitingMachineId} as waiting_machine_id,
        case when ${skipTranscriptSql} then null else ${agentRuns.transcript}->'waitingForBrain' end as waiting_for_brain,
        case when ${skipTranscriptSql} then null else ${agentRuns.transcript}->'workRecovery' end as work_recovery,
        case when ${skipTranscriptSql} then null else ${agentRuns.transcript}->'lastBrainError' end as last_brain_error,
        case when ${skipTranscriptSql} then false else (
          ${agentRuns.transcript}->'interruptedTurn' is not null
          and ${agentRuns.transcript}->'interruptedTurn' not in ('null'::jsonb, 'false'::jsonb, '0'::jsonb, '""'::jsonb)
        ) end as has_interrupted_turn,
        case when ${skipTranscriptSql} then false else (
          ${agentRuns.transcript}->'recoveredByRunId' is not null
          and ${agentRuns.transcript}->'recoveredByRunId' not in ('null'::jsonb, 'false'::jsonb, '""'::jsonb)
        ) end as already_recovered
      from ${agentRuns}
      where ${and(inArray(agentRuns.orgId, orgIds), inArray(agentRuns.workId, workIds))}
      order by ${agentRuns.orgId}, ${agentRuns.workId}, ${agentRuns.createdAt} desc
    `),
  );
  for (const r of rows) {
    if (!r.work_id) continue;
    out.set(`${r.org_id}:${r.work_id}`, {
      id: r.id,
      orgId: r.org_id,
      agentId: r.agent_id,
      workId: r.work_id,
      status: r.status,
      error: r.error,
      waitingMachineId: r.waiting_machine_id,
      alreadyRecovered: r.already_recovered === true || r.already_recovered === "t",
      transcript: projectedTranscript({
        waitingForBrain: r.waiting_for_brain,
        workRecovery: r.work_recovery,
        lastBrainError: r.last_brain_error,
        hasInterruptedTurn: r.has_interrupted_turn,
      }),
    });
  }
  return out;
}

/** Reads the last N steps for each run in `runIds` in chronological order via a single windowed query. */
async function loadStepsMany(db: Executor, runIds: string[], limit = 100): Promise<Map<string, RunStepSummary[]>> {
  const out = new Map<string, RunStepSummary[]>();
  if (runIds.length === 0) return out;
  const uniqueIds = [...new Set(runIds)];
  const rows = rowsOf<{ run_id: string; kind: string; data: Record<string, unknown> }>(
    await db.execute(sql`
      select run_id, kind, data
      from (
        select
          ${agentRunSteps.runId} as run_id,
          ${agentRunSteps.kind} as kind,
          ${agentRunSteps.data} as data,
          ${agentRunSteps.seq} as seq,
          row_number() over (partition by ${agentRunSteps.runId} order by ${agentRunSteps.seq} desc) as rn
        from ${agentRunSteps}
        where ${inArray(agentRunSteps.runId, uniqueIds)}
      ) ranked
      where rn <= ${limit}
      order by run_id, seq asc
    `),
  );
  for (const r of rows) {
    let list = out.get(r.run_id);
    if (!list) {
      list = [];
      out.set(r.run_id, list);
    }
    list.push({ kind: r.kind, data: r.data });
  }
  return out;
}

/** Batch counterpart of `hasRealWorkResult`: returns `${orgId}:${messageId}` keys that are real (non-placeholder) results. */
async function realWorkResultKeys(
  db: Executor,
  works: readonly Pick<WorkRow, "orgId" | "resultMessageId">[],
): Promise<Set<string>> {
  const msgIds = [...new Set(works.flatMap((w) => (w.resultMessageId ? [w.resultMessageId] : [])))];
  if (msgIds.length === 0) return new Set();
  const orgIds = [...new Set(works.map((w) => w.orgId))];
  const rows = await db
    .select({ id: messages.id, orgId: messages.orgId, meta: messages.meta, deletedAt: messages.deletedAt })
    .from(messages)
    .where(and(inArray(messages.orgId, orgIds), inArray(messages.id, msgIds)));
  const real = new Set<string>();
  for (const m of rows) {
    if (!m.deletedAt && m.meta.bodyCode !== "work_end_done") {
      real.add(`${m.orgId}:${m.id}`);
    }
  }
  return real;
}

/** Collects executed tool labels and created files across a work's runs (or a single run) for the recovery brief. */
async function collectWorkProgress(
  tx: Executor,
  orgId: string,
  runIds: string[],
  transcript: Transcript | null,
): Promise<{ executed: string[]; files: string[] }> {
  const executedSet = new Set<string>(transcript?.interruptedTurn?.executed ?? []);
  // A connected app's view waiting for the reply is a card, not a file the work made.
  const filesSet = new Set<string>((transcript?.artifacts ?? []).flatMap((a) => (!a.app && a.title ? [a.title] : [])));
  const artifactIds = new Set<string>();
  if (runIds.length > 0) {
    const steps = await tx
      .select({ kind: agentRunSteps.kind, data: agentRunSteps.data })
      .from(agentRunSteps)
      .where(and(inArray(agentRunSteps.runId, runIds), inArray(agentRunSteps.kind, ["tool_call", "tool_result"])))
      .orderBy(asc(agentRunSteps.createdAt))
      .limit(200);
    for (const s of steps) {
      const name = typeof s.data.name === "string" ? s.data.name : "";
      if (s.kind === "tool_result" && s.data.isError !== true && name) {
        executedSet.add(name);
        const art = s.data.artifact as { id?: unknown; title?: unknown } | undefined;
        if (typeof art?.title === "string" && art.title) filesSet.add(art.title);
        else if (typeof art?.id === "string" && art.id) artifactIds.add(art.id);
        if (typeof s.data.artifactId === "string" && s.data.artifactId) artifactIds.add(s.data.artifactId);
        if (
          typeof s.data.title === "string" &&
          s.data.title &&
          /(artifact|file|upload|document|sheet|presentation)/i.test(name)
        ) {
          filesSet.add(s.data.title);
        }
      } else if (s.kind === "tool_call" && name && s.data.executed === true) {
        executedSet.add(name);
      }
    }
    if (artifactIds.size > 0) {
      const createdFiles = await tx
        .select({ title: artifacts.title })
        .from(artifacts)
        .where(and(eq(artifacts.orgId, orgId), inArray(artifacts.id, [...artifactIds]), isNull(artifacts.deletedAt)))
        .limit(20);
      for (const f of createdFiles) {
        if (f.title) filesSet.add(f.title);
      }
    }
  }
  return {
    executed: [...executedSet].slice(-25),
    files: [...filesSet].slice(-15),
  };
}

/** Formats the recovery brief passed to the resumed/continued agent run. */
export function buildRecoveryBrief(input: {
  request: string;
  title?: string;
  plan?: WorkRow["plan"];
  lastUpdate?: string | null;
  executed: readonly string[];
  files: readonly string[];
  reason: string;
}): string {
  const lines: string[] = [
    `Your previous turn/work was interrupted before finishing (${input.reason}). Pick up where you left off and finish it with a clear final result. Do NOT repeat actions or files that are already done.`,
  ];
  if (input.title) lines.push(`Work title: ${input.title}`);
  if (input.plan && input.plan.length > 0) {
    lines.push(
      `Plan so far: ${input.plan.map((p) => `[${p.state === "done" ? "x" : p.state === "doing" ? "~" : " "}] ${p.text}`).join("; ")}`,
    );
  }
  if (input.executed.length > 0) {
    lines.push(`Already executed (do not repeat): ${input.executed.join(", ")}`);
  }
  if (input.lastUpdate) {
    lines.push(`Last update posted: ${cutText(input.lastUpdate, 400)}`);
  }
  if (input.files.length > 0) {
    lines.push(`Files already produced: ${input.files.join(", ")}`);
  }
  if (input.request.trim()) {
    lines.push(`Original request:\n${cutText(withoutSteerNote(input.request), 4000)}`);
  }
  return lines.join("\n\n");
}

/** Counts how many automatic recovery resumes already occurred across these runs. */
async function countRecoveries(tx: Executor, runIds: string[]): Promise<number> {
  if (runIds.length === 0) return 0;
  const [row] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(agentRunSteps)
    .where(
      and(
        inArray(agentRunSteps.runId, runIds),
        eq(agentRunSteps.kind, "context"),
        sql`${agentRunSteps.data} ? 'workRecovered'`,
      ),
    );
  return row?.n ?? 0;
}

/** Whether a real result message (not a server-generated `work_end_done` placeholder) exists for this work. */
async function hasRealWorkResult(tx: Executor, work: WorkRow): Promise<boolean> {
  if (!work.resultMessageId) return false;
  const [msg] = await tx
    .select({ id: messages.id, meta: messages.meta, deletedAt: messages.deletedAt })
    .from(messages)
    .where(and(eq(messages.orgId, work.orgId), eq(messages.id, work.resultMessageId)));
  if (!msg || msg.deletedAt) return false;
  // A server-generated "Concluído (N min)." line with no agent text is NOT a real result!
  return msg.meta.bodyCode !== "work_end_done";
}

/**
 * General "revisit what's open" recovery sweep (ADR 0121 addendum 2026-11-30):
 * Runs on machine reconnect (`hello` after a drop, scoped to `machineId`) AND on server boot after a restart/deploy.
 *
 * Sweeps four categories across every affected agent and org within the freshness window (default 6 h):
 * 1. Runs that ended or stalled with `machine_offline` / `brain_dropped` / `brain_unavailable` / `RUNNER_RESTARTING`
 *    without a result.
 * 2. Background works still open or wrongly closed by such a failure (including those marked `done` without a real
 *    result message) — reopens and resumes them with a full progress brief.
 * 3. Live background works whose `next_update_at` passed long ago with no active progress.
 * 4. Parked waits (`waiting_machine_id`) tied to that machine.
 *
 * Every resume is transactionally locked + deduplicated (idempotent across replicas/concurrent sweeps), rate-limited
 * per agent and per computer, bounded by max retries + backoff, never touches person-canceled or stale (> 6 h) works,
 * posts one honest conversation notice on resume, and records run steps, task history, and audit entries.
 */
export async function revisitOpenWork(
  deps: { db: Database; pubsub?: PubSub },
  options: RevisitOpenWorkOptions = {},
): Promise<RevisitOpenWorkResult> {
  const { db } = deps;
  const now = options.now ?? new Date();
  const trigger = options.trigger ?? (options.machineId ? "reconnect" : "boot");
  const maxAgeMs = options.maxAgeMs ?? WORK_RECOVERY_STALE_MS;
  const maxRetries = options.maxRetries ?? WORK_RECOVERY_MAX_RETRIES;
  const staleUpdateMs = options.staleUpdateMs ?? WORK_STALE_UPDATE_MS;
  const since = new Date(now.getTime() - maxAgeMs);
  const limiter = new SweepRateLimiter(
    now,
    options.maxImmediatePerAgent ?? SWEEP_IMMEDIATE_PER_AGENT,
    options.maxImmediatePerMachine ?? SWEEP_IMMEDIATE_PER_MACHINE,
    options.staggerMs ?? SWEEP_STAGGER_MS,
  );
  const result: RevisitOpenWorkResult = {
    resumedRuns: [],
    continuedRuns: [],
    reopenedWorks: [],
    kickedWorks: [],
    staggered: 0,
  };

  // Resolve target machines & agents (scoped to `machineId` on reconnect, or all online machines on boot).
  const targetMachineRows = options.machineId
    ? await db
        .select({ id: machines.id, orgId: machines.orgId, online: machines.online })
        .from(machines)
        .where(eq(machines.id, options.machineId))
    : await db
        .select({ id: machines.id, orgId: machines.orgId, online: machines.online })
        .from(machines)
        .where(eq(machines.online, true));
  const onlineMachineIds = new Set(targetMachineRows.map((m) => m.id));
  const machineOrgIds = [...new Set(targetMachineRows.map((m) => m.orgId))];

  // Agents attached to the target machine(s) (explicitly assigned, org-default computer brain, or having runs waiting on it).
  const scopedAgentRows = options.machineId
    ? await db
        .select({
          id: agents.id,
          orgId: agents.orgId,
          machineId: agents.machineId,
          brain: agents.brain,
          archivedAt: agents.archivedAt,
        })
        .from(agents)
        .where(
          and(
            isNull(agents.archivedAt),
            sql`(${agents.machineId} = ${options.machineId}::uuid
              ${machineOrgIds.length > 0 ? sql`or (${inArray(agents.orgId, machineOrgIds)} and ${agents.machineId} is null and ${agents.brain} != 'model')` : sql``}
              or exists (select 1 from ${agentRuns} r where r.agent_id = ${agents.id} and r.updated_at >= ${since.toISOString()}::timestamptz
                and (r.waiting_machine_id = ${options.machineId}::uuid
                  or r.transcript->'waitingForBrain'->>'machineId' = ${options.machineId}
                  or r.transcript->'workRecovery'->>'machineId' = ${options.machineId})))`,
          ),
        )
    : await db
        .select({
          id: agents.id,
          orgId: agents.orgId,
          machineId: agents.machineId,
          brain: agents.brain,
          archivedAt: agents.archivedAt,
        })
        .from(agents)
        .where(isNull(agents.archivedAt));

  const agentById = new Map(scopedAgentRows.map((a) => [a.id, a]));
  const scopedAgentIds = [...agentById.keys()];

  /** Helper: effective computer for rate-limiting a resume. */
  const machineOfAgent = (agentId: string, run?: Pick<AgentRun, "waitingMachineId" | "transcript">) => {
    const tr = run?.transcript as {
      waitingForBrain?: { machineId?: string };
      workRecovery?: { machineId?: string };
    } | null;
    return (
      options.machineId ??
      run?.waitingMachineId ??
      tr?.waitingForBrain?.machineId ??
      tr?.workRecovery?.machineId ??
      agentById.get(agentId)?.machineId ??
      null
    );
  };

  /** Helper: checks whether a computer brain agent's computer is currently online (always true when scoped to reconnect). */
  const machineAvailable = (agentId: string, run?: Pick<AgentRun, "waitingMachineId" | "transcript">) => {
    if (options.machineId) return true;
    const agent = agentById.get(agentId);
    if (!agent || agent.brain === "model") return true;
    const mId = machineOfAgent(agentId, run);
    return !mId || onlineMachineIds.has(mId);
  };

  // Track work IDs and run IDs already handled in this sweep so later categories never touch them twice.
  const handledWorkIds = new Set<string>();
  const handledRunIds = new Set<string>();

  // ---------------------------------------------------------------------------
  // Category (4): Parked runs waiting on this machine (or online machines on boot)
  // ---------------------------------------------------------------------------
  const waitingRuns =
    options.machineId || onlineMachineIds.size > 0
      ? await db
          .select({
            id: agentRuns.id,
            background: agentRuns.background,
            workId: agentRuns.workId,
            updatedAt: agentRuns.updatedAt,
            waitingMachineId: agentRuns.waitingMachineId,
            waitId: sql<string | null>`${agentRuns.transcript}->'waitingForBrain'->>'waitId'`,
            recoveryAttempts: sql<
              number | null
            >`case when jsonb_typeof(${agentRuns.transcript}->'workRecovery'->'attempts') = 'number' then (${agentRuns.transcript}->'workRecovery'->>'attempts')::int else null end`,
          })
          .from(agentRuns)
          .where(
            and(
              eq(agentRuns.status, "waiting_input"),
              options.machineId
                ? eq(agentRuns.waitingMachineId, options.machineId)
                : inArray(agentRuns.waitingMachineId, [...onlineMachineIds]),
              gte(agentRuns.updatedAt, since),
              sql`coalesce(${agentRuns.transcript}->'waitingForBrain'->>'code', '') not in (${sql.join(
                [...USAGE_WAIT_CODES].map((c) => sql`${c}`),
                sql`, `,
              )})`,
              // Keep the existing guard for CLI accounts that never answered a turn on outage park.
              sql`not (${agentRuns.transcript} ? 'outage' and exists (select 1 from agents a join machine_accounts ma
                on ma.org_id = a.org_id and ma.id = a.brain_account_id
                where a.org_id = ${agentRuns.orgId} and a.id = ${agentRuns.agentId}
                and coalesce(ma.last_success_at, ma.last_used_at) is null))`,
            ),
          )
          .orderBy(asc(agentRuns.createdAt))
          .limit(200)
      : [];

  for (const run of waitingRuns) {
    if (run.background) {
      if (await missStaleRoutineRun({ db, pubsub: deps.pubsub }, run.id, now)) continue;
    }
    const targetKey = run.workId ? `work:${run.workId}` : `run:${run.id}`;
    const waitId = run.waitId ?? String(run.updatedAt.getTime());
    const machineId = run.waitingMachineId ?? options.machineId ?? null;
    const attempts = run.recoveryAttempts ?? 0;
    if (attempts >= maxRetries) continue;

    const resumed = await db.transaction(async (tx) => {
      await lockRecoveryTarget(tx, targetKey);
      const [fresh] = await tx.select().from(agentRuns).where(eq(agentRuns.id, run.id)).for("update");
      if (fresh?.status !== "waiting_input" || !fresh.waitingMachineId) return null;
      if (await standingRefusal(tx, fresh.orgId, fresh.agentId)) return null;
      if (await hasLiveExecuteJob(tx, fresh.id, now, { computerBack: true })) return null;
      const freshTr = (fresh.transcript ?? {}) as unknown as Transcript;
      const currentWaitId = freshTr.waitingForBrain?.waitId ?? waitId;
      const { runAt, delayMs } = limiter.schedule(fresh.agentId, machineId);
      const dedupeKey = `agent_run.execute:${fresh.id}:brain_back:${currentWaitId}`;
      const jobId = await enqueue(tx, {
        orgId: fresh.orgId,
        kind: "agent_run.execute",
        payload: {
          runId: fresh.id,
          ...(freshTr.waitingForBrain?.waitId ? { wait: freshTr.waitingForBrain.waitId } : {}),
        },
        dedupeKey,
        runAt,
        maxAttempts: 4,
      });
      if (!jobId) return null;
      await addRunStep(tx, fresh, "context", {
        workRecovered: {
          ...(fresh.workId ? { workId: fresh.workId } : {}),
          fromRunId: fresh.id,
          attempt: (freshTr.workRecovery?.attempts ?? 0) + 1,
          trigger,
          reason: freshTr.waitingForBrain?.code ?? "machine_offline",
          mode: "resume_wait",
        },
      });
      await recordAudit(tx, {
        orgId: fresh.orgId,
        actor: { type: "system", id: null },
        action: "run.recovered",
        target: { type: "agent_run", id: fresh.id },
        details: {
          agentId: fresh.agentId,
          ...(fresh.workId ? { workId: fresh.workId } : {}),
          trigger,
          mode: "resume_wait",
          staggeredMs: delayMs,
        },
      });
      return fresh;
    });
    if (resumed) {
      result.resumedRuns.push(resumed.id);
      handledRunIds.add(resumed.id);
      if (resumed.workId) handledWorkIds.add(resumed.workId);
    }
  }

  // ---------------------------------------------------------------------------
  // Category (2): Background works open or wrongly closed by drop/restart (< 6 h)
  // ---------------------------------------------------------------------------
  if (scopedAgentIds.length > 0) {
    const candidateWorks = await db
      .select()
      .from(agentWorks)
      .where(
        and(
          inArray(agentWorks.agentId, scopedAgentIds),
          inArray(agentWorks.status, ["live", "done", "failed"]),
          gte(agentWorks.startedAt, since),
        ),
      )
      .orderBy(asc(agentWorks.startedAt))
      .limit(200);

    const unhandledCandidateWorks = candidateWorks.filter((w) => !handledWorkIds.has(w.id));
    // A `done` work with a real result message is never reopened: skip it before loading its run or steps.
    const doneWorksWithResultId = unhandledCandidateWorks.filter((w) => w.status === "done" && w.resultMessageId);
    const realResults = await realWorkResultKeys(db, doneWorksWithResultId);
    const worksToCheck = unhandledCandidateWorks.filter(
      (w) => !(w.status === "done" && w.resultMessageId && realResults.has(`${w.orgId}:${w.resultMessageId}`)),
    );
    const candidateLatestRuns = await latestRunsForWorks(db, worksToCheck);

    const candidateEntries: {
      work: (typeof worksToCheck)[number];
      latestRun: SweepRun;
      quickDrop: { recoverable: boolean; reason: string };
    }[] = [];
    const needStepRunIds: string[] = [];
    for (const work of worksToCheck) {
      const latestRun = candidateLatestRuns.get(`${work.orgId}:${work.id}`);
      if (!latestRun || latestRun.alreadyRecovered) continue;
      if (!machineAvailable(work.agentId, latestRun)) continue;
      // Never touch work canceled by a person.
      if (latestRun.status === "canceled" || personStopOf(latestRun.error)) continue;
      // Active run still running/waiting on a person: handled in Category 3 if stale, skip here.
      if (!isTerminal(latestRun.status)) continue;
      const quickDrop = isRecoverableDropFailure(latestRun, []);
      if (quickDrop.reason === "not_drop") needStepRunIds.push(latestRun.id);
      candidateEntries.push({ work, latestRun, quickDrop });
    }
    const candidateStepsByRun = await loadStepsMany(db, needStepRunIds, 60);

    for (const { work, latestRun, quickDrop } of candidateEntries) {
      if (handledWorkIds.has(work.id)) continue;
      const drop =
        quickDrop.reason === "not_drop"
          ? isRecoverableDropFailure(latestRun, candidateStepsByRun.get(latestRun.id) ?? [])
          : quickDrop;
      if (!drop.recoverable) continue;

      const continued = await continueInterruptedTarget(deps, {
        work,
        stoppedRun: latestRun,
        trigger,
        reason: drop.reason,
        now,
        maxRetries,
        limiter,
        machineId: machineOfAgent(work.agentId, latestRun),
      });
      if (continued) {
        result.continuedRuns.push(continued.newRunId);
        if (continued.reopened) result.reopenedWorks.push(work.id);
        handledWorkIds.add(work.id);
        handledRunIds.add(latestRun.id);
        handledRunIds.add(continued.newRunId);
      }
    }

    // ---------------------------------------------------------------------------
    // Category (3): Live works whose `next_update_at` passed long ago with no progress
    // ---------------------------------------------------------------------------
    const overdueCutoff = new Date(now.getTime() - staleUpdateMs);
    const overdueWorks = await db
      .select()
      .from(agentWorks)
      .where(
        and(
          inArray(agentWorks.agentId, scopedAgentIds),
          eq(agentWorks.status, "live"),
          gte(agentWorks.startedAt, since),
          lte(agentWorks.nextUpdateAt, overdueCutoff),
        ),
      )
      .orderBy(asc(agentWorks.nextUpdateAt))
      .limit(100);

    const unhandledOverdueWorks = overdueWorks.filter((w) => !handledWorkIds.has(w.id));
    const missingOverdueWorks = unhandledOverdueWorks.filter((w) => !candidateLatestRuns.has(`${w.orgId}:${w.id}`));
    const overdueLatestRuns =
      missingOverdueWorks.length > 0 ? await latestRunsForWorks(db, missingOverdueWorks) : new Map<string, SweepRun>();

    for (const work of unhandledOverdueWorks) {
      if (handledWorkIds.has(work.id)) continue;
      const key = `${work.orgId}:${work.id}`;
      const latestRun = candidateLatestRuns.get(key) ?? overdueLatestRuns.get(key);
      if (!latestRun || !machineAvailable(work.agentId, latestRun)) continue;
      if (latestRun.status === "canceled" || personStopOf(latestRun.error)) continue;
      // Waiting on a person's approval/question or plan usage pause: legitimately paused.
      if (latestRun.status === "waiting_approval") continue;
      const tr = latestRun.transcript as unknown as Transcript | null;
      if (
        latestRun.status === "waiting_input" &&
        !latestRun.waitingMachineId &&
        (!tr?.waitingForBrain?.code || USAGE_WAIT_CODES.has(tr.waitingForBrain.code))
      ) {
        continue;
      }

      const machineId = machineOfAgent(work.agentId, latestRun);
      const kicked = await db.transaction(async (tx) => {
        await lockRecoveryTarget(tx, `work:${work.id}`);
        const [freshWork] = await tx.select().from(agentWorks).where(eq(agentWorks.id, work.id)).for("update");
        if (freshWork?.status !== "live" || !freshWork.nextUpdateAt || freshWork.nextUpdateAt > overdueCutoff)
          return false;
        const [freshRun] = await tx.select().from(agentRuns).where(eq(agentRuns.id, latestRun.id)).for("update");
        if (!freshRun || isTerminal(freshRun.status)) return false;
        if (await standingRefusal(tx, freshWork.orgId, freshWork.agentId)) return false;
        // If actively heartbeating with a live job, leave it alone.
        const beat = freshRun.heartbeatAt ?? freshRun.startedAt ?? freshRun.updatedAt;
        if (beat > overdueCutoff && (await hasLiveExecuteJob(tx, freshRun.id, now))) return false;
        if (await hasLiveExecuteJob(tx, freshRun.id, now)) return false;

        const workRuns = await tx
          .select({ id: agentRuns.id })
          .from(agentRuns)
          .where(eq(agentRuns.workId, freshWork.id));
        const attempts = await countRecoveries(
          tx,
          workRuns.map((r) => r.id),
        );
        if (attempts >= maxRetries) return false;

        const { runAt, delayMs } = limiter.schedule(freshWork.agentId, machineId);
        const dedupeKey = `agent_run.execute:${freshRun.id}:stale_update:${freshWork.nextUpdateAt.getTime()}`;
        const jobId = await enqueue(tx, {
          orgId: freshRun.orgId,
          kind: "agent_run.execute",
          payload: { runId: freshRun.id },
          dedupeKey,
          runAt,
          maxAttempts: 4,
        });
        if (!jobId) return false;
        // Push nextUpdateAt forward so a second sweep right after doesn't kick again.
        await tx
          .update(agentWorks)
          .set({ nextUpdateAt: new Date(now.getTime() + 10 * 60_000), updatedAt: now })
          .where(eq(agentWorks.id, freshWork.id));
        await addRunStep(tx, freshRun, "context", {
          workRecovered: {
            workId: freshWork.id,
            fromRunId: freshRun.id,
            attempt: attempts + 1,
            trigger,
            reason: "stale_update",
            mode: "kick",
          },
        });
        await recordAudit(tx, {
          orgId: freshWork.orgId,
          actor: { type: "system", id: null },
          action: "run.recovered",
          target: { type: "agent_run", id: freshRun.id },
          details: {
            agentId: freshWork.agentId,
            workId: freshWork.id,
            trigger,
            reason: "stale_update",
            mode: "kick",
            staggeredMs: delayMs,
          },
        });
        return true;
      });
      if (kicked) {
        result.kickedWorks.push(work.id);
        result.resumedRuns.push(latestRun.id);
        handledWorkIds.add(work.id);
        handledRunIds.add(latestRun.id);
        await announceWork(deps.pubsub, db, work.orgId, work.id).catch(() => {});
      }
    }

    // ---------------------------------------------------------------------------
    // Category (1): Non-work runs that failed/ended with drop/restart and NO result
    // ---------------------------------------------------------------------------
    const interruptedRows = await db
      .select({
        id: agentRuns.id,
        orgId: agentRuns.orgId,
        agentId: agentRuns.agentId,
        workId: agentRuns.workId,
        status: agentRuns.status,
        error: agentRuns.error,
        waitingMachineId: agentRuns.waitingMachineId,
        waitingForBrain: sql<unknown>`case when ${skipTranscriptSql} then null else ${agentRuns.transcript}->'waitingForBrain' end`,
        workRecovery: sql<unknown>`case when ${skipTranscriptSql} then null else ${agentRuns.transcript}->'workRecovery' end`,
        lastBrainError: sql<unknown>`case when ${skipTranscriptSql} then null else ${agentRuns.transcript}->'lastBrainError' end`,
        hasInterruptedTurn: sql<boolean>`case when ${skipTranscriptSql} then false else (${agentRuns.transcript}->'interruptedTurn' is not null
          and ${agentRuns.transcript}->'interruptedTurn' not in ('null'::jsonb, 'false'::jsonb, '0'::jsonb, '""'::jsonb)) end`,
        alreadyRecovered: sql<boolean>`case when ${skipTranscriptSql} then false else (${agentRuns.transcript}->'recoveredByRunId' is not null
          and ${agentRuns.transcript}->'recoveredByRunId' not in ('null'::jsonb, 'false'::jsonb, '""'::jsonb)) end`,
      })
      .from(agentRuns)
      .where(
        and(
          inArray(agentRuns.agentId, scopedAgentIds),
          isNull(agentRuns.workId),
          eq(agentRuns.background, false),
          inArray(agentRuns.status, ["failed", "done"]),
          isNull(agentRuns.replyMessageId),
          gte(agentRuns.updatedAt, since),
        ),
      )
      .orderBy(asc(agentRuns.createdAt))
      .limit(100);

    const interruptedEntries: { run: SweepRun; quickDrop: { recoverable: boolean; reason: string } }[] = [];
    const interruptedStepRunIds: string[] = [];
    for (const raw of interruptedRows) {
      if (handledRunIds.has(raw.id) || raw.alreadyRecovered) continue;
      const run: SweepRun = {
        id: raw.id,
        orgId: raw.orgId,
        agentId: raw.agentId,
        workId: raw.workId,
        status: raw.status,
        error: raw.error,
        waitingMachineId: raw.waitingMachineId,
        alreadyRecovered: raw.alreadyRecovered,
        transcript: projectedTranscript(raw),
      };
      if (!machineAvailable(run.agentId, run)) continue;
      const quickDrop = isRecoverableDropFailure(run, []);
      if (quickDrop.reason === "not_drop") interruptedStepRunIds.push(run.id);
      interruptedEntries.push({ run, quickDrop });
    }
    const interruptedStepsByRun = await loadStepsMany(db, interruptedStepRunIds, 60);

    for (const { run, quickDrop } of interruptedEntries) {
      if (handledRunIds.has(run.id)) continue;
      const drop =
        quickDrop.reason === "not_drop"
          ? isRecoverableDropFailure(run, interruptedStepsByRun.get(run.id) ?? [])
          : quickDrop;
      if (!drop.recoverable) continue;

      const continued = await continueInterruptedTarget(deps, {
        work: null,
        stoppedRun: run,
        trigger,
        reason: drop.reason,
        now,
        maxRetries,
        limiter,
        machineId: machineOfAgent(run.agentId, run),
      });
      if (continued) {
        result.continuedRuns.push(continued.newRunId);
        handledRunIds.add(run.id);
        handledRunIds.add(continued.newRunId);
      }
    }
  }

  result.staggered = limiter.staggered;
  return result;
}

/**
 * Atomically reopens (when applicable) and starts a single deduplicated continuation run for an interrupted
 * background work or standalone run, with a progress brief, one honest resume notice in the conversation,
 * run steps, linked task history, and audit log entry.
 */
async function continueInterruptedTarget(
  deps: { db: Database; pubsub?: PubSub },
  input: {
    work: WorkRow | null;
    stoppedRun: Pick<AgentRun, "id" | "agentId">;
    trigger: "reconnect" | "boot" | "sweep";
    reason: string;
    now: Date;
    maxRetries: number;
    limiter: SweepRateLimiter;
    machineId: string | null;
  },
): Promise<{ newRunId: string; reopened: boolean } | null> {
  const { db } = deps;
  const { work, stoppedRun, trigger, reason, now, maxRetries, limiter, machineId } = input;
  const targetKey = work ? `work:${work.id}` : `run:${stoppedRun.id}`;

  const created = await db.transaction(async (tx) => {
    await lockRecoveryTarget(tx, targetKey);
    const [freshRun] = await tx.select().from(agentRuns).where(eq(agentRuns.id, stoppedRun.id)).for("update");
    if (!freshRun || !isTerminal(freshRun.status) || freshRun.status === "canceled" || personStopOf(freshRun.error)) {
      return null;
    }
    const freshTr = (freshRun.transcript ?? null) as (Transcript & { recoveredByRunId?: string }) | null;
    // Already recovered by an earlier sweep or another replica: idempotent no-op!
    if (freshTr?.recoveredByRunId) return null;

    let freshWork: WorkRow | null = null;
    if (work) {
      const [w] = await tx.select().from(agentWorks).where(eq(agentWorks.id, work.id)).for("update");
      if (!w || w.status === "canceled") return null;
      if (w.status === "done" && (await hasRealWorkResult(tx, w))) return null;
      // Ensure no newer active run already owns this work.
      const [activeWorkRun] = await tx
        .select({ id: agentRuns.id })
        .from(agentRuns)
        .where(and(eq(agentRuns.workId, w.id), inArray(agentRuns.status, [...ACTIVE_RUN_STATUSES])))
        .limit(1);
      if (activeWorkRun) return null;
      freshWork = w;
    } else {
      // Standalone run: skip if the agent already has an active run in this conversation.
      const [busy] = await tx
        .select({ id: agentRuns.id })
        .from(agentRuns)
        .where(
          and(
            eq(agentRuns.orgId, freshRun.orgId),
            eq(agentRuns.agentId, freshRun.agentId),
            eq(agentRuns.channelId, freshRun.channelId),
            eq(agentRuns.threadRootId, freshRun.threadRootId),
            eq(agentRuns.background, false),
            inArray(agentRuns.status, [...ACTIVE_RUN_STATUSES]),
          ),
        )
        .limit(1);
      if (busy) return null;
    }

    if (await standingRefusal(tx, freshRun.orgId, freshRun.agentId)) return null;
    const [agent] = await tx
      .select({ id: agents.id, archivedAt: agents.archivedAt })
      .from(agents)
      .where(and(eq(agents.orgId, freshRun.orgId), eq(agents.id, freshRun.agentId)));
    if (!agent || agent.archivedAt) return null;

    // Count retries across the work's runs (or the run's transcript lineage).
    const lineageIds = freshWork
      ? (await tx.select({ id: agentRuns.id }).from(agentRuns).where(eq(agentRuns.workId, freshWork.id))).map(
          (r) => r.id,
        )
      : [freshRun.id];
    const priorRecoveries = Math.max(await countRecoveries(tx, lineageIds), freshTr?.workRecovery?.attempts ?? 0);
    if (priorRecoveries >= maxRetries) return null;

    const triggerMsg = await getMessage(tx, freshRun.orgId, freshRun.triggerMessageId);
    const requestText = freshTr?.request ?? triggerMsg?.body ?? "";
    const progress = await collectWorkProgress(tx, freshRun.orgId, lineageIds, freshTr);
    const brief = buildRecoveryBrief({
      request: requestText,
      title: freshWork?.title,
      plan: freshWork?.plan,
      lastUpdate: freshWork?.lastUpdateText,
      executed: progress.executed,
      files: progress.files,
      reason,
    });

    // Post ONE honest resume notice in the origin conversation (ADR 0121 / doug-0101), never spamming if already posted
    // since the run started.
    const originChannelId = freshWork?.channelId ?? freshRun.channelId;
    const originThreadId = freshWork ? freshWork.homeThreadId : replyThreadOf(freshRun);
    const locale = await lineLocale(tx, freshRun.orgId, freshWork?.requestedByUserId ?? null, freshRun.id);
    const resumeText = serverText(locale, "chat.body.work_computer_resumed");
    const newRunId = Bun.randomUUIDv7();
    const resumeMsg = await insertMessage(tx, {
      orgId: freshRun.orgId,
      channelId: originChannelId,
      threadId: originThreadId,
      // Point `agentRunId` at the stopped run (`freshRun.id`), never `newRunId`, so `runAuthority` (`walkRoot`)
      // traces cleanly back to the person behind the original request without a self-loop.
      author: { type: "agent", agentId: freshRun.agentId, runId: freshRun.id, hop: freshRun.hop },
      body: resumeText,
      meta: {
        bodyCode: "work_computer_resumed",
        workRecovery: {
          ...(freshWork ? { workId: freshWork.id } : {}),
          phase: "resumed",
          fromRunId: freshRun.id,
          newRunId,
          trigger,
          ...(machineId ? { machineId } : {}),
        },
        retrying: true,
      },
    });

    // Build continuation transcript: preserves history if present, resets postedCount/waitNoteCount so this run
    // MUST produce a real answer/report, and carries `workRecovery` so retry count & notice dedupe stay intact.
    const nextAttempt = priorRecoveries + 1;
    const baseTranscript: Transcript = freshTr
      ? continuedTranscript(freshTr, brief)
      : {
          system: [],
          messages: [{ role: "user", content: [{ type: "text", text: brief }] }],
          postedUpTo: 0,
          postedCount: 0,
          continued: { prompt: brief },
        };
    baseTranscript.postedCount = 0;
    baseTranscript.waitNoteCount = 0;
    baseTranscript.request = withoutSteerNote(requestText);
    baseTranscript.interruptedTurn = {
      prompt: brief,
      executed: progress.executed,
      drops: 0,
    };
    baseTranscript.workRecovery = {
      attempts: nextAttempt,
      machineId: machineId ?? freshTr?.workRecovery?.machineId ?? "",
      since: freshTr?.workRecovery?.since ?? freshWork?.startedAt.getTime() ?? freshRun.createdAt.getTime(),
      reason,
      dropNoticed: true,
      needsResumeNotice: false,
      resumeNoticed: true,
      lastAttemptAt: now.getTime(),
    };

    const threadRootId = (freshWork ? updatesThreadOf(freshWork) : null) ?? originThreadId ?? resumeMsg.id;
    const [inserted] = await tx
      .insert(agentRuns)
      .values({
        id: newRunId,
        orgId: freshRun.orgId,
        agentId: freshRun.agentId,
        channelId: originChannelId,
        threadRootId,
        triggerMessageId: resumeMsg.id,
        trigger: freshRun.trigger === "router" ? "mention" : freshRun.trigger,
        hop: freshRun.hop,
        stretchId: freshRun.stretchId ?? newRunId,
        transcript: pgSafeJson(baseTranscript as unknown as Record<string, unknown>) as Record<string, unknown>,
        issueId: freshWork?.issueId ?? freshRun.issueId,
        brainSessionId: freshRun.brainSessionId,
        workId: freshWork?.id ?? null,
      })
      .onConflictDoNothing()
      .returning();
    if (!inserted) return null;

    // Mark the stopped run as already recovered so no concurrent or subsequent sweep can double-start it.
    await tx
      .update(agentRuns)
      .set({
        transcript: sql`jsonb_set(coalesce(${agentRuns.transcript}, '{}'::jsonb), '{recoveredByRunId}', to_jsonb(${newRunId}::text))`,
        updatedAt: now,
      })
      .where(eq(agentRuns.id, freshRun.id));

    const reopened = Boolean(freshWork && (freshWork.status === "done" || freshWork.status === "failed"));
    if (freshWork) {
      await reopenWork(tx, freshWork.id, now);
    }

    // Apply backoff on repeated recoveries (> 1st recovery) AND sweep rate-limiting stagger.
    const backoffMs =
      priorRecoveries > 0
        ? (WORK_RECOVERY_BACKOFF_MS[Math.min(priorRecoveries - 1, WORK_RECOVERY_BACKOFF_MS.length - 1)] ?? 30_000)
        : 0;
    const { runAt, delayMs } = limiter.schedule(freshRun.agentId, machineId, backoffMs);

    await enqueue(tx, {
      orgId: freshRun.orgId,
      kind: "agent_run.execute",
      payload: { runId: newRunId },
      dedupeKey: `agent_run.execute:${newRunId}:recover`,
      runAt,
      maxAttempts: 4,
    });

    await addRunStep(tx, freshRun, "context", { recoveredBy: newRunId, trigger, reason });
    await addRunStep(tx, inserted, "context", {
      workRecovered: {
        ...(freshWork ? { workId: freshWork.id } : {}),
        fromRunId: freshRun.id,
        attempt: nextAttempt,
        trigger,
        reason,
        executed: progress.executed,
        files: progress.files,
        staggeredMs: delayMs,
      },
    });

    await recordAudit(tx, {
      orgId: freshRun.orgId,
      actor: { type: "system", id: null },
      action: "run.recovered",
      target: { type: "agent_run", id: newRunId },
      details: {
        agentId: freshRun.agentId,
        ...(freshWork ? { workId: freshWork.id } : {}),
        fromRunId: freshRun.id,
        trigger,
        reason,
        attempt: nextAttempt,
        reopened,
        staggeredMs: delayMs,
      },
    });

    return { newRunId, reopened, resumeMsg, freshWork, locale, originChannelId, originThreadId };
  });

  if (!created) return null;

  if (deps.pubsub) {
    await publishMessageCreated(deps.pubsub, messageView(created.resumeMsg)).catch(() => {});
    await publishChannelEvent(deps.pubsub, {
      type: "run.continued",
      channelId: created.originChannelId,
      threadId: created.originThreadId,
      agentId: stoppedRun.agentId,
      runId: stoppedRun.id,
      newRunId: created.newRunId,
      messageId: created.resumeMsg.id,
    }).catch(() => {});
  }
  if (created.freshWork) {
    invalidateChannelLatest(created.freshWork.orgId, created.freshWork.channelId);
    if (created.freshWork.issueId) {
      await setWorkIssueState(deps, created.freshWork, {
        update: serverText(created.locale, "chat.body.work_computer_resumed"),
      }).catch(() => null);
    }
    await announceWork(deps.pubsub, db, created.freshWork.orgId, created.freshWork.id).catch(() => {});
  }

  return { newRunId: created.newRunId, reopened: created.reopened };
}
