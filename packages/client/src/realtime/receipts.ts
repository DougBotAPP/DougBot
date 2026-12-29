import { addToGroup, groupBy } from "@dougbot/ui/groups";
import type { TFunction } from "i18next";
import type { ChannelEvent, ConnectIntent, DecidedBy, Message, MessageReceipts } from "../api/types";
import type { AgentUnavailableEvent } from "../lib/audience";
import { PLATFORM_CAP } from "../lib/limits";
import { isMediaAfterReply } from "../lib/media";
import { NO_AI } from "../lib/no-ai";
import { usageWhen } from "../lib/plan-usage";
import type { SteerPhase, SteerState } from "./steer";
import {
  applyChannelEvent,
  dismissRun,
  expectReply,
  guessedFrom,
  type LiveRun,
  provisionalId,
  type RunSteeredEvent,
  type StreamsState,
  staleProvisional,
} from "./streams";

/**
 * Agent receipts under a person's message, or an agent's that mentions agents (ADR 0089: whom it handed work to, and
 * who it only mentioned): who saw it and who is answering.
 * Built from `message.receipts` (list API) and live events: the expected
 * `message.routed` / `message.claimed` / `message.handled`, plus the run
 * events. Run events land on the messages that run answers (its trigger, and
 * messages steered into it), known from `message.routed` / `message.claimed`
 * / the list receipts; only an unknown run falls back to the event's `threadId`.
 */
/**
 * `outage`: its run is parked because its AI provider is down, and retries by itself. `queued`: in line for room on
 * its computer; `away`: waiting for its computer to come back. `plan` / `budget`: waiting for its plan's limit or its
 * budget to renew. `asking`: it asked the person something. `passed`: its run ended without answering (it passed and
 * posted nothing, or was canceled before it started); `canceled`: a person stopped it once it had started.
 */
// Earlier phases win the summary. "line" waits for work, without asking the person.
const PRIORITY = [
  "failed",
  "outage",
  "away",
  "queued",
  "plan",
  "budget",
  "line",
  "asking",
  "waiting",
  "claimed",
  "picked",
  "handled",
  "canceled",
  "passed",
] as const;
export type ReceiptPhase = (typeof PRIORITY)[number] | "seen" | "no_ai";

/** An `outage` that is a spent quota (docs/adr/doug-0122), with when it renews if the provider said. */
export interface QuotaWait {
  until?: string;
}

/**
 * That wait in words, never "the provider is down": the line under a message (with the agents it names), or without
 * them an agent's phase in the receipt's list. A renewal already past says no time.
 */
export function quotaText(
  t: TFunction,
  locale: string,
  quota: QuotaWait,
  agents?: { count: number; names: string },
  now = Date.now(),
): string {
  const ahead = quota.until && Date.parse(quota.until) > now ? quota.until : null;
  const when = ahead ? usageWhen(t, locale, ahead, new Date(now)) : "";
  if (!agents) return when ? t("receipts.status.quotaUntil", { when }) : t("receipts.status.quota");
  return when ? t("receipts.quotaUntil", { ...agents, when }) : t("receipts.quota", { ...agents });
}

export interface MessageReceipt {
  /** The router decided (so "nobody picked it" is final). */
  routed: boolean;
  /** Something came from the server (event or list receipts). False = only the client's guess after a mention. */
  confirmed?: boolean;
  /** Agent id → phase, in the order they appeared. */
  agents: [agentId: string, phase: ReceiptPhase][];
  /** Runs answering this message (its own, the task it was steered into, the run its answer resumed). */
  runs?: string[];
  /** Agent id → the run its receipt follows: the latest heard of ("Responder agora" starts a new one). */
  runOf?: Record<string, string>;
  /** Agents the message mentions: they answer unless the server says they can't (`blocked`). */
  mentioned?: string[];
  /** Mentioned agents that won't answer (they don't reply to this person). */
  blocked?: string[];
  /**
   * Mentioned agents the message only references (part of the request to another agent, or an agent's mention the
   * judge read as no hand-off): no answer expected.
   */
  referenced?: string[];
  /** An agent's message: nobody answering it is no news (it waits for nobody). */
  byAgent?: true;
  /** Routed to nobody: the organization has no AI connected (with the Connect step the message asked for). */
  noAi?: { intent?: ConnectIntent; provider?: string };
  /** Routed to nobody: the workspace used up its platform AI for the month, so only @mentions start agents. */
  platformCap?: true;
  /** Who picked the agents (ADR 0074). */
  decidedBy?: DecidedBy;
  /** Nobody could read it (no Jev, small model, plan or rule): only a mention reaches an agent. */
  mentionNeeded?: true;
  /** The author's own plan is picking who answers, until the decision. */
  picking?: true;
  /** Agent id → the spent quota its `outage` waits on; absent for a provider that is down. */
  quota?: Record<string, QuotaWait>;
  /** Agent id → why its run failed, as a run's error is worded (`runErrorText`). */
  failures?: Record<string, { code: string; params?: Record<string, string> }>;
  /** The list receipts last seeded: the same read seeded again changes nothing. */
  server?: MessageReceipts;
}

