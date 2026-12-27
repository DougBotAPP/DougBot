import { and, asc, type Executor, eq, schema, sql } from "@dougbot/db";
import type { Brain, BrainEvent, BrainIO, BrainTurn } from "../brains/types";

/**
 * Events and projections (docs/adr/doug-0068-agent-as-cli-session.md §9). A CLI session's turns are kept as an
 * append-only log, `agent_work_events`, one numbered row per event, written as the CLI's stream reaches the engine
 * (`recordedBrain`). `projectRun` folds a run's events into its state, so the run's row and steps (the views every app
 * and the operator read, written as before so nothing else changes) can be checked against the log and rebuilt from
 * it. Text deltas aren't events: a turn's text is in its `turn_done`.
 */

export type WorkEventType =
  | "turn_started"
  | "session_handoff"
  | "tool_started"
  | "tool_called"
  | "steer_read"
  | "plan"
  | "stalled"
  | "usage"
  | "turn_done"
  | "turn_failed"
  | "turn_interrupted";

export interface WorkEvent {
  seq: number;
  type: WorkEventType;
  payload: Record<string, unknown>;
}

type RunRef = { id: string; orgId: string; agentId: string };

export interface WorkEventInput {
  type: WorkEventType;
  payload: Record<string, unknown>;
}

/** Max events written in a single `jsonb_to_recordset` batch. */
const MAX_EVENT_BATCH = 500;

/** Appends one event to the run's log, numbered after its last one (in one statement: never two with one number). */
export async function appendWorkEvent(
  db: Executor,
  run: RunRef,
  type: WorkEventType,
  payload: Record<string, unknown>,
) {
  const { agentWorkEvents } = schema;
  await db.execute(sql`insert into ${agentWorkEvents} (id, org_id, agent_id, run_id, seq, type, payload)
    select ${Bun.randomUUIDv7()}::uuid, ${run.orgId}::uuid, ${run.agentId}::uuid, ${run.id}::uuid,
      coalesce(max(e.seq), 0) + 1, ${type}, ${JSON.stringify(payload)}::jsonb
    from ${agentWorkEvents} e where e.run_id = ${run.id}::uuid`);
}

/** Appends a batch of events to the run's log in order, numbered after its last one in a single statement. */
export async function appendWorkEvents(db: Executor, run: RunRef, events: readonly WorkEventInput[]) {
  if (events.length === 0) return;
  if (events.length === 1) {
    const [only] = events;
    if (only) await appendWorkEvent(db, run, only.type, only.payload);
    return;
  }
  const { agentWorkEvents } = schema;
  const batch = events.map((e) => ({
    id: Bun.randomUUIDv7(),
    type: e.type,
    payload: e.payload,
  }));
  await db.execute(sql`with base as (
      select coalesce(max(e.seq), 0) as seq from ${agentWorkEvents} e where e.run_id = ${run.id}::uuid
    ),
    rows as (
      select r.id, r.type, r.payload, row_number() over () as ord
      from jsonb_to_recordset(${JSON.stringify(batch)}::jsonb) as r(id uuid, type text, payload jsonb)
    )
    insert into ${agentWorkEvents} (id, org_id, agent_id, run_id, seq, type, payload)
    select rows.id, ${run.orgId}::uuid, ${run.agentId}::uuid, ${run.id}::uuid,
      base.seq + rows.ord, rows.type, rows.payload
    from rows cross join base`);
}

/** A run's events in order. */
export async function workEventsOf(db: Executor, orgId: string, runId: string): Promise<WorkEvent[]> {
  const { agentWorkEvents } = schema;
  const rows = await db
    .select({ seq: agentWorkEvents.seq, type: agentWorkEvents.type, payload: agentWorkEvents.payload })
    .from(agentWorkEvents)
    .where(and(eq(agentWorkEvents.orgId, orgId), eq(agentWorkEvents.runId, runId)))
    .orderBy(asc(agentWorkEvents.seq));
  return rows as WorkEvent[];
}

export interface RunProjection {
  turns: number;
  /** The last turn's state: `working` while one is open. */
  state: "idle" | "working" | "done" | "failed" | "interrupted";
  tools: { id: string; name: string; isError: boolean }[];
  text: string;
  steered: string[];
  inputTokens: number;
  outputTokens: number;
  lastError: string | null;
}

