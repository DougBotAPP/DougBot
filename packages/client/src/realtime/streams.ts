import type { AnswerCard } from "@dougbot/ui/answer/cards";
import type * as AppApi from "@dougbot/ui/app-api";
import { addToGroup, groupBy } from "@dougbot/ui/groups";
import type {
  ActiveRun,
  BrowserProfileWait,
  ChannelEvent,
  Message,
  RunPlanItem,
  RunStatus,
  StepOutcome,
} from "../api/types";
import { isMediaAfterReply } from "../lib/media";
import { NO_AI } from "../lib/no-ai";
import { type LiveRetry, nextRetry } from "../lib/provider-retry";

/** Failures whose card in the conversation is all there is to say: no AI, or the person at their limit (ADR 0141). */
const carded = (error: string | undefined) => error === NO_AI || error === "person_limit";

/**
 * Live agent runs per channel, from `agent.run`, `agent.thinking` / `agent.typing` (`running`: it writes),
 * `agent.tool`, `agent.idle` and `run.finished`. What it writes never shows while it works: its reply shows whole,
 * once, when `message.created` (with `agentRunId`) posts it, so nothing on screen appears and then changes. A server
 * from before that still sends `agent.delta`: it only says the agent writes.
 *
 * A row can also start *before* the server says anything: right after you
 * mention an agent, `expectReply` adds a provisional "thinking" row that the
 * first real event for that agent and thread replaces.
 */
export type LiveStatus = RunStatus | "thinking";

/** `agent.run.steered`: a new message went into this run (one active run per agent and conversation). */
export interface RunSteeredEvent {
  type: "agent.run.steered";
  channelId: string;
  runId: string;
  /** The run's agent (receipts: it is on this message now). */
  agentId?: string;
  messageId: string;
  /** Sent with "Parar e mandar": the run stops its current step and reads it now. */
  now?: boolean;
  /** The new message asked it to stop: the run is wrapping up (may come in a second event). */
  stop?: boolean;
  /** Into a run waiting for its computer: in line for room (`queued`) or for it to come back (`away`). */
  computer?: "queued" | "away" | "line";
  /** Into a run waiting on its plan's limit or its budget. */
  usage?: "plan" | "budget";
}

/** `agent.run.read`: the run read these messages sent while it worked ("Leu seu recado"). */
export type RunReadEvent = AppApi.RunReadEvent;

/** `run.continued`: "Continuar" under the stopped reply `messageId`; `newRunId` picks up where `runId` stopped. */
export interface RunContinuedEvent {
  type: "run.continued";
  channelId: string;
  threadId: string | null;
  agentId?: string;
  runId: string;
  newRunId: string;
  messageId: string;
}

/** `run.canceled` (expected from the backend with `POST …/runs/{id}/cancel`). */
export interface RunCanceledEvent {
  type: "run.canceled";
  channelId: string;
  threadId: string | null;
  runId: string;
  agentId: string;
  /** Who stopped it. */
  byUserId?: string | null;
}

/** Pressed "Parar": "Parando…" until the event, and who stopped it ("Interrompido por Walter"). */
export function markStopping(state: StreamsState, runId: string, byUserId: string): StreamsState {
  const r = state.runs[runId];
  if (!r) return state;
  return { ...state, runs: { ...state.runs, [runId]: { ...r, stopping: true, canceledBy: byUserId } } };
}

/** The cancel failed: back to running. */
export function unmarkStopping(state: StreamsState, runId: string): StreamsState {
  const r = state.runs[runId];
  if (!r) return state;
  return { ...state, runs: { ...state.runs, [runId]: { ...r, stopping: false, canceledBy: null } } };
}

/** Stopped: its row goes. What it wrote, and who stopped it, come whole in the message the server posts for it. */
function cancel(state: StreamsState, runId: string): StreamsState {
  if (!state.runs[runId]) return state;
  const { [runId]: _gone, ...runs } = state.runs;
  return { ...state, runs };
}

/**
 * How much later than a row's own count the server's must be for the row to take it: more than a slow read's delay
 * or two clocks' drift within one stretch of work, less than any wait worth counting again.
 */
export const WORK_MISSED_MS = 5000;

/** When the work a run is doing now began, by this device's clock: what "thinking for …" counts from. */
export const workingSinceOf = (run: Pick<LiveRun, "startedAt" | "workingSince">): number | undefined =>
  run.workingSince ?? run.startedAt;

export interface LiveRun {
  /** When a provisional row was added (for the safety timeout). */
  since?: number;
  /** When this client first saw the run (places the live row by time in the timeline). */
  startedAt?: number;
  /**
   * When the work it is doing now began, by this device's clock: what "thinking for …" counts from
   * (`workingSinceOf`). Set when its row opens (and again each time it reopens: after it posted, waited, was approved)
   * and never moved back by a later read of the server (`reconcileRuns`), so leaving the conversation and coming back
   * keeps the count.
   */
  workingSince?: number;
  /** The message that started it (its live row goes right after it). */
  triggerMessageId?: string | null;
  /** Last event seen for this run (a run silent for minutes may be orphaned on the server). */
  lastEventAt?: number;
  runId: string;
  agentId: string;
  channelId: string;
  threadId: string;
  /**
   * It answers in the thread under the message that asked it (ADR 0214), as the server's active-run list says. Unknown
   * for a row only live events made: their `threadId` is already where it answers.
   */
  replyInThread?: boolean;
  status: LiveStatus;
  error?: string;
  /** `run.finished`'s code for the error (`run.org_paused`…) and its values. */
  errorCode?: string;
  errorParams?: Record<string, string>;
  /** Added by the client on send; no server event yet. */
  provisional?: boolean;
  /** The tool it is calling right now ("github_list_prs"), from `agent.tool`. */
  tool?: string | null;
  /** The app of that tool, when the event names it ("GitHub"). */
  connector?: string | null;
  /** Its service and a custom server's own icon, when the event names them (see `toolActivity`). */
  service?: string | null;
  serviceIcon?: string | null;
  /** What the tool works on, when the event says (the skill name for `load_skill`). */
  toolDetail?: string | null;
  /**
   * Its step as the brain says it: the words it wrote before its latest call (`said`), or a call of the computer
   * brain's own that no `agent.tool` told (`tool`, `agent.step`). The next call replaces it.
   */
  step?: LiveStep;
  /** "Parar" was pressed and the server hasn't confirmed yet. */
  stopping?: boolean;
  /** Its browser command waits for a shared profile someone else has (ADR 0110). */
  browserWait?: BrowserProfileWait | null;
  /** Its provider failed the turn for now and its brain asks again (`agent.retrying`); gone once it goes on. */
  retry?: LiveRetry;
  /** Who pressed "Parar" (user id), until the server confirms. */
  canceledBy?: string | null;
  /** The code the agent is running (`run_code`, a skill script), from `agent.tool`. */
  code?: LiveCode | null;
  /**
   * The run's live work, in order: each tool call (with its code and output) and each message sent while it worked
   * that it read. Never its words: its saved reply keeps these steps where the reply shows them.
   */
  work?: LiveWork[];
  /** That call's output so far (`agent.tool.output`), in order. */
  output?: LiveOutput[];
  /**
   * Its computer brain's plan (`agent.plan`, whole each time it changes; on a reload, `ActiveRun.plan`): the steps
   * still to come in the agent's pane, and how far it is on the working line ("3 de 4"). None on the API.
   */
  plan?: RunPlanItem[];
  /** Messages sent with "Parar e mandar" it hasn't read yet. */
  steerNow?: string[];
  /**
   * Its reply as it is written (`agent.draft`, docs/adr/doug-0054-rich-answers.md): the stretch's key and its words so
   * far. Its message, once posted, takes its place.
   */
  draft?: LiveDraft;
  /** The search cards its reply names (`::card[p1]`), by id, for the draft's lines. */
  cards?: Record<string, AnswerCard>;
  /** Live reasoning/thinking streamed while the agent works (`agent.reasoning`, never stored). */
  reasoning?: string;
  /** The image or video requested at the start of the run (`agent.thinking`). */
  mediaAsked?: "image" | "video";
}