const MENTION_NEEDED = "mention_needed";

export type ReceiptsState = Record<string, MessageReceipt>;

type Handling = Partial<MessageReceipts["handled"][number]>;

function phaseOf({ status, reason, outage, computer, passed, usage }: Handling): ReceiptPhase {
  if (reason === NO_AI) return "no_ai";
  if (passed) return "passed";
  switch (status) {
    case "waiting_input":
      return outage ? "outage" : (computer ?? usage ?? "asking");
    case "waiting_approval":
      return "waiting";
    case "running":
      return "claimed";
    case "queued":
      return "picked";
    case "failed":
    case "canceled":
      return status;
    default:
      return "handled";
  }
}

const ACTED: ReadonlySet<ReceiptPhase> = new Set(["handled", "passed", "canceled", "failed", "no_ai"]);
const rank = (p: ReceiptPhase) => (p === "seen" ? 0 : p === "picked" ? 1 : ACTED.has(p) ? 3 : 2);

const runIndexCache = new WeakMap<ReceiptsState, Map<string, string[]>>();

function messageIdsForRun(state: ReceiptsState, runId: string): string[] {
  let index = runIndexCache.get(state);
  if (!index) {
    index = new Map();
    for (const id in state) {
      for (const run of state[id]?.runs ?? []) {
        addToGroup(index, run, id);
      }
    }
    runIndexCache.set(state, index);
  }
  return index.get(runId) ?? [];
}

/** One copy per page or event, only on the first change. Phase changes can share the run index. */
function patch<T extends string | Message>(
  state: ReceiptsState,
  items: readonly T[],
  change: (base: MessageReceipt | undefined, item: T) => MessageReceipt | undefined,
) {
  let next = state;
  let index = runIndexCache.get(state);
  for (const item of items) {
    const id = typeof item === "string" ? item : item.id;
    const base = next[id];
    const updated = change(base, item);
    if (!updated || updated === base) continue;
    if (next === state) next = { ...state };
    next[id] = updated;
    if (base?.runs !== updated.runs) index = undefined;
  }
  if (index && next !== state) runIndexCache.set(next, index);
  return next;
}

const empty = (): MessageReceipt => ({ routed: false, agents: [] });

/** A late lower phase cannot undo an answer. Only a new run or an explicit transition can restart it. */
function setAgent(
  base: MessageReceipt,
  id: string,
  phase: ReceiptPhase,
  force = false,
  detail?: Handling,
  confirmed = true,
): MessageReceipt {
  const at = base.agents.findIndex(([a]) => a === id);
  const prior = base.agents[at]?.[1];
  confirmed ||= !!base.confirmed;
  if (prior && !force && rank(phase) < rank(prior))
    return confirmed === !!base.confirmed ? base : { ...base, confirmed };
  const quota = phase === "outage" ? detail?.quota : undefined;
  const old = base.quota?.[id];
  const quotaChanged = quota ? !old || old.until !== quota.until : !!old;
  const failed = phase === "failed" ? detail?.errorCode : undefined;
  const clearFailure = base.failures?.[id] && (phase !== "failed" || force);
  if (phase === prior && confirmed === !!base.confirmed && !quotaChanged && !failed && !clearFailure) return base;
  const next = { ...base, confirmed };
  if (prior !== phase) {
    next.agents = base.agents.slice();
    next.agents[at < 0 ? next.agents.length : at] = [id, phase];
  }
  if (quotaChanged) {
    next.quota = { ...base.quota };
    if (quota) next.quota[id] = quota;
    else delete next.quota[id];
  }
  if (failed || clearFailure) {
    next.failures = { ...base.failures };
    if (failed) next.failures[id] = { code: failed, ...(detail?.errorParams ? { params: detail.errorParams } : {}) };
    else delete next.failures[id];
  }
  return next;
}