/** Folds a run's events into its state. */
export function projectRun(events: readonly WorkEvent[]): RunProjection {
  const out: RunProjection = {
    turns: 0,
    state: "idle",
    tools: [],
    text: "",
    steered: [],
    inputTokens: 0,
    outputTokens: 0,
    lastError: null,
  };
  for (const e of events) {
    const p = e.payload;
    switch (e.type) {
      case "turn_started":
        out.turns++;
        out.state = "working";
        break;
      case "tool_called":
        out.tools.push({ id: String(p.id ?? ""), name: String(p.name ?? ""), isError: p.isError === true });
        break;
      case "steer_read":
        if (Array.isArray(p.uuids)) out.steered.push(...p.uuids.map(String));
        break;
      case "usage":
        out.inputTokens += Number(p.input ?? 0);
        out.outputTokens += Number(p.output ?? 0);
        break;
      case "turn_done":
        out.state = "done";
        out.text = String(p.text ?? "");
        break;
      case "turn_failed":
        out.state = "failed";
        out.lastError = String(p.code ?? "failed");
        break;
      case "turn_interrupted":
        out.state = "interrupted";
        break;
      default:
        break;
    }
  }
  return out;
}

/** The event a brain event is in the log, or null for what isn't kept (text deltas, files, limits). */
export function workEventOf(e: BrainEvent): { type: WorkEventType; payload: Record<string, unknown> } | null {
  switch (e.type) {
    case "tool_started":
      return { type: "tool_started", payload: { id: e.id, name: e.name } };
    case "tool_call":
      return {
        type: "tool_called",
        payload: { id: e.id, name: e.name, isError: e.executed?.isError === true, ran: Boolean(e.executed) },
      };
    case "steer_read":
      return { type: "steer_read", payload: { uuids: e.uuids } };
    case "plan":
      return { type: "plan", payload: { items: e.items.length } };
    case "stalled":
      return { type: "stalled", payload: { phase: e.phase, resumed: e.resumed, silentMs: e.silentMs } };
    case "usage":
      return { type: "usage", payload: { input: e.input, output: e.output, source: e.source } };
    case "done":
      return { type: "turn_done", payload: { text: e.text, ...(e.session ? { session: e.session.id } : {}) } };
    case "error":
      return e.code === "canceled"
        ? { type: "turn_interrupted", payload: {} }
        : { type: "turn_failed", payload: { code: e.code, retryable: e.retryable === true } };
    default:
      return null;
  }
}

/**
 * The brain with its turns logged (a CLI session's): `turn_started`, then each kept event as the stream passes. A
 * write that fails never stops the turn. Events arriving while a write is in flight coalesce into a single batched
 * insert so the stream never stalls on Postgres, draining cleanly before terminal events and on generator exit.
 */
export function recordedBrain(brain: Brain, db: Executor, run: RunRef): Brain {
  return {
    ...brain,
    kind: brain.kind,
    async *run(turn: BrainTurn, io: BrainIO) {
      const pending: WorkEventInput[] = [];
      let flushing: Promise<void> | null = null;

      const flush = (): Promise<void> => {
        if (flushing) return flushing;
        if (pending.length === 0) return Promise.resolve();
        const task = (async () => {
          while (pending.length > 0) {
            const batch = pending.splice(0, MAX_EVENT_BATCH);
            await appendWorkEvents(db, run, batch).catch(() => {});
          }
        })().finally(() => {
          if (flushing === task) flushing = null;
        });
        flushing = task;
        return task;
      };

      const drain = async () => {
        while (pending.length > 0 || flushing) {
          await flush();
        }
      };

      const enqueueEvent = (type: WorkEventType, payload: Record<string, unknown>) => {
        pending.push({ type, payload });
        if (!flushing) void flush();
      };

      enqueueEvent("turn_started", {
        session: turn.session?.id ?? null,
        resume: turn.session?.resume === true,
      });
      try {
        for await (const e of brain.run(turn, io)) {
          const kept = workEventOf(e);
          if (kept) enqueueEvent(kept.type, kept.payload);
          if (e.type === "done" || e.type === "error") await drain();
          yield e;
        }
      } finally {
        await drain();
      }
    },
  };
}
