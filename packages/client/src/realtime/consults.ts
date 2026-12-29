import type { ChannelEvent, ConsultationStatus, OpenConsult } from "../api/types";
import { isMediaAfterReply } from "../lib/media";
import { registerRealtimeSeedHooks } from "./seed-hooks";

/**
 * An agent asking another agent, live (`agent.consulting` → `agent.consulted`):
 * the working line says "Dev está perguntando ao Infra… 0:12", then "Infra
 * respondeu. Dev está escrevendo…". Kept apart from the runs: `ask_agent` never
 * waits, so the asking turn says what it asked and ends while the question is
 * still out; the line stays until the answer (or the server says it's gone:
 * `reconcileConsults`, on load and reconnect). Work handed off (`tell_agent`, `kind` `note`) takes the line the same
 * way, for as long as the other agent is on it (ADR 0095 addendum of 2026-11-13).
 */
export type LiveConsultStatus = "asking" | ConsultationStatus;

export interface LiveConsult {
  runId: string;
  /** Consultation id when supplied by the server, allowing parallel live delegations per run. */
  consultationId?: string;
  /** The agent that asked. */
  agentId: string;
  /** The agent it asked. */
  consultedAgentId: string;
  channelId: string;
  threadId: string | null;
  /** A question, or work handed off (none: a question). */
  kind?: "question" | "note";
  status: LiveConsultStatus;
  /** When the question went out (the line's clock). */
  since: number;
  /** When the status last changed (old entries are hidden if an event was missed). */
  at: number;
  /**
   * A person wrote while the asking run waited for this answer, and the run stopped waiting to read it
   * (`agent.run.wait_message`, `woke`): while that run works, the line says its work, not the question.
   */
  woke?: boolean;
}

/** Keyed per active handoff (supports parallel delegations from the same `runId`). */
export type ConsultsState = Record<string, LiveConsult>;

type Identity = Pick<LiveConsult, "runId" | "channelId" | "consultedAgentId" | "consultationId">;
const sameQuestion = (a: Identity, b: Identity) =>
  a.runId === b.runId &&
  a.channelId === b.channelId &&
  a.consultedAgentId === b.consultedAgentId &&
  (!a.consultationId || !b.consultationId || a.consultationId === b.consultationId);

function findKey(state: ConsultsState, q: Identity) {
  const { runId, consultationId, consultedAgentId } = q;
  // The first question still uses the run key. An older client or server can have a row without an id.
  const sibling = consultationId ? `id:${consultationId}` : `${runId}:${consultedAgentId}`;
  if (Object.hasOwn(state, sibling) && state[sibling] && sameQuestion(state[sibling], q)) return sibling;
  if (Object.hasOwn(state, runId) && state[runId] && sameQuestion(state[runId], q)) return runId;
  if (!consultationId) {
    for (const key of Object.keys(state)) if (state[key] && sameQuestion(state[key], q)) return key;
  } else {
    const legacy = `${runId}:${consultedAgentId}`;
    if (state[legacy] && sameQuestion(state[legacy], q)) return legacy;
  }
  return !Object.hasOwn(state, runId) ? runId : sibling;
}

/**
 * A question still "out" this long since the last word of it missed its event: the server gives a question more
 * time every 15 min while its colleague is at it, and says so (`agent.consultation`).
 */
export const CONSULT_ASKING_MAX_MS = 20 * 60_000;
/** "Infra respondeu. Dev está escrevendo…" until the first words; gone if nothing came for this long. */
export const CONSULT_BACK_MAX_MS = 3 * 60_000;

// A returned consultation goes when its run moves on or another turn of the same agent writes the reply.
// Streaming deltas usually change nothing. Clone the snapshot at most once, even when many siblings finish.
function dropBack(state: ConsultsState, runId: string, agentId?: unknown, channelId?: unknown) {
  let next = state;
  for (const key in state) {
    const c = state[key];
    if (!c || c.status === "asking" || (c.runId !== runId && !(c.agentId === agentId && c.channelId === channelId)))
      continue;
    if (next === state) next = { ...state };
    delete next[key];
  }
  return next;
}