/** Keep earlier run ids so a delayed event can be recognized after a retry. */
function linkRun(base: MessageReceipt, runId?: string, agentId?: string): MessageReceipt {
  if (!runId) return base;
  const runs = base.runs?.includes(runId) ? base.runs : [...(base.runs ?? []), runId];
  const runOf = agentId && base.runOf?.[agentId] !== runId ? { ...base.runOf, [agentId]: runId } : base.runOf;
  if (runs === base.runs && runOf === base.runOf) return base;
  return { ...base, runs, ...(runOf ? { runOf } : {}) };
}

function superseded(base: MessageReceipt, agentId: string, runId?: string) {
  const follows = base.runOf?.[agentId];
  return runId && follows && follows !== runId && base.runs?.includes(runId);
}

function setForRun(
  state: ReceiptsState,
  runId: string | null | undefined,
  threadId: string | null | undefined,
  agentId: string,
  phase: ReceiptPhase,
  force = false,
  detail?: Handling,
) {
  const targets = runId ? messageIdsForRun(state, runId) : [];
  const ids = targets.length ? targets : threadId ? [threadId] : [];
  return patch(state, ids, (base = empty()) => {
    const follows = base.runOf?.[agentId];
    return runId && follows && runId !== follows ? base : setAgent(base, agentId, phase, force, detail);
  });
}

/** A routing decision replaces guesses, never an agent's actual work. Keep first appearance order. */
function routedAgents(seen: string[], picked: string[], prior?: MessageReceipt["agents"]) {
  const phases = new Map<string, ReceiptPhase>();
  if (prior) for (const [id, p] of prior) phases.set(id, p === "picked" ? "seen" : p);
  for (const id of seen) if (!phases.has(id)) phases.set(id, "seen");
  for (const id of picked) if ((phases.get(id) ?? "seen") === "seen") phases.set(id, "picked");
  return [...phases];
}

function fromMessage(existing: MessageReceipt | undefined, message: Message, fresh: boolean) {
  const mentioned = message.mentionedAgentIds ?? [];
  const byAgent = message.author?.type === "agent";
  if (message.author?.type !== "person" && !(byAgent && mentioned.length)) return existing;
  const r = message.receipts;
  const meta = message.meta?.referencedAgentIds;
  const referenced = r?.referenced ?? (Array.isArray(meta) ? meta : []);
  const withMentions = (current: MessageReceipt) => {
    if (
      !mentioned.length ||
      (current.mentioned && (!referenced.length || current.referenced) && (!byAgent || current.byAgent))
    )
      return current;
    return {
      ...current,
      mentioned: current.mentioned ?? mentioned,
      ...(referenced.length && !current.referenced ? { referenced } : {}),
      ...(byAgent ? { byAgent: true as const } : {}),
    };
  };
  if (existing && (!r || existing.server === r)) return withMentions(existing);
  if (!r) {
    if (!mentioned.length) return existing;
    const refs = new Set(referenced);
    return withMentions({
      routed: false,
      confirmed: false,
      agents: [...new Set(mentioned)].map((id) => [id, byAgent || refs.has(id) ? "seen" : "picked"]),
    });
  }
  // An older HTTP read may fill in a missed ending, never a wait or the outcome of a replaced run.
  if (existing?.confirmed && !fresh) {
    let next = existing;
    for (const h of r.handled) {
      const phase = phaseOf(h);
      const follows = existing.runOf?.[h.agentId];
      if (!ACTED.has(phase) || (follows && h.runId && follows !== h.runId)) continue;
      next = linkRun(setAgent(next, h.agentId, phase, false, h), h.runId, h.agentId);
    }
    return withMentions({ ...next, server: r });
  }
  const agents = routedAgents(r.seenBy, r.pickedBy);
  const routed = !!(r.seenBy.length || r.handled.length || r.noAi || r.platformCap || r.reason || r.decidedBy);
  let next: MessageReceipt = {
    agents,
    routed,
    server: r,
    blocked: r.blocked ?? [],
    ...(agents.length ? { confirmed: true } : {}),
    ...(existing?.runs ? { runs: existing.runs } : {}),
    ...(!routed && existing?.picking ? { picking: true } : {}),
    ...(r.noAi ? { noAi: existing?.noAi ?? {} } : {}),
    ...(r.platformCap ? { platformCap: true } : {}),
    ...(r.decidedBy ? { decidedBy: r.decidedBy } : {}),
    ...(r.reason === MENTION_NEEDED ? { mentionNeeded: true } : {}),
  };
  for (const h of r.handled) next = linkRun(setAgent(next, h.agentId, phaseOf(h), false, h), h.runId, h.agentId);
  return withMentions(next);
}