export interface LiveDraft {
  key: string;
  text: string;
}

/**
 * What the app holds of a reply being written after `event`: a stretch's text cut at `at` and followed by the new
 * words; a new key starts from nothing; words past what it holds (it opened the conversation mid-way) wait for a
 * whole one. `at` -1 changes only the cards.
 */
export function nextDraft(
  draft: LiveDraft | undefined,
  event: { key: string; at: number; text: string },
): LiveDraft | undefined {
  if (event.at < 0) return draft;
  const held = draft?.key === event.key ? draft.text : "";
  if (event.at > held.length) return draft?.key === event.key ? draft : { key: event.key, text: "" };
  return { key: event.key, text: held.slice(0, event.at) + event.text };
}

export interface LiveStep {
  said?: string;
  tool?: string;
}

export type LiveWork =
  /**
   * The running task read a message sent while it worked ("Leu seu recado"); `now`: it stopped
   * to read it ("Parou para ler seu recado").
   */
  | { kind: "steer"; messageId: string; now?: boolean }
  | {
      kind: "call";
      id: string;
      tool: string;
      connector: string | null;
      service?: string | null;
      serviceIcon?: string | null;
      detail: string | null;
      code: LiveCode | null;
      output: LiveOutput[];
      running: boolean;
      /** When the call started (the stop confirmation says "rodando código há 2 min"). */
      since?: number;
      /** How long it took, once it ended (its line says "1,2 s"). */
      ms?: number;
      /** The tool answered with an error (`agent.tool` end with `failed`). */
      failed?: boolean;
      /** What it delivered in a few words, once it ended (`agent.tool` end's `result`): the pane's line under it. */
      result?: string;
      /** Its counts, once a call that did work ended (`agent.tool` end's `outcome`), put in words by the apps. */
      outcome?: StepOutcome;
      /** That error was its arguments refused: a later call may make it right (`toolItemsLive`). */
      slip?: boolean;
      /** It didn't run: it waits on a person (an approval, a question, a secret). */
      held?: boolean;
      /** A permission check: the whole command it checked (its line opens on it). */
      command?: string;
      /** A command the permission check refused: the policy's reason, and its code for the person's words. */
      why?: string;
      refusal?: string;
      /** A permission check waiting on a person: its request, which the person's answer names. */
      requestId?: string;
      /** A rule ("Aprovar sempre") let it run without asking: whose person, a reads one or not. */
      autoApproved?: { by: string | null; reads: boolean };
    };

export interface LiveCode {
  language: string;
  source: string;
}

export interface LiveOutput {
  stream: "stdout" | "stderr";
  text: string;
}

/** Kept per call: the newest characters of the output (older ones scroll away). */
export const OUTPUT_LIMIT = 20_000;

/** The PC's output while code runs (expected from the backend). */
export type AgentToolOutputEvent = AppApi.AgentToolOutputEvent;

/** Appends output, merging with the last chunk of the same stream and keeping the last OUTPUT_LIMIT chars. */
export function appendOutput(list: LiveOutput[], chunk: LiveOutput, limit = OUTPUT_LIMIT): LiveOutput[] {
  const last = list.at(-1);
  const merge = last?.stream === chunk.stream;
  const tail = merge ? { stream: chunk.stream, text: last.text + chunk.text } : chunk;
  const end = list.length - Number(merge);
  // Walk only the retained suffix. UTF-16 offsets may land between two halves of an emoji.
  const kept: LiveOutput[] = [];
  let left = limit;
  for (let i = end; i >= 0; i--) {
    const part = i === end ? tail : list[i];
    if (!part) continue;
    if (part.text.length > left) {
      const text = part.text.slice(part.text.length - left).replace(/^[\uDC00-\uDFFF]/, "");
      if (text) kept.push({ stream: part.stream, text });
      break;
    }
    kept.push(part);
    left -= part.text.length;
  }
  return kept.reverse();
}

/** The tool an agent is calling. A null tool ends the call. */
export type AgentToolEvent = AppApi.AgentToolEvent<string, null>;

/** A computer brain's plan for the run, whole, each time it changes (`run-plan.ts`). */
export type AgentPlanEvent = AppApi.AgentPlanEvent<string>;

/** A computer brain's own call (Claude Code's Read, Codex's shell) that ended with no `agent.tool`: its step line. */
export type AgentStepEvent = AppApi.AgentStepEvent<string, null>;

/** The model's live reasoning/thinking fragment (`agent.reasoning`, never stored). */
export type AgentReasoningEvent = AppApi.AgentReasoningEvent<string>;

export interface StreamsState {
  runs: Record<string, LiveRun>;
  /** Runs heard to stop, and when: late deltas for them are ignored. */
  finished: Record<string, number>;
  /** A routine's runs working in the background: never a row, never "trabalhando" (`isBackgroundEvent`). */
  background?: Record<string, true>;
  /** Runs whose message came without its body (too big for its event): it is on its way over HTTP. */
  landing?: Record<string, true>;
}

export const emptyStreams: StreamsState = { runs: {}, finished: {} };