export function applyConsultEvent(
  state: ConsultsState,
  event: ChannelEvent | { type: string },
  now = Date.now(),
): ConsultsState {
  // Some run events (`agent.tool`, `run.canceled`) live outside `ChannelEvent`: read them loosely.
  const e = event as unknown as {
    type: string;
    runId?: unknown;
    consultationId?: unknown;
    status?: unknown;
    tool?: unknown;
    agentId?: unknown;
    channelId?: unknown;
  };
  switch (e.type) {
    case "agent.consulting":
    case "agent.consulted": {
      const ev = event as Extract<ChannelEvent, { type: "agent.consulting" | "agent.consulted" }>;
      const key = findKey(state, ev);
      const before = Object.hasOwn(state, key) ? state[key] : undefined;
      const asking = ev.type === "agent.consulting";
      // Retransmission of an identified question can't rewind an answer or start its clock again.
      const replay = asking && ev.consultationId && before?.consultationId === ev.consultationId;
      if (replay && before.status !== "asking") return state;
      const consultationId = ev.consultationId ?? (!asking ? before?.consultationId : undefined);
      return {
        ...state,
        [key]: {
          runId: ev.runId,
          ...(consultationId ? { consultationId } : {}),
          agentId: ev.agentId,
          consultedAgentId: ev.consultedAgentId,
          channelId: ev.channelId,
          threadId: ev.threadId,
          kind: ev.kind ?? (asking && !replay ? "question" : (before?.kind ?? "question")),
          status: asking ? "asking" : ev.status,
          since: asking && !replay ? now : (before?.since ?? now),
          at: now,
          ...(replay && before.woke ? { woke: true } : {}),
        },
      };
    }
    // Still out, and its colleague still at it: the line stays.
    case "agent.consultation":
    case "agent.run.wait_message": {
      if (typeof e.runId !== "string") return state;
      const wake = e.type === "agent.run.wait_message";
      if (wake && (event as { outcome?: unknown }).outcome !== "woke") return state;
      let next = state;
      for (const key in state) {
        const c = state[key];
        if (!c || c.runId !== e.runId || c.status !== "asking") continue;
        if (wake ? c.woke : c.consultationId && e.consultationId && c.consultationId !== e.consultationId) continue;
        if (next === state) next = { ...state };
        next[key] = wake ? { ...c, woke: true } : { ...c, at: now };
      }
      return next;
    }
    case "message.created": {
      const ev = event as Extract<ChannelEvent, { type: "message.created" }>;
      const { message } = ev;
      const runId = message?.agentRunId ?? ev.agentRunId;
      // An agent's sticker after its reply (ADR 0091) is no answer: what its run still asks stays out.
      if (!runId || isMediaAfterReply(message?.meta)) return state;
      // "I asked; I'll tell you when the answer comes": the question is still out.
      return dropBack(state, runId, message?.author.type === "agent" ? message.author.id : undefined, ev.channelId);
    }
    // It writes its reply now: the line says that instead.
    case "agent.delta":
    case "agent.typing":
      return typeof e.runId === "string" ? dropBack(state, e.runId, e.agentId, e.channelId) : state;
    case "agent.tool":
      // Another tool after the answer: the line says that tool now.
      return typeof e.runId === "string" && e.tool && e.tool !== "ask_agent"
        ? dropBack(state, e.runId, e.agentId, e.channelId)
        : state;
    // The asking turn ended (or paused): a question still out stays on the line until its answer
    // (`agent.consulted`), which wakes the agent even after its turn ended.
    case "run.canceled":
      return typeof e.runId === "string" ? dropBack(state, e.runId) : state;
    case "agent.run":
    case "run.finished": {
      if (typeof e.runId !== "string") return state;
      if (["failed", "done", "canceled", "waiting_input", "waiting_approval"].includes(String(e.status)))
        return dropBack(state, e.runId);
      return state;
    }
    default:
      return state;
  }
}

/**
 * The server's questions still out in a channel (`GET …/active-runs`, on load and reconnect): they
 * show (after a reload too, with their real clock), and an "asking" line the server no longer has
 * (answered while we weren't listening) goes. Lines heard after the request went out stay
 * (`askedAt`): the server's answer may predate them.
 */
export function reconcileConsults(
  state: ConsultsState,
  channelId: string,
  open: OpenConsult[],
  askedAt: number,
  now = Date.now(),
): ConsultsState {
  const out: ConsultsState = Object.assign(Object.create(null), state);
  const keep = new Set<string>();
  for (const o of open) {
    if (o.channelId !== channelId) continue;
    const key = findKey(out, o);
    keep.add(key);
    const known = Object.hasOwn(out, key) ? out[key] : undefined;
    if (known && known.status !== "asking") continue;
    const consultationId = o.consultationId ?? known?.consultationId;
    const since = Date.parse(o.since);
    out[key] = {
      runId: o.runId,
      ...(consultationId ? { consultationId } : {}),
      agentId: o.agentId,
      consultedAgentId: o.consultedAgentId,
      channelId: o.channelId,
      threadId: o.threadId,
      kind: o.kind ?? "question",
      status: "asking",
      since: Number.isNaN(since) ? (known?.since ?? now) : since,
      at: now,
      ...(known?.woke ? { woke: true } : {}),
    };
  }
  for (const key in state) {
    const c = state[key];
    if (c && c.channelId === channelId && c.status === "asking" && c.at < askedAt && !keep.has(key)) delete out[key];
  }
  return out;
}

/**
 * Questions still out, as the server last said (`agents.activeRuns` publishes them): each live view
 * seeds its line from here with `reconcileConsults`.
 */
type ConsultSeed = (channelId: string, open: OpenConsult[], askedAt: number) => void;
const seeds = new Set<ConsultSeed>();
export const consultSeeds = {
  publish(channelId: string, open: OpenConsult[], askedAt: number) {
    for (const fn of seeds) fn(channelId, open, askedAt);
  },
  subscribe(fn: ConsultSeed) {
    seeds.add(fn);
    return () => {
      seeds.delete(fn);
    };
  },
};

registerRealtimeSeedHooks({
  publishConsults: (channelId, open, askedAt) => consultSeeds.publish(channelId, open, askedAt),
});

/** The consultations to show in a channel now, oldest first (stale ones left out). */
export function consultsIn(state: ConsultsState, channelId: string, now = Date.now()): LiveConsult[] {
  return Object.values(state)
    .filter(
      (c) =>
        c.channelId === channelId && now - c.at < (c.status === "asking" ? CONSULT_ASKING_MAX_MS : CONSULT_BACK_MAX_MS),
    )
    .sort((a, b) => a.since - b.since);
}

/** "0:41", "15:00": the clock next to a question that is out. */
export function elapsedClock(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