export function seedReceipt(state: ReceiptsState, message: Message, fresh = false) {
  return patch(state, [message], (base) => fromMessage(base, message, fresh));
}

/** Take a read as current only if nothing changed that message since the request began. */
export function seedReceipts(state: ReceiptsState, messages: readonly Message[], before?: ReceiptsState) {
  return patch(state, messages, (base, m) => fromMessage(base, m, before !== undefined && base === before[m.id]));
}

export function guessReceipt(state: ReceiptsState, messageId: string, agentIds: string[]) {
  if (!agentIds.length) return state;
  return patch(state, [messageId], (base) => {
    if (!base) return { routed: false, confirmed: false, agents: routedAgents([], agentIds) };
    for (const id of agentIds) base = setAgent(base, id, "picked", false, undefined, false);
    return base;
  });
}

export function applyReceiptEvent(state: ReceiptsState, event: ChannelEvent | RunSteeredEvent): ReceiptsState {
  switch (event.type) {
    case "message.routing":
      return patch(state, [event.messageId], (base = empty()) =>
        base.routed || base.picking ? base : { ...base, picking: true },
      );
    case "message.routed": {
      return patch(state, [event.messageId], (base = empty()) => {
        const next = { ...base, agents: routedAgents(event.seenBy, event.pickedBy, base.agents) };
        if (event.runs?.length) {
          // A delayed routing decision may repeat an old run. Link first appearances only.
          const known = new Set(base.runs);
          const runOf = { ...base.runOf };
          for (const { agentId, runId } of event.runs) {
            if (!runId || (runOf[agentId] && known.has(runId))) continue;
            known.add(runId);
            if (agentId) runOf[agentId] = runId;
          }
          if (known.size !== (base.runs?.length ?? 0)) next.runs = [...known];
          if (Object.keys(runOf).length) next.runOf = runOf;
        }
        const {
          noAi: _before,
          platformCap: _capped,
          picking: _picking,
          decidedBy: _decidedBy,
          mentionNeeded: _mentionNeeded,
          ...current
        } = next;
        const blocked = event.blocked ?? (event.strategy === "none" ? event.seenBy : current.blocked);
        const referenced = event.referenced ?? current.referenced;
        return {
          ...current,
          routed: true,
          confirmed: true,
          ...(blocked ? { blocked } : {}),
          ...(referenced ? { referenced } : {}),
          ...(event.reason === NO_AI ? { noAi: { intent: event.intent, provider: event.provider } } : {}),
          ...(event.reason === PLATFORM_CAP ? { platformCap: true as const } : {}),
          ...(event.decidedBy ? { decidedBy: event.decidedBy } : {}),
          ...(event.reason === MENTION_NEEDED ? { mentionNeeded: true as const } : {}),
        };
      });
    }
    case "message.claimed":
    case "message.handled":
    case "agent.run.steered": {
      const { runId, agentId, messageId } = event;
      const peers = event.type === "message.handled" && event.outage && runId ? messageIdsForRun(state, runId) : [];
      const ids = peers.includes(messageId) ? peers : [messageId, ...peers];
      return patch(state, ids, (base = empty(), id) => {
        if (!agentId) return linkRun(base, runId);
        if (superseded(base, agentId, runId)) return base;
        if (id !== messageId && event.type === "message.handled") {
          return base.agents.some(([a, p]) => a === agentId && p === "outage")
            ? setAgent(base, agentId, "outage", false, event)
            : base;
        }
        const next = linkRun(base, runId, agentId);
        const moved = !!runId && base.runOf?.[agentId] !== runId;
        if (event.type === "message.handled") return setAgent(next, agentId, phaseOf(event), moved, event);
        const phase =
          event.type === "message.claimed"
            ? "claimed"
            : event.stop
              ? "handled"
              : (event.computer ?? event.usage ?? "claimed");
        return setAgent(next, agentId, phase, moved);
      });
    }
    case "agent.run.redispatched":
      return patch(state, event.messageIds, (base = empty()) => {
        const { agentId, runId, newRunId } = event;
        const follows = base.runOf?.[agentId];
        if (follows && follows !== runId) return base;
        return setAgent(linkRun(linkRun(base, runId), newRunId, agentId), agentId, "picked", true);
      });
    case "agent.run.released": {
      const { agentId, runId } = event;
      return patch(state, [event.messageId], (base) => {
        if (!base || (base.runOf?.[agentId] && base.runOf[agentId] !== runId)) return base;
        const next = { ...base };
        if (base.runs) next.runs = base.runs.filter((r) => r !== runId);
        if (base.runOf) {
          next.runOf = { ...base.runOf };
          delete next.runOf[agentId];
        }
        return setAgent(next, agentId, "seen", true);
      });
    }
    case "agent.run":
    case "run.finished":
      return setForRun(
        state,
        event.runId,
        (event.type === "agent.run" ? event.triggerMessageId : undefined) ?? event.threadId,
        event.agentId,
        phaseOf(event),
        event.type === "agent.run" ? event.status === "running" : event.status === "waiting_approval",
        event,
      );
    case "agent.thinking":
    case "agent.typing":
      return setForRun(
        state,
        event.runId,
        event.threadId,
        event.agentId,
        event.runId === null ? "picked" : "claimed",
        event.type === "agent.thinking" && event.runId !== null,
      );
    case "question.asked":
    case "question.answered":
      return setForRun(
        state,
        event.question.runId,
        event.threadId,
        event.question.agentId,
        event.type === "question.asked" ? "asking" : "claimed",
        true,
      );
    case "message.created": {
      const m = event.message;
      // An agent's sticker after its reply (ADR 0091) answers nobody: a newer message's receipt stays. Neither does its
      // note that it still waits for its computer, or for its plan or budget, or why it didn't answer, nor the line it
      // says before slow work (`meta.sayNow`, ADR 0207): its reply comes after it.
      if (
        m?.author?.type === "agent" &&
        m.author.id &&
        m.threadId &&
        !m.meta?.approvalId &&
        !m.meta?.brainUnavailable &&
        !m.meta?.usageWait &&
        !m.meta?.retrying &&
        !m.meta?.sayNow &&
        !isMediaAfterReply(m.meta)
      ) {
        return setForRun(state, m.agentRunId, m.threadId, m.author.id, "handled");
      }
      return state;
    }
    default:
      return state;
  }
}