export const provisionalId = (agentId: string, threadId: string) => `pending:${agentId}:${threadId}`;

/** The message a "pensando…" answers: the one that asked in a thread, or the top-level one it hangs off. */
export const guessedFrom = (r: Pick<LiveRun, "threadId" | "triggerMessageId">) => r.triggerMessageId ?? r.threadId;

/**
 * Shows "Ada está pensando…" right away for an agent that was mentioned or picked. `messageId`: a reply, whose row
 * lives in its thread (`threadId`) and hangs off the message that asked.
 */
export function expectReply(
  state: StreamsState,
  event: { channelId: string; threadId: string; messageId?: string; direct?: boolean } & (
    | { agentId: string }
    | { agentIds: readonly string[] }
  ),
  now = Date.now(),
) {
  const { channelId, threadId, messageId } = event;
  let runs = state.runs;
  for (const agentId of "agentId" in event ? [event.agentId] : event.agentIds) {
    const runId = provisionalId(agentId, threadId);
    if (runs[runId]) continue;
    // A card holds only its own task (doug-0152). New messages steer into
    // active work in this thread, or anywhere in the same direct conversation.
    const taken = agentRuns(state, agentId).some((r) => {
      if (r.provisional || r.channelId !== channelId) return false;
      if (!messageId) return r.threadId === threadId;
      return (
        guessedFrom(r) === messageId || ((event.direct || r.threadId === threadId) && agentStateOfRun(r) !== "idle")
      );
    });
    if (taken) continue;
    if (runs === state.runs) runs = { ...runs };
    runs[runId] = {
      channelId,
      threadId,
      agentId,
      runId,
      status: "thinking",
      provisional: true,
      since: now,
      startedAt: now,
      workingSince: now,
      ...(messageId && messageId !== threadId ? { triggerMessageId: messageId } : {}),
    };
  }
  return runs === state.runs ? state : { ...state, runs };
}

/** Drops the provisional row of an agent/thread once the server reports on it. */
function settleProvisional(state: StreamsState, agentId: string, threadId: string): StreamsState {
  const id = provisionalId(agentId, threadId);
  if (!state.runs[id]) return state;
  const { [id]: _p, ...runs } = state.runs;
  return { ...state, runs };
}

/** Remove matching guesses with a single copy, leaving live rows and other guesses alone. */
function dropGuesses(state: StreamsState, matches: (row: LiveRun) => boolean) {
  let runs = state.runs;
  for (const id in state.runs) {
    const row = state.runs[id];
    if (!row?.provisional || !matches(row)) continue;
    if (runs === state.runs) runs = { ...runs };
    delete runs[id];
  }
  return runs === state.runs ? state : { ...state, runs };
}

/**
 * A run of this agent stopped (idle, finished): its "pensando…" goes too. A
 * flat reply (DMs: no thread) answers the latest messages, whatever thread we
 * guessed, so every provisional row of the agent in that channel goes.
 */
function settleAfterRun(
  state: StreamsState,
  event: { agentId: string; channelId: string; threadId: string | null },
): StreamsState {
  if (event.threadId) return settleProvisional(state, event.agentId, event.threadId);
  return dropGuesses(state, (r) => r.agentId === event.agentId && r.channelId === event.channelId);
}

function upsert(
  state: StreamsState,
  event: { runId: string; agentId: string; channelId: string; threadId: string },
  patch: Partial<LiveRun>,
  now?: number,
) {
  // A flat run (DMs: thread null) answers whatever message we guessed: any "pensando…" of the agent
  // there is its own. Kept, it held the first block and hid this run's (its browser card) all run long.
  let provisional: LiveRun | undefined;
  if (event.threadId) {
    provisional = state.runs[provisionalId(event.agentId, event.threadId)];
  } else {
    for (const id in state.runs) {
      const r = state.runs[id];
      if (r?.provisional && r.agentId === event.agentId && r.channelId === event.channelId) {
        provisional = r;
        break;
      }
    }
  }
  // Replaying the same waiting card cannot settle a later message beside it.
  if (patch.status === "waiting_approval" && state.runs[event.runId]?.status === "waiting_approval")
    provisional = undefined;
  let base = provisional ? settleAfterRun(state, event) : state;
  // A new run of the same agent in the channel: its earlier failure is old news, not the latest word.
  if (!base.runs[event.runId] && patch.status !== "failed") {
    for (const id in base.runs) {
      const r = base.runs[id];
      if (r && r.status === "failed" && r.agentId === event.agentId && r.channelId === event.channelId) {
        base = finish(base, r.runId);
      }
    }
  }
  // Partial: under some tsconfigs the index type isn't `| undefined`, and the spread below must stay optional.
  const current: Partial<LiveRun> | undefined = base.runs[event.runId];
  const ts = now ?? Date.now();
  const next: LiveRun = {
    runId: event.runId,
    agentId: event.agentId,
    channelId: event.channelId,
    threadId: event.threadId,
    status: "running",
    startedAt: provisional?.startedAt ?? ts,
    // A row that opens now counts from now, or from the message I sent that it answers; one already open keeps its
    // count (`current`, below).
    workingSince: provisional?.workingSince ?? provisional?.startedAt ?? ts,
    // A "pensando…" row hangs off the message I sent: that message started the run.
    ...(provisional ? { triggerMessageId: guessedFrom(provisional) } : {}),
    ...current,
    ...patch,
    ...(now !== undefined ? { lastEventAt: now } : {}),
  };
  return { ...base, runs: { ...base.runs, [event.runId]: next } };
}

/** A run resumed after an approval streams again, from a fresh text. */
function reopen(state: StreamsState, runId: string): StreamsState {
  if (!state.finished[runId]) return state;
  const { [runId]: _f, ...finished } = state.finished;
  return { ...state, finished };
}

type StreamEvent = ChannelEvent | RunCanceledEvent | RunSteeredEvent | RunReadEvent | RunContinuedEvent;

const MAX_LIVE_REASONING = 8000;

/**
 * A routine's background run holds no conversation: the events that say so (`background: true`)
 * mark its run, and nothing about a marked run makes or keeps a row. Null: not a background run's.
 */
function backgroundRun(state: StreamsState, event: StreamEvent): StreamsState | null {
  const runId = "runId" in event && typeof event.runId === "string" ? event.runId : null;
  if ((event as { background?: unknown }).background !== true) {
    return runId && state.background?.[runId] ? state : null;
  }
  // Announced at post time (no run yet): no "pensando…" for it either.
  if (!runId || state.background?.[runId]) return state;
  const { [runId]: _row, ...runs } = state.runs;
  return { ...state, runs, background: { ...state.background, [runId]: true } };
}