export const PROVISIONAL_TTL_MS = 20_000;

interface Replies {
  receipts: ReceiptsState;
  streams: StreamsState;
}

/** Once routed, only agents still waiting to start may have a thinking placeholder. */
export function pendingPicks(receipt: MessageReceipt | undefined) {
  if (!receipt?.routed) return;
  const picked = new Set<string>();
  for (const [id, phase] of receipt.agents) if (phase === "picked") picked.add(id);
  return picked;
}

/** Start the same optimistic rows and receipt in both clients. */
export function expectReplies(
  { streams, receipts }: Replies,
  request: { channelId: string; threadId: string; messageId: string; agentIds: string[]; direct?: boolean },
  now: number,
  notices?: readonly Refusal[],
): Replies {
  const { channelId, threadId, messageId, agentIds, direct } = request;
  const picked = pendingPicks(receipts[messageId]);
  const candidates = picked ? agentIds.filter((id) => picked.has(id)) : agentIds;
  const next = expectReply(streams, { channelId, threadId, messageId, direct, agentIds: candidates }, now);
  // Only an actual placeholder can expire its receipt. A busy agent or another
  // message already using the thread's slot must leave no orphan "picked".
  if (!picked) {
    const fresh = agentIds.filter((id) => {
      const row = next.runs[provisionalId(id, threadId)];
      return row?.provisional && row.channelId === channelId && guessedFrom(row) === messageId;
    });
    receipts = guessReceipt(receipts, messageId, fresh);
  }
  const replies = { streams: next, receipts };
  return notices?.length ? unavailableReplies(replies, channelId, notices, messageId) : replies;
}

type Refusal = Pick<AgentUnavailableEvent, "messageId" | "threadId" | "agentId">;