/** These upserts can only touch the named row when neither guesses nor older failures need retiring.
 * Flat conversations can settle several guesses, and a new run may clear old failures. Scan those in full. */
export function onlyChangedRun({ runs }: StreamsState, event: ChannelEvent): string | undefined {
  switch (event.type) {
    case "agent.tool.output":
      return event.runId;
    case "agent.step":
    case "agent.plan":
    case "agent.tool":
    case "agent.draft":
    case "agent.reasoning":
    case "agent.typing":
    case "agent.delta":
      if (event.threadId && runs[event.runId] && !runs[provisionalId(event.agentId, event.threadId)])
        return event.runId;
  }
}

export function applyChannelEvent(state: StreamsState, event: StreamEvent, now = Date.now()): StreamsState {
  const quiet = backgroundRun(state, event);
  if (quiet) return quiet;
  const next = applyEvent(state, event, now);
  // Any news about a run keeps it "alive" (see `isQuiet`).
  const runId = "runId" in event && typeof event.runId === "string" ? event.runId : null;
  const r = runId ? next.runs[runId] : undefined;
  if (!runId || !r || r.provisional || r.lastEventAt === now || (next === state && r.lastEventAt !== undefined))
    return next;
  return { ...next, runs: { ...next.runs, [runId]: { ...r, lastEventAt: now } } };
}