/** A thread shares a slot across messages. Only the message that created it may withdraw it.
 * A notice can also beat the POST response, so replay that message's notices once its id is known. */
export function unavailableReplies(
  { streams, receipts }: Replies,
  channelId: string,
  notices: readonly Refusal[],
  messageId?: string,
): Replies {
  const stale: LiveRun[] = [];
  for (const n of notices) {
    if (messageId !== undefined && n.messageId !== messageId) continue;
    const thread = n.threadId ?? n.messageId;
    const row = streams.runs[provisionalId(n.agentId, thread)];
    if (
      row?.provisional &&
      row.channelId === channelId &&
      row.agentId === n.agentId &&
      row.threadId === thread &&
      guessedFrom(row) === n.messageId
    )
      stale.push(row);
  }
  return stale.length ? removeGuesses({ streams, receipts }, stale) : { streams, receipts };
}

/** Expire only guesses whose own deadline passed. Another reply in the thread can still be fresh. */
export function expireReplies({ streams, receipts }: Replies, now: number, ttl = PROVISIONAL_TTL_MS) {
  const stale = staleProvisional(streams, now, ttl);
  if (!stale.length) return null;
  return { ...removeGuesses({ streams, receipts }, stale), channels: [...new Set(stale.map((r) => r.channelId))] };
}

function removeGuesses({ streams, receipts }: Replies, stale: LiveRun[]): Replies {
  const runs = { ...streams.runs };
  let next = receipts;
  for (const run of stale) delete runs[run.runId];
  for (const [id, rows] of groupBy(stale, guessedFrom)) {
    const receipt = receipts[id];
    if (!receipt || receipt.confirmed) continue;
    if (next === receipts) next = { ...receipts };
    const expired = new Set(rows.map((r) => r.agentId));
    const agents = receipt.agents.filter(([agent]) => !expired.has(agent));
    if (agents.length) next[id] = { ...receipt, agents };
    else delete next[id];
  }
  return { streams: { ...streams, runs }, receipts: next };
}

/** A retry replaces a failed row only when the receipt accepts the new run. */
export function applyReplyEvent(state: Replies, event: ChannelEvent | RunSteeredEvent, now: number): Replies {
  const seeded =
    event.type === "message.created" && event.message ? seedReceipt(state.receipts, event.message) : state.receipts;
  const receipts = applyReceiptEvent(seeded, event);
  if (
    event.type === "agent.run.steered" &&
    event.agentId &&
    receipts[event.messageId]?.runOf?.[event.agentId] !== event.runId
  )
    return { receipts, streams: state.streams };
  // The old run's final failure can arrive after a retry already dismissed its row.
  if (event.type === "run.finished" && event.status === "failed" && state.streams.finished[event.runId] !== undefined) {
    const ids = messageIdsForRun(receipts, event.runId);
    if (ids.length && ids.every((id) => receipts[id]?.runOf?.[event.agentId] !== event.runId))
      return { receipts, streams: state.streams };
  }
  let streams = applyChannelEvent(state.streams, event, now);
  if ((event.type === "message.claimed" || event.type === "agent.run.steered") && event.agentId) {
    const before = state.receipts[event.messageId]?.runOf?.[event.agentId];
    const after = receipts[event.messageId]?.runOf?.[event.agentId];
    if (before && after && before !== after && streams.runs[before]?.status === "failed")
      streams = dismissRun(streams, before);
  }
  return { streams, receipts };
}

/** The receipt row's words, e.g. "Ada vai responder" / "Nenhum agente vai responder". */
export interface ReceiptView {
  seen: string[];
  /** Main status, or null when there is nothing to say yet. */
  status:
    | { kind: Exclude<ReceiptPhase, "seen" | "no_ai" | "outage" | "passed">; agents: string[] }
    /** Parked on its provider: `quota` when every one of them waits on a spent quota rather than an outage. */
    | { kind: "outage"; agents: string[]; quota?: QuotaWait }
    /** Every agent it was for ended without answering: "No one replied", and a person can call one. */
    | { kind: "passed"; agents: string[] }
    /** `mentionNeeded`: no step could read it and no rule fit, so only a mention reaches an agent. */
    | { kind: "nobody"; mentionNeeded?: true }
    /** Nobody will answer for want of an AI (`agents`: those that couldn't think; empty: nobody was asked). */
    | { kind: "no_ai"; agents: string[] }
    /** Nobody was asked: the workspace used up its platform AI for the month, an @mention still gets an answer. */
    | { kind: "platform_cap" }
    | null;
  /** Everyone who answered answered: the row can shrink to avatars. */
  done: boolean;
  /** Agents the message only references (no answer expected from them). */
  referenced: string[];
  /** Who picked the agents (ADR 0074), when the server said. */
  decidedBy?: DecidedBy;
  /** The author's own plan is picking who answers: "Picking who answers" until the decision. */
  picking?: true;
}