function applyEvent(state: StreamsState, event: StreamEvent, now: number): StreamsState {
  switch (event.type) {
    case "agent.run.steered": {
      // It joined a run under way, one that may be waiting with no row of its own: no new reply comes, so no
      // "pensando…" for it. By channel: the guess may still hang off the optimistic message.
      const s = event.agentId
        ? settleAfterRun(state, { agentId: event.agentId, channelId: event.channelId, threadId: null })
        : state;
      // Only noted here: it shows in the work once read (`agent.run.read`), under the message until then.
      const r = s.runs[event.runId];
      if (!r) return s;
      if (event.stop) return { ...s, runs: { ...s.runs, [event.runId]: { ...r, stopping: true } } };
      if (!event.now || r.steerNow?.includes(event.messageId)) return s;
      const steerNow = [...(r.steerNow ?? []), event.messageId];
      return { ...s, runs: { ...s.runs, [event.runId]: { ...r, steerNow } } };
    }
    case "agent.run.read": {
      const r = state.runs[event.runId];
      if (!r) return state;
      const seen = new Set((r.work ?? []).flatMap((w) => (w.kind === "steer" ? [w.messageId] : [])));
      const pending = new Set(r.steerNow);
      const added: LiveWork[] = [];
      for (const messageId of event.messageIds) {
        if (seen.has(messageId)) continue;
        seen.add(messageId);
        added.push({ kind: "steer", messageId, ...(pending.delete(messageId) ? { now: true } : {}) });
      }
      if (!added.length) return state;
      const work = [...(r.work ?? []), ...added];
      const steerNow = [...pending];
      return { ...state, runs: { ...state.runs, [event.runId]: { ...r, work, steerNow } } };
    }
    case "run.continued": {
      // The stopped row (if still here) gives way to the run that picks up, a normal live run.
      const s = state.runs[event.runId] ? finish(state, event.runId) : state;
      if (s.runs[event.newRunId] || s.finished[event.newRunId] || !event.agentId) return s;
      // Flat conversations (DMs) have no thread: `null`, like the run's other events.
      const where = { channelId: event.channelId, threadId: event.threadId as string, agentId: event.agentId };
      return upsert(s, { ...where, runId: event.newRunId }, { status: "thinking", triggerMessageId: event.messageId });
    }
    case "run.canceled":
      return cancel(state, event.runId);
    case "agent.tool": {
      if (state.finished[event.runId]) return state;
      const current = state.runs[event.runId];
      // A new call starts fresh; `tool: null` (the call ended) keeps the last code and output on screen.
      const newCall = event.tool !== null;
      let work = current?.work ?? [];
      const end = (
        w: Extract<LiveWork, { kind: "call" }>,
        how: Pick<
          AgentToolEvent,
          "failed" | "slip" | "held" | "why" | "refusal" | "requestId" | "autoApproved" | "result" | "outcome"
        > = {},
      ) => ({
        ...w,
        running: false,
        ...(w.since !== undefined ? { ms: Math.max(0, Date.now() - w.since) } : {}),
        ...(how.failed ? { failed: true } : {}),
        ...(how.result ? { result: how.result } : {}),
        ...(how.outcome ? { outcome: how.outcome } : {}),
        ...(how.slip ? { slip: true } : {}),
        ...(how.held ? { held: true } : {}),
        ...(how.why ? { why: how.why } : {}),
        ...(how.refusal ? { refusal: how.refusal } : {}),
        ...(how.requestId ? { requestId: how.requestId } : {}),
        ...(how.autoApproved ? { autoApproved: how.autoApproved } : {}),
      });
      if (!newCall && event.requestId && !event.toolUseId) {
        // A person's answer to a command that waited on them: the line that waited ends as they decided.
        const waited = (w: LiveWork) => w.kind === "call" && w.held === true && w.requestId === event.requestId;
        if (!work.some(waited)) return state;
        work = work.map((w) => (w.kind === "call" && waited(w) ? end({ ...w, held: false }, event) : w));
        return upsert(state, event, { work });
      }
      if (newCall) {
        // A new call means the previous ones ended.
        work = work.map((w) => (w.kind === "call" && w.running ? end(w) : w));
        work.push({
          kind: "call" as const,
          since: Date.now(),
          id: event.toolUseId ?? `call-${work.length}`,
          tool: event.tool ?? "",
          connector: event.connector ?? null,
          ...(event.service ? { service: event.service } : {}),
          ...(event.serviceIcon ? { serviceIcon: event.serviceIcon } : {}),
          detail: event.detail ?? null,
          code: event.code ?? null,
          ...(event.command ? { command: event.command } : {}),
          output: [],
          running: true,
        });
      } else {
        // An older call's delayed end must never close a newer one. Only
        // fall back to the last running call for an unknown or missing id.
        const id = event.toolUseId;
        let target = lastCall(work, (w) => w.running && (!id || w.id === id));
        if (!target && id && !work.some((w) => w.kind === "call" && w.id === id))
          target = lastCall(work, (w) => w.running);
        if (target) {
          work = work.slice();
          work[target.index] = end(target.call, event);
        }
      }
      return upsert(state, event, {
        // A call means the provider answered: a retry it was on is over.
        retry: undefined,
        // At a call or between calls, not writing: its next `agent.typing` says it writes.
        status: "thinking",
        work,
        tool: event.tool,
        connector: event.connector ?? null,
        service: event.service ?? null,
        serviceIcon: event.serviceIcon ?? null,
        toolDetail: event.detail ?? null,
        ...(newCall ? { code: event.code ?? null, output: [] } : {}),
        // A new call is the step now: its own words, or none (the call's verb says it).
        ...(newCall ? { step: event.said ? { said: event.said } : undefined } : {}),
      });
    }
    case "agent.plan": {
      if (state.finished[event.runId] || !state.runs[event.runId]) return state;
      return upsert(state, event, { plan: event.plan }, now);
    }
    case "agent.step": {
      if (state.finished[event.runId] || !state.runs[event.runId]) return state;
      return upsert(state, event, { step: { tool: event.tool, ...(event.said ? { said: event.said } : {}) } }, now);
    }
    case "agent.tool.output": {
      if (state.finished[event.runId]) return state;
      const current = state.runs[event.runId];
      if (!current) return state;
      const chunk = { stream: event.stream, text: event.text };
      const output = appendOutput(current.output ?? [], chunk);
      // Into its call (by id, else the last running one).
      const work = [...(current.work ?? [])];
      const target = lastCall(work, (w) => (event.toolUseId ? w.id === event.toolUseId : w.running));
      if (target) work[target.index] = { ...target.call, output: appendOutput(target.call.output, chunk) };
      return { ...state, runs: { ...state.runs, [event.runId]: { ...current, output, work, lastEventAt: now } } };
    }
    case "message.created": {
      const m = event.message;
      // Too big for its event, it comes as its run and thread only (read over HTTP), and ends the run all the same: its
      // block waits for that read (`landing`) instead of going blank.
      const runId = m ? m.agentRunId : event.agentRunId;
      // The sticker or GIF an agent adds after its reply (ADR 0091) ends nothing: its reply already did, and a new
      // "pensando…" stays.
      if (!runId || postedOnTheWay(state, { agentRunId: runId, meta: m?.meta }) || isMediaAfterReply(m?.meta))
        return state;
      const ended = finish(state, runId);
      const next = m ? ended : { ...ended, landing: { ...state.landing, [runId]: true as const } };
      const agentId = m ? (m.author?.type === "agent" ? m.author.id : null) : state.runs[runId]?.agentId;
      const threadId = m ? m.threadId : event.threadId;
      if (!agentId) return next;
      if (threadId) return settleProvisional(next, agentId, threadId);
      // Flat reply (DMs): it answers the latest message, whatever thread we guessed.
      return settleAfterRun(next, { agentId, channelId: event.channelId, threadId: null });
    }
    case "agent.run": {
      // A status update that says canceled works like `run.canceled`.
      if ((event.status as string) === "canceled") return cancel(state, event.runId);
      let s = state;
      if (s.finished[event.runId]) {
        if (event.status !== "running") return state;
        s = reopen(s, event.runId);
      }
      // Waiting (an answer, or its computer to come back) isn't working: the row goes, the avatar rests.
      if ((event.status as string) === "waiting_input") return s.runs[event.runId] ? finish(s, event.runId) : s;
      if (event.status === "done") {
        const settled = settleProvisional(s, event.agentId, event.threadId);
        return settled.runs[event.runId] ? finish(settled, event.runId) : settled;
      }
      // No AI to think with, or its person at their limit: nothing ran, and its card says why.
      if (event.status === "failed" && carded(event.error)) return finish(settleAfterRun(s, event), event.runId);
      // Started, and not writing yet (`agent.typing`): thinking.
      const current = s.runs[event.runId];
      const status: LiveStatus =
        (event.status === "running" || event.status === "queued") && current?.status !== "running"
          ? "thinking"
          : event.status;
      return upsert(s, event, {
        status,
        error: event.error,
        // Its reason in words from the first event that says it failed, never its stored code until `run.finished`.
        ...(event.errorCode ? { errorCode: event.errorCode, errorParams: event.errorParams } : {}),
        ...(event.triggerMessageId ? { triggerMessageId: event.triggerMessageId } : {}),
        ...(event.startedAt ? { startedAt: Date.parse(event.startedAt) } : {}),
        // An event that says when it started opens the row counting from there; a row already open keeps its count.
        ...(event.startedAt && !current ? { workingSince: Date.parse(event.startedAt) } : {}),
      });
    }
    case "agent.thinking": {
      // Announced at post time, before the run exists.
      if (event.runId === null) return expectReply(state, event, now);
      const s = reopen(state, event.runId);
      return upsert(
        s,
        { ...event, runId: event.runId },
        { status: "thinking", ...(event.video ? { mediaAsked: "video" } : event.image ? { mediaAsked: "image" } : {}) },
      );
    }
    case "agent.browser.waiting": {
      if (!state.runs[event.runId]) return state;
      return upsert(state, event, { browserWait: event.wait });
    }
    case "agent.retrying": {
      const r = state.runs[event.runId];
      if (!r || state.finished[event.runId]) return state;
      return upsert(state, event, { retry: nextRetry(r.retry, event.retry, Date.now()) });
    }
    case "agent.typing": {
      // Never reopens a run, as its draft never does: published on its way, one that lands after the run ended would
      // keep it "at work" with nothing left to end it. A run that goes on says so first (`agent.run`, `agent.thinking`).
      if (state.finished[event.runId]) return state;
      return upsert(state, event, { status: "running", retry: undefined }, now);
    }
    case "agent.reasoning": {
      if (state.finished[event.runId]) return state;
      const r = state.runs[event.runId];
      const prev = event.reset ? "" : (r?.reasoning ?? "");
      const combined = prev + event.text;
      const reasoning = combined.length > MAX_LIVE_REASONING ? combined.slice(-MAX_LIVE_REASONING) : combined;
      return upsert(
        state,
        event,
        {
          status: r?.status ?? "thinking",
          retry: undefined,
          reasoning,
        },
        now,
      );
    }
    case "agent.draft": {
      // Never reopens a run: its words come before its message, and one late after it would draw the reply twice.
      if (state.finished[event.runId]) return state;
      const s = state;
      const r = s.runs[event.runId];
      const cards = event.cards?.length
        ? { ...r?.cards, ...Object.fromEntries(event.cards.map((c) => [c.id, c])) }
        : r?.cards;
      return upsert(
        s,
        event,
        {
          status: "running",
          retry: undefined,
          draft: nextDraft(r?.draft, event),
          ...(cards ? { cards } : {}),
        },
        now,
      );
    }
    case "agent.idle": {
      const settled = settleAfterRun(state, event);
      // A failure is reported by run.finished; keep a failed row visible.
      if (settled.runs[event.runId]?.status === "failed") return settled;
      return settled.runs[event.runId] ? finish(settled, event.runId) : settled;
    }
    case "agent.passed":
      // It had nothing to add: its "pensando…" goes at once, and nothing of it comes after.
      return finish(settleAfterRun(state, event), event.runId);
    case "run.finished": {
      const settled = settleAfterRun(state, event);
      if (event.status === "failed" && carded(event.error)) return finish(settled, event.runId);
      if (event.status === "failed") {
        const { error, errorCode, errorParams } = event;
        return upsert(settled, event, { status: "failed", error, errorCode, errorParams }, now);
      }
      // done: the message replaces the row; waiting_approval: the approval card does.
      return settled.runs[event.runId] ? finish(settled, event.runId) : settled;
    }
    case "message.routed": {
      // Agents the router didn't pick won't answer: drop their "pensando…".
      const picked = new Set(event.pickedBy);
      return dropGuesses(state, (r) => guessedFrom(r) === event.messageId && !picked.has(r.agentId));
    }
    case "agent.delta": {
      // From a server that still streams: its words wait for the message, the delta only says the agent writes.
      if (state.finished[event.runId]) return state;
      return upsert(state, event, { status: "running" }, now);
    }
    default:
      return state;
  }
}

function finish(state: StreamsState, runId: string): StreamsState {
  const { [runId]: _done, ...runs } = state.runs;
  return { ...state, runs, finished: { ...state.finished, [runId]: Date.now() } };
}

/**
 * A message its run posts while it goes on working, never its reply: a fast reply (`meta.talker`), its first line
 * before the answer (`meta.ack`, docs/adr/doug-0037), and anything posted
 * while one of its calls runs, since a tool posts inside its call (`invokeWithChip` sends the call's start before the
 * tool runs, on every brain): a card (an agent's proposal, Connect, an event), a DM, a post in another
 * channel. Taken for the run's end, it froze the row with that call still running, and dropped every later event of the
 * run. A pause (an approval, a question) ends the row with its own event.
 */
const postedOnTheWay = (state: StreamsState, m: Pick<Message, "agentRunId" | "meta">) =>
  Boolean(m.meta?.talker) ||
  Boolean(m.meta?.ack) ||
  Boolean(m.agentRunId && state.runs[m.agentRunId]?.work?.some((w) => w.kind === "call" && w.running));

/** No event for this long: the row says "sem notícias há 3 min · Atualizar". */
export const QUIET_AFTER_MS = 3 * 60_000;

/**
 * A live run that went silent (orphaned by a server restart, a lost socket…). One whose last call waits on a person
 * (a command's card, an approval) isn't: nothing happens until they answer, and the answer ends that call.
 */
export const isQuiet = (r: LiveRun, now = Date.now()) =>
  !r.provisional &&
  r.status !== "failed" &&
  lastCall(r.work)?.call.held !== true &&
  now - (r.lastEventAt ?? r.startedAt ?? now) >= QUIET_AFTER_MS;

/** "Atualizar" found the run still active: quiet again for another while. */
export function touchRun(state: StreamsState, runId: string, now = Date.now()): StreamsState {
  const r = state.runs[runId];
  return r ? { ...state, runs: { ...state.runs, [runId]: { ...r, lastEventAt: now } } } : state;
}

const ACTIVE: ReadonlySet<string> = new Set(["queued", "running", "waiting_approval"]);
export const isActiveStatus = (status: string) => ACTIVE.has(status);

/**
 * The server's list of active runs in a channel is the truth: live rows it
 * doesn't know are dropped (a failed row stays until seen), and active runs
 * we never heard of get a "pensando…" row.
 *
 * "Thinking for …" (`workingSince`) never goes back for a row already here: the server's `startedAt` is the run's
 * first start, minutes before the work it is doing now when it posted or waited on the way, so taking it made the
 * count jump on every return to the conversation. A row keeps its own count, unless the server says the work began
 * well after it (`WORK_MISSED_MS`) and nothing was heard from the run since then: a new stretch began while this
 * device wasn't listening (a conversation is listened to only while it is open). A row made here counts
 * from the server's length of the work (`workingMs`), turned into this device's clock at the middle of the read.
 */
export function reconcileRuns(
  state: StreamsState,
  channelId: string,
  active: ActiveRun[],
  now = Date.now(),
  askedAt = now,
): StreamsState {
  // One snapshot per list. Copy each record on its first write, even if hundreds of runs changed.
  let { runs, finished } = state;
  function rows() {
    if (runs === state.runs) runs = { ...runs };
    return runs;
  }
  function stops() {
    if (finished === state.finished) finished = { ...finished };
    return finished;
  }
  function close(id: string) {
    delete rows()[id];
    stops()[id] = now;
  }

  const listed = active.filter((a) => a.channelId === channelId && !a.background && isActiveStatus(a.status));
  const known = new Set(listed.map((a) => a.runId));
  const guesses = new Map<string, LiveRun[]>();
  const failed = new Map<string, LiveRun[]>();
  for (const r of runsInChannel(state, channelId)) {
    if (r.provisional || r.status === "failed") {
      addToGroup(r.provisional ? guesses : failed, r.agentId, r);
    } else if (!known.has(r.runId) && (r.lastEventAt ?? 0) <= askedAt) close(r.runId);
  }
  for (const a of listed) {
    const { runId, agentId, threadId } = a;
    const stopped = finished[runId];
    if (stopped) {
      if (stopped >= askedAt || a.status === "waiting_approval") continue;
      delete stops()[runId];
    }
    const current = runs[runId];
    if (!current && a.status === "waiting_approval") continue;
    const startedAt = a.startedAt ? Date.parse(a.startedAt) : undefined;
    const served =
      typeof a.workingMs === "number" ? Math.round((askedAt + now) / 2) - Math.max(0, a.workingMs) : undefined;
    let next: LiveRun;
    if (current) {
      // A server start never rewinds the local count. Only a stretch missed while offline can replace it.
      const mine = workingSinceOf(current);
      const missed =
        served !== undefined &&
        (mine === undefined || (served - mine > WORK_MISSED_MS && (current.lastEventAt ?? 0) < served));
      const workingSince = missed ? served : mine;
      const heartbeat = a.heartbeatAt ? Date.parse(a.heartbeatAt) : 0;
      next = { ...current };
      if (startedAt) next.startedAt = startedAt;
      if (workingSince !== undefined) next.workingSince = workingSince;
      if (heartbeat > (current.lastEventAt ?? 0)) next.lastEventAt = heartbeat;
    } else {
      // Like a live start, take over its provisional anchor and dismiss this agent's earlier failures.
      const pending = threadId
        ? runs[provisionalId(agentId, threadId)]
        : guesses.get(agentId)?.find((g) => runs[g.runId]);
      if (pending) {
        if (threadId) delete rows()[pending.runId];
        else {
          for (const g of guesses.get(agentId) ?? []) delete rows()[g.runId];
          guesses.delete(agentId);
        }
      }
      for (const r of failed.get(agentId) ?? []) close(r.runId);
      failed.delete(agentId);
      next = {
        runId,
        agentId,
        threadId,
        channelId,
        status: "thinking",
        startedAt: startedAt ?? now,
        workingSince: served ?? startedAt ?? now,
        lastEventAt: now,
      };
      if (pending) next.triggerMessageId = guessedFrom(pending);
    }
    if (!next.work?.length && a.work?.length) next.work = liveWorkOf(a.work);
    if (!next.plan?.length && a.plan?.length) next.plan = a.plan;
    if (a.triggerMessageId) next.triggerMessageId = a.triggerMessageId;
    if (a.replyInThread !== undefined) next.replyInThread = a.replyInThread;
    rows()[runId] = next;
  }
  return runs === state.runs && finished === state.finished ? state : { ...state, runs, finished };
}