/** Which words a message's steer state reads in: an agent waiting for its computer has no next pause to read it at. */
export function steerWords(steer: SteerState, receipt: MessageReceipt | undefined): SteerPhase | "computer" {
  const computer = receipt?.agents.some(([id, p]) => id === steer.agentId && (p === "queued" || p === "away"));
  return steer.state === "waiting" && computer ? "computer" : steer.state;
}

export function receiptView(receipt: MessageReceipt | undefined): ReceiptView {
  if (receipt?.picking && !receipt.routed)
    return { seen: [], status: null, done: false, referenced: [], picking: true };
  if (!receipt || (receipt.agents.length === 0 && !receipt.noAi && !receipt.platformCap))
    return { seen: [], status: null, done: false, referenced: [] };
  const decided = receipt.decidedBy ? { decidedBy: receipt.decidedBy } : {};
  const seen: string[] = [];
  const byPhase = new Map<ReceiptPhase, string[]>();
  for (const [id, phase] of receipt.agents) {
    seen.push(id);
    if (phase !== "seen") addToGroup(byPhase, phase, id);
  }
  const visible = receipt.referenced?.length ? new Set(seen) : undefined;
  const referenced = visible ? (receipt.referenced?.filter((id) => visible.has(id)) ?? []) : [];
  for (const kind of PRIORITY) {
    const agents = byPhase.get(kind);
    if (!agents) continue;
    if (kind !== "outage") {
      const done = kind === "handled" || kind === "passed" || kind === "canceled";
      return { seen, status: { kind, agents }, done, referenced, ...decided };
    }
    let until: string | undefined;
    for (const id of agents) {
      const quota = receipt.quota?.[id];
      if (!quota) return { seen, status: { kind, agents }, done: false, referenced, ...decided };
      if (quota.until !== undefined && (until === undefined || quota.until < until)) until = quota.until;
    }
    return { seen, status: { kind, agents, quota: until ? { until } : {} }, done: false, referenced, ...decided };
  }
  const noAi = byPhase.get("no_ai") ?? [];
  if (noAi.length || receipt.noAi) return { seen, status: { kind: "no_ai", agents: noAi }, done: false, referenced };
  if (receipt.platformCap) return { seen, status: { kind: "platform_cap" }, done: false, referenced };
  // A mention always gets an answer unless the server said that agent can't, or that the message only
  // references it (never "nobody" on a guess).
  const blocked = new Set([...(receipt.blocked ?? []), ...(receipt.referenced ?? [])]);
  const unanswered = (receipt.mentioned ?? []).some((id) => !blocked.has(id));
  const nobody = receipt.mentionNeeded
    ? { kind: "nobody" as const, mentionNeeded: true as const }
    : { kind: "nobody" as const };
  return {
    seen,
    status: receipt.routed && !unanswered && !receipt.byAgent ? nobody : null,
    done: false,
    referenced,
    ...decided,
  };
}

/**
 * The mark on a message's receipt, as the person reads it: the clock while nobody picked it up yet (no agent took it,
 * or the ones picked still wait in line), one tick once an agent got it and is on it, two once everyone it was for
 * acted: answered, or decided not to (routed to nobody, an agent's reaction, an only mention).
 */
export type ReceiptTicks = "clock" | "check" | "checks";

export function receiptTicks(receipt: MessageReceipt | undefined): ReceiptTicks {
  if (!receipt || (receipt.picking && !receipt.routed)) return "clock";
  const refs = receipt.referenced?.length ? new Set(receipt.referenced) : undefined;
  let acted = false,
    picked = false;
  for (const [id, phase] of receipt.agents) {
    if (phase === "seen" || refs?.has(id)) continue;
    if (phase === "picked") picked = true;
    else if (ACTED.has(phase)) acted = true;
    else return "check";
  }
  return picked ? (acted ? "check" : "clock") : acted || receipt.routed ? "checks" : "clock";
}