/** A run's calls as the server listed them, as the live events would have built them (`ActiveRun.work`). */
const liveWorkOf = (calls: NonNullable<ActiveRun["work"]>): LiveWork[] =>
  calls.map((c) => ({
    kind: "call" as const,
    id: c.id,
    tool: c.tool,
    connector: c.connector,
    ...(c.service !== undefined ? { service: c.service } : {}),
    ...(c.serviceIcon !== undefined ? { serviceIcon: c.serviceIcon } : {}),
    detail: c.detail,
    code: null,
    output: [],
    running: c.running,
    since: c.since,
    ...(c.failed ? { failed: true } : {}),
    ...(c.result ? { result: c.result } : {}),
    ...(c.outcome ? { outcome: c.outcome } : {}),
  }));

/** Forget a failed run after the person has seen it. */
export function dismissRun(state: StreamsState, runId: string): StreamsState {
  return finish(state, runId);
}

/**
 * Shown in the channel itself, not in a thread: a run asked there (it answers
 * there: its events carry no thread), or a "pensando…" the app guessed
 * for a message sent there (`topLevelIds`: the channel's own messages).
 */
export const inMainTimeline = (
  r: { threadId: string | null; provisional?: boolean; triggerMessageId?: string | null },
  topLevelIds: ReadonlySet<string>,
) => r.threadId === null || Boolean(r.provisional && topLevelIds.has(r.triggerMessageId ?? r.threadId));

/**
 * A run that says "Ada está respondendo na thread" under the message of the main timeline that asked it (ADR 0214),
 * `threadId` being that message, until the thread has a reply. Not the app's own guess: that one shows in the channel.
 */
export const repliesUnder = (r: LiveRun, messageId: string) =>
  r.threadId === messageId && r.replyInThread !== false && !r.provisional && r.status !== "failed";

/** One entry per agent under the root it answers, in order of first appearance. */
export function replyingUnder(
  runs: readonly LiveRun[],
  topLevelIds?: ReadonlySet<string>,
  lined?: { has: (threadId: string) => boolean },
  visible?: (run: LiveRun) => boolean,
): Map<string, string[]> {
  const groups = new Map<string, Set<string>>();
  for (const r of runs) {
    const id = r.threadId;
    if (
      !id ||
      !repliesUnder(r, id) ||
      (topLevelIds && !topLevelIds.has(id)) ||
      lined?.has(id) ||
      (visible && !visible(r))
    )
      continue;
    const agents = groups.get(id);
    if (agents) agents.add(r.agentId);
    else groups.set(id, new Set([r.agentId]));
  }
  const out = new Map<string, string[]>();
  for (const [id, agents] of groups) out.set(id, [...agents]);
  return out;
}

type RepliesByRoot = ReadonlyMap<string, readonly string[]>;

/** Preserve each unchanged row, and the list's extraData on tool steps or unrelated updates. */
export function keepReplies(previous: RepliesByRoot, next: RepliesByRoot): RepliesByRoot {
  if (previous === next) return previous;
  let changed = previous.size !== next.size;
  const kept = new Map<string, readonly string[]>();
  for (const [id, ids] of next) {
    const old = previous.get(id);
    if (old && old.length === ids.length && ids.every((agent, i) => old[i] === agent)) kept.set(id, old);
    else {
      changed = true;
      kept.set(id, ids);
    }
  }
  return changed ? kept : previous;
}

// Reducers replace the runs record on writes. All the rows and avatars reading
// the same snapshot share each index, built only if that dimension is queried.
function groupedRuns(key: "agentId" | "channelId") {
  const indexes = new WeakMap<StreamsState["runs"], Map<string, LiveRun[]>>();
  const none: readonly LiveRun[] = [];
  return ({ runs }: StreamsState, id: string): readonly LiveRun[] => {
    let groups = indexes.get(runs);
    if (!groups) {
      groups = groupBy(Object.values(runs), (run) => run[key]);
      indexes.set(runs, groups);
    }
    return groups.get(id) ?? none;
  };
}

const agentRuns = groupedRuns("agentId");
const channelRuns = groupedRuns("channelId");

export interface ThreadActivity {
  readonly workers: ReadonlyMap<string, string>;
  readonly replying: RepliesByRoot;
}

// Channel arrays are private snapshots. The panel and all rows share the same index.
// A provisional run can light a worker's orbit but never announces a reply.
const activity = new WeakMap<readonly LiveRun[], ThreadActivity>();
export function threadActivityIn(state: StreamsState, channelId: string): ThreadActivity {
  const runs = channelRuns(state, channelId);
  let index = activity.get(runs);
  if (!index) {
    const workers = new Map<string, string>();
    for (const run of runs) {
      if (run.threadId && run.status !== "failed" && !workers.has(run.threadId)) workers.set(run.threadId, run.agentId);
    }
    // Established thread lines and the panel only ask for workers.
    let replying: RepliesByRoot | undefined;
    index = {
      workers,
      get replying() {
        replying ??= replyingUnder(runs);
        return replying;
      },
    };
    activity.set(runs, index);
  }
  return index;
}

// A reconciliation often reads only its own channel once before replacing the
// snapshot. Defer building all the other lists until there is another reader.
const channelRead = new WeakSet<StreamsState["runs"]>();

/** Runs to show in a channel, oldest first. Return a fresh list for callers that sort it. */
export function runsInChannel(state: StreamsState, channelId: string) {
  if (channelRead.has(state.runs)) return channelRuns(state, channelId).slice();
  channelRead.add(state.runs);
  return Object.values(state.runs).filter((r) => r.channelId === channelId);
}

/**
 * A channel's runs that aren't over: a failed one stays in memory for its card in the conversation, and anything that
 * says "working" (the DM's pane, a task, "Parar") reads this instead of `runsInChannel`.
 */
export const runsAtWork = (state: StreamsState, channelId: string) =>
  runsInChannel(state, channelId).filter((r) => r.status !== "failed");

/** Agents currently executing anywhere we listen to (sidebar ring). */
export const runningAgents = (state: StreamsState) =>
  new Set(
    Object.values(state.runs)
      .filter((r) => agentStateOfRun(r) !== "idle")
      .map((r) => r.agentId),
  );

/** Provisional rows older than `maxAgeMs` (no server event since): their message ids, to resync. */
export function staleProvisional(state: StreamsState, now: number, maxAgeMs: number) {
  return Object.values(state.runs).filter((r) => r.provisional && now - (r.since ?? now) >= maxAgeMs);
}

/**
 * The optimistic message got its server id: its "pensando…" rows move there. The server's run can be
 * faster than the POST answer (the run starts with the insert); then the real run already shows and the
 * guess just goes, or the conversation would show the agent twice.
 */
export function retargetProvisional(
  state: StreamsState,
  fromId: string,
  toId: string,
  picked?: ReadonlySet<string>,
): StreamsState {
  // Avoid rebuilding every live row when the message had no guessed replies.
  if (fromId === toId || !Object.values(state.runs).some((r) => r.provisional && guessedFrom(r) === fromId))
    return state;
  const runs: Record<string, LiveRun> = {};
  for (const [id, r] of Object.entries(state.runs)) {
    if (!(r.provisional && guessedFrom(r) === fromId)) {
      runs[id] = r;
      continue;
    }
    // A routing event can arrive before the send response, while this row still has its local id.
    if (picked && !picked.has(r.agentId)) continue;
    if (r.threadId !== fromId) {
      runs[id] = { ...r, triggerMessageId: toId };
      continue;
    }
    const answered = agentRuns(state, r.agentId).some(
      (o) =>
        !o.provisional &&
        o.channelId === r.channelId &&
        (o.triggerMessageId === toId ||
          o.threadId === toId ||
          (!o.threadId &&
            !o.triggerMessageId &&
            agentStateOfRun(o) !== "idle" &&
            (o.startedAt ?? 0) >= (r.since ?? 0) - 2000)),
    );
    if (answered) continue;
    const moved = { ...r, threadId: toId, runId: provisionalId(r.agentId, toId) };
    runs[moved.runId] = moved;
  }
  return { ...state, runs };
}

/**
 * The living avatar of one run: writing (`running`, its words on their way) → writing; queued/thinking → thinking;
 * else idle. Waiting (an approval, an answer, or its computer to come back) is not working: idle.
 */
export function agentStateOfRun(r: LiveRun): "idle" | "thinking" | "writing" {
  if (r.status === "running") return "writing";
  if (r.status === "queued" || r.status === "thinking") return "thinking";
  return "idle";
}

/** First active run in snapshot order, even when a later run is already writing. */
export const firstWorkingRun = (state: StreamsState, agentId: string) =>
  agentRuns(state, agentId).find((r) => agentStateOfRun(r) !== "idle");

export const agentWorkingIn = (state: StreamsState, agentId: string) =>
  firstWorkingRun(state, agentId)?.channelId ?? null;

/** An agent's state across its live runs (optionally in one channel): writing beats thinking beats idle. */
export function agentStateIn(
  state: StreamsState,
  agentId: string,
  channelId?: string,
): "idle" | "thinking" | "writing" {
  let best: "idle" | "thinking" | "writing" = "idle";
  for (const r of agentRuns(state, agentId)) {
    if (channelId && r.channelId !== channelId) continue;
    const s = agentStateOfRun(r);
    if (s === "writing") return "writing";
    if (s === "thinking") best = "thinking";
  }
  return best;
}

/**
 * What a run's face says, in the avatar kit's words (docs/adr/doug-0083-bot-alive.md): `pedindo` while it waits on a
 * person (an approval, or a call held for a decision), `trabalhando` while a call runs, its computer takes a step or
 * its words arrive, `pensando` while it thinks (before its first call, and between calls: the run's own `thinking`),
 * else null (not at work). The working line under the reply says the same ("Pensando", "Escrevendo").
 */
export type RunBotState = "pensando" | "trabalhando" | "pedindo";

function lastCall(work?: readonly LiveWork[], accept?: (call: Extract<LiveWork, { kind: "call" }>) => boolean) {
  if (!work) return;
  for (let index = work.length - 1; index >= 0; index--) {
    const call = work[index];
    if (call?.kind === "call" && (!accept || accept(call))) return { index, call };
  }
}

export function botStateOfRun(r: LiveRun): RunBotState | null {
  if (r.status === "waiting_approval") return "pedindo";
  if (r.status !== "running" && r.status !== "queued" && r.status !== "thinking") return null;
  const last = lastCall(r.work)?.call;
  if (last?.held) return "pedindo";
  // A call can run before the run says it writes (`agent.tool` keeps `thinking`).
  if (last?.running) return "trabalhando";
  if (r.step?.tool) return "trabalhando";
  // Running with no call: its words are on their way (`agent.typing`, `agent.draft`), the line says "escrevendo".
  // Thinking (before a call, or between calls) keeps `thinking` until then.
  return r.status === "running" ? "trabalhando" : "pensando";
}

const BOT_RANK: Record<RunBotState, number> = { pensando: 1, trabalhando: 2, pedindo: 3 };

export function strongerBotState(previous: RunBotState | undefined | null, next: RunBotState): RunBotState {
  return previous && BOT_RANK[previous] >= BOT_RANK[next] ? previous : next;
}

/** An agent's face across its live runs (optionally in one channel): asking beats working beats thinking. */
export function botStateIn(state: StreamsState, agentId: string, channelId?: string): RunBotState | null {
  let best: RunBotState | null = null;
  for (const r of agentRuns(state, agentId)) {
    if (channelId && r.channelId !== channelId) continue;
    const s = botStateOfRun(r);
    if (s) best = strongerBotState(best, s);
  }
  return best;
}
