import type { TFunction } from "i18next";
import type { ChannelEvent, ConnectIntent, DecidedBy, Message, MessageReceipts, RunStatus } from "../api/types";
import { PLATFORM_CAP } from "../lib/limits";
import { isMediaAfterReply } from "../lib/media";
import { NO_AI } from "../lib/no-ai";
import { usageWhen } from "../lib/plan-usage";
import type { SteerPhase, SteerState } from "./steer";
import type { RunSteeredEvent } from "./streams";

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
export type ReceiptPhase =
  | "seen"
  | "picked"
  | "claimed"
  | "waiting"
  | "asking"
  | "outage"
  | "queued"
  | "away"
  | "plan"
  | "budget"
  /** Long work waiting in the agent's line of work (ADR 0121): nobody is asked anything. */
  | "line"
  | "handled"
  | "passed"
  | "canceled"
  | "failed"
  | "no_ai";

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

const phaseOf = (
  status: RunStatus | "done" | "failed" | "waiting_approval" | "waiting_input" | "canceled",
  outage?: boolean,
  computer?: "queued" | "away" | "line",
  passed?: boolean,
  usage?: "plan" | "budget",
): ReceiptPhase =>
  passed
    ? "passed"
    : outage && status === "waiting_input"
      ? "outage"
      : computer && status === "waiting_input"
        ? computer
        : usage && status === "waiting_input"
          ? usage
          : status === "canceled"
            ? "canceled"
            : status === "queued"
              ? "picked"
              : status === "running"
                ? "claimed"
                : status === "waiting_approval"
                  ? "waiting"
                  : status === "waiting_input"
                    ? "asking"
                    : status === "failed"
                      ? "failed"
                      : "handled";

const RANK: Record<ReceiptPhase, number> = {
  seen: 0,
  picked: 1,
  claimed: 2,
  waiting: 2,
  asking: 2,
  outage: 2,
  queued: 2,
  away: 2,
  plan: 2,
  budget: 2,
  line: 2,
  handled: 3,
  passed: 3,
  canceled: 3,
  failed: 3,
  no_ai: 3,
};

function setOnReceipt(
  base: MessageReceipt | undefined,
  agentId: string,
  phase: ReceiptPhase,
  force = false,
  confirmed = true,
): MessageReceipt {
  const nextConfirmed = Boolean(base?.confirmed || confirmed);
  if (base) {
    const agents = base.agents;
    let idx = -1;
    for (let i = 0; i < agents.length; i++) {
      if (agents[i]?.[0] === agentId) {
        idx = i;
        break;
      }
    }
    if (idx !== -1) {
      const existingPhase = agents[idx]?.[1] as ReceiptPhase;
      if (existingPhase === phase && Boolean(base.confirmed) === nextConfirmed) return base;
      // Never move back (a late "seen" doesn't undo "respondeu"), except a new run starting again.
      if (!force && RANK[phase] < RANK[existingPhase]) {
        return nextConfirmed === base.confirmed ? base : { ...base, confirmed: nextConfirmed };
      }
      const nextAgents = agents.slice();
      nextAgents[idx] = [agentId, phase];
      return { ...base, confirmed: nextConfirmed, agents: nextAgents };
    }
    return { ...base, confirmed: nextConfirmed, agents: [...agents, [agentId, phase]] };
  }
  return { routed: false, agents: [[agentId, phase]], confirmed: nextConfirmed };
}

/** Sets or clears the quota behind an agent's outage on one receipt (a park without one: the provider is down). */
function withQuotaOnReceipt(
  receipt: MessageReceipt | undefined,
  agentId: string,
  quota: QuotaWait | undefined,
): MessageReceipt | undefined {
  if (!receipt?.agents.some(([a]) => a === agentId)) return receipt;
  const held = receipt.quota?.[agentId];
  if (quota ? held && held.until === quota.until : !held) return receipt;
  const { [agentId]: _before, ...rest } = receipt.quota ?? {};
  return { ...receipt, quota: quota ? { ...rest, [agentId]: quota } : rest };
}

/** Sets or clears the quota behind an agent's outage on these messages (a park without one: the provider is down). */
function withQuota(state: ReceiptsState, ids: string[], agentId: string, quota: QuotaWait | undefined): ReceiptsState {
  let next: ReceiptsState | null = null;
  for (const id of ids) {
    const receipt = next ? next[id] : state[id];
    const updated = withQuotaOnReceipt(receipt, agentId, quota);
    if (updated === receipt || !updated) continue;
    next ??= { ...state };
    next[id] = updated;
  }
  if (!next) return state;
  carryRunIndex(state, next);
  return next;
}

/** Why an agent's run failed, kept beside its phase. */
function withFailureOnReceipt(
  receipt: MessageReceipt | undefined,
  agentId: string,
  failure: { errorCode?: string; errorParams?: Record<string, string> },
): MessageReceipt | undefined {
  if (!failure.errorCode || !receipt) return receipt;
  const why = { code: failure.errorCode, ...(failure.errorParams ? { params: failure.errorParams } : {}) };
  return { ...receipt, failures: { ...receipt.failures, [agentId]: why } };
}

/**
 * Remembers that `runId` answers a message (so its events land there, not on the thread's root), and that it is
 * the run `agentId`'s receipt there follows.
 */
function linkRunOnReceipt(
  base: MessageReceipt | undefined,
  runId: string | null | undefined,
  agentId?: string,
): MessageReceipt | undefined {
  if (!runId) return base;
  const current = base ?? { routed: false, agents: [] };
  const runs = current.runs?.includes(runId) ? current.runs : [...(current.runs ?? []), runId];
  const runOf = agentId && current.runOf?.[agentId] !== runId ? { ...current.runOf, [agentId]: runId } : current.runOf;
  if (base && runs === current.runs && runOf === current.runOf) return base;
  return { ...current, runs, ...(runOf ? { runOf } : {}) };
}

interface RunIndexStore {
  map: Map<string, string[]>;
  gen: number;
}

interface RunIndexHandle {
  store: RunIndexStore;
  gen: number;
}

const runIndexCache = new WeakMap<ReceiptsState, RunIndexHandle>();

function hasAnyKey(state: ReceiptsState): boolean {
  for (const _ in state) return true;
  return false;
}

function addRunMapping(map: Map<string, string[]>, runId: string, messageId: string) {
  let list = map.get(runId);
  if (!list) {
    list = [messageId];
    map.set(runId, list);
    return;
  }
  if (!list.includes(messageId)) list.push(messageId);
}

function removeRunMapping(map: Map<string, string[]>, runId: string, messageId: string) {
  const list = map.get(runId);
  if (!list) return;
  const idx = list.indexOf(messageId);
  if (idx === -1) return;
  if (list.length === 1) {
    map.delete(runId);
  } else {
    list.splice(idx, 1);
  }
}

function applyRunDiffToMap(
  map: Map<string, string[]>,
  messageId: string,
  prevRuns: readonly string[] | undefined,
  nextRuns: readonly string[] | undefined,
) {
  if (!prevRuns || prevRuns.length === 0) {
    if (nextRuns) {
      for (const r of nextRuns) addRunMapping(map, r, messageId);
    }
    return;
  }
  if (nextRuns && nextRuns.length > prevRuns.length) {
    let prefixMatches = true;
    for (let i = 0; i < prevRuns.length; i++) {
      if (prevRuns[i] !== nextRuns[i]) {
        prefixMatches = false;
        break;
      }
    }
    if (prefixMatches) {
      for (let i = prevRuns.length; i < nextRuns.length; i++) addRunMapping(map, nextRuns[i] as string, messageId);
      return;
    }
  }
  for (const r of prevRuns) {
    if (!nextRuns?.includes(r)) removeRunMapping(map, r, messageId);
  }
  if (nextRuns) {
    for (const r of nextRuns) {
      if (!prevRuns.includes(r)) addRunMapping(map, r, messageId);
    }
  }
}

/** Shares the immutable run index across a `ReceiptsState` transition whose `runs` did not change. */
function carryRunIndex(prev: ReceiptsState, next: ReceiptsState) {
  const h = runIndexCache.get(prev);
  if (h && h.store.gen === h.gen) runIndexCache.set(next, h);
}

/** Updates the run index incrementally for one receipt whose `runs` changed. */
function carryRunIndexDiff(
  prev: ReceiptsState,
  next: ReceiptsState,
  messageId: string,
  prevRuns: readonly string[] | undefined,
  nextRuns: readonly string[] | undefined,
) {
  const h = runIndexCache.get(prev);
  if (h && h.store.gen === h.gen) {
    applyRunDiffToMap(h.store.map, messageId, prevRuns, nextRuns);
    h.store.gen++;
    runIndexCache.set(next, { store: h.store, gen: h.store.gen });
    return;
  }
  if (!hasAnyKey(prev)) {
    const map = new Map<string, string[]>();
    applyRunDiffToMap(map, messageId, prevRuns, nextRuns);
    const store: RunIndexStore = { map, gen: 0 };
    runIndexCache.set(next, { store, gen: 0 });
  }
}

function putReceipt(state: ReceiptsState, messageId: string, nextReceipt: MessageReceipt | undefined): ReceiptsState {
  const prevReceipt = state[messageId];
  if (nextReceipt === prevReceipt || nextReceipt === undefined) return state;
  const next: ReceiptsState = { ...state, [messageId]: nextReceipt };
  if (nextReceipt.runs === prevReceipt?.runs) carryRunIndex(state, next);
  else carryRunIndexDiff(state, next, messageId, prevReceipt?.runs, nextReceipt.runs);
  return next;
}

function messageIdsForRun(state: ReceiptsState, runId: string): string[] {
  const h = runIndexCache.get(state);
  if (h && h.store.gen === h.gen) return h.store.map.get(runId) ?? [];
  const map = new Map<string, string[]>();
  for (const id in state) {
    const runs = state[id]?.runs;
    if (!runs) continue;
    for (const r of runs) {
      let list = map.get(r);
      if (!list) {
        list = [];
        map.set(r, list);
      }
      list.push(id);
    }
  }
  const store: RunIndexStore = { map, gen: 0 };
  runIndexCache.set(state, { store, gen: 0 });
  return map.get(runId) ?? [];
}

/** A run's event: on every message that run answers; an unknown run falls back to `threadId`. */
function setForRun(
  state: ReceiptsState,
  runId: string | null | undefined,
  threadId: string | null | undefined,
  agentId: string,
  phase: ReceiptPhase,
  force = false,
): ReceiptsState {
  const targets = runId ? messageIdsForRun(state, runId) : [];
  if (targets.length === 0)
    return threadId ? putReceipt(state, threadId, setOnReceipt(state[threadId], agentId, phase, force)) : state;
  if (targets.length === 1) {
    const id = targets[0] as string;
    return putReceipt(state, id, setOnReceipt(state[id], agentId, phase, force));
  }
  let next: ReceiptsState | null = null;
  for (const id of targets) {
    const cur = next ? next[id] : state[id];
    const updated = setOnReceipt(cur, agentId, phase, force);
    if (updated === cur) continue;
    next ??= { ...state };
    next[id] = updated;
  }
  if (!next) return state;
  carryRunIndex(state, next);
  return next;
}

function applyMentionsOnReceipt(
  current: MessageReceipt | undefined,
  mentioned: string[],
  referenced: string[],
  byAgent: boolean,
): MessageReceipt | undefined {
  if (!current || mentioned.length === 0) return current;
  const addMentioned = !current.mentioned;
  const addReferenced = referenced.length > 0 && !current.referenced;
  const addByAgent = byAgent && !current.byAgent;
  if (!addMentioned && !addReferenced && !addByAgent) return current;
  return {
    ...current,
    ...(addMentioned ? { mentioned } : {}),
    ...(addReferenced ? { referenced } : {}),
    ...(addByAgent ? { byAgent: true as const } : {}),
  };
}

/** Mutates a freshly-allocated local `agents` list in place during `buildReceiptForMessage`. */
function setDraftAgent(agents: [agentId: string, phase: ReceiptPhase][], agentId: string, phase: ReceiptPhase) {
  for (let i = 0; i < agents.length; i++) {
    const entry = agents[i] as [string, ReceiptPhase];
    if (entry[0] === agentId) {
      if (RANK[phase] >= RANK[entry[1]]) entry[1] = phase;
      return;
    }
  }
  agents.push([agentId, phase]);
}

/** Pure single-message receipt builder: constructs or updates one `MessageReceipt` without touching `ReceiptsState`. */
function buildReceiptForMessage(
  existing: MessageReceipt | undefined,
  message: Message,
  fresh = false,
): MessageReceipt | undefined {
  const mentioned = message.mentionedAgentIds ?? [];
  // An agent's message has one only for the agents it mentions: the judge decides whom it hands off to.
  const byAgent = message.author?.type === "agent";
  if (message.author?.type !== "person" && !(byAgent && mentioned.length > 0)) return existing;
  const r = message.receipts;
  const metaReferenced = message.meta?.referencedAgentIds;
  const referenced = r?.referenced ?? (Array.isArray(metaReferenced) ? (metaReferenced as string[]) : []);
  // The list seeds again each time it changes: a read already seeded changes nothing (events may be ahead of it).
  if (existing && (!r || existing.server === r))
    return applyMentionsOnReceipt(existing, mentioned, referenced, byAgent);
  // Otherwise the read may be older than events heard since it was asked for: it only ends the run each agent's
  // receipt follows (a run's end is final), never one a newer run replaced. That shows a run end that was missed.
  if (r && existing?.confirmed && !fresh) {
    let receipt: MessageReceipt = existing;
    for (const h of r.handled) {
      const phase = h.reason === NO_AI ? "no_ai" : phaseOf(h.status, h.outage, h.computer, h.passed, h.usage);
      const follows = existing.runOf?.[h.agentId];
      if (RANK[phase] < RANK.handled || (follows && h.runId && h.runId !== follows)) continue;
      receipt = setOnReceipt(receipt, h.agentId, phase);
      receipt = linkRunOnReceipt(receipt, h.runId, h.agentId) as MessageReceipt;
      receipt = withFailureOnReceipt(receipt, h.agentId, h) as MessageReceipt;
    }
    return applyMentionsOnReceipt({ ...receipt, server: r }, mentioned, referenced, byAgent);
  }
  if (r) {
    const agents: [agentId: string, phase: ReceiptPhase][] = [];
    let confirmed: boolean | undefined;
    let runs: string[] | undefined = existing?.runs;
    let runsCopied = false;
    let runOf: Record<string, string> | undefined;
    let failures: Record<string, { code: string; params?: Record<string, string> }> | undefined;
    let quota: Record<string, QuotaWait> | undefined;

    for (const id of r.seenBy) {
      confirmed = true;
      setDraftAgent(agents, id, "seen");
    }
    for (const id of r.pickedBy) {
      confirmed = true;
      setDraftAgent(agents, id, "picked");
    }
    for (const h of r.handled) {
      confirmed = true;
      setDraftAgent(
        agents,
        h.agentId,
        h.reason === NO_AI ? "no_ai" : phaseOf(h.status, h.outage, h.computer, h.passed, h.usage),
      );
      if (h.runId) {
        if (!runs) {
          runs = [h.runId];
          runsCopied = true;
        } else if (!runs.includes(h.runId)) {
          if (!runsCopied) {
            runs = runs.slice();
            runsCopied = true;
          }
          runs.push(h.runId);
        }
        runOf ??= {};
        runOf[h.agentId] = h.runId;
      }
      if (h.errorCode) {
        failures ??= {};
        failures[h.agentId] = { code: h.errorCode, ...(h.errorParams ? { params: h.errorParams } : {}) };
      }
      const held = quota?.[h.agentId];
      if (h.quota) {
        if (!held || held.until !== h.quota.until) {
          quota ??= {};
          quota[h.agentId] = h.quota;
        }
      } else if (held) {
        delete quota?.[h.agentId];
      }
    }
    // Receipts come from the router's decision: "nobody picked it" is final. A read with none (the router is
    // still on it) keeps "Picking who answers", and a `message.routing` after it still counts.
    const decided =
      r.seenBy.length > 0 || r.handled.length > 0 || Boolean(r.noAi || r.platformCap || r.reason || r.decidedBy);
    const built: MessageReceipt = {
      routed: decided,
      agents,
      ...(confirmed !== undefined ? { confirmed } : {}),
      ...(runs ? { runs } : {}),
      ...(runOf ? { runOf } : {}),
      ...(failures ? { failures } : {}),
      ...(quota ? { quota } : {}),
      ...(!decided && existing?.picking ? { picking: true as const } : {}),
      blocked: r.blocked ?? [],
      // The Connect step `message.routed` asked for stays while the server still says "no AI".
      ...(r.noAi ? { noAi: existing?.noAi ?? {} } : {}),
      ...(r.platformCap ? { platformCap: true as const } : {}),
      ...(r.decidedBy ? { decidedBy: r.decidedBy } : {}),
      ...(r.reason === MENTION_NEEDED ? { mentionNeeded: true as const } : {}),
      server: r,
    };
    return applyMentionsOnReceipt(built, mentioned, referenced, byAgent);
  }
  if (mentioned.length === 0) return existing;
  // A person's mention: the server resolved it, so that agent will answer (unless the message only references it). An
  // agent's waits for the judge.
  const agents: [agentId: string, phase: ReceiptPhase][] = [];
  for (const id of mentioned) setDraftAgent(agents, id, byAgent || referenced.includes(id) ? "seen" : "picked");
  return applyMentionsOnReceipt({ routed: false, agents, confirmed: false }, mentioned, referenced, byAgent);
}

/**
 * Seeds a person's message: server receipts, else the agents it mentions (they will answer). Server receipts
 * replace a local guess, and a confirmed receipt when the read is `fresh`: nothing changed that receipt since the
 * read was asked for, so the read is the newest word on it.
 */
export function seedReceipt(state: ReceiptsState, message: Message, fresh = false): ReceiptsState {
  const existing = state[message.id];
  const built = buildReceiptForMessage(existing, message, fresh);
  return built === existing ? state : putReceipt(state, message.id, built);
}

/**
 * A read of messages. `before`: the receipts when it was asked for; one that hasn't changed since takes the read as it
 * is (`seedReceipt`), so a run that moved while nobody listened reads as it is now.
 */
export function seedReceipts(
  state: ReceiptsState,
  messages: readonly Message[],
  before?: ReceiptsState,
): ReceiptsState {
  if (messages.length === 0) return state;
  let next: ReceiptsState | null = null;
  let runDiffs: Map<string, { prevRuns?: readonly string[]; nextRuns?: readonly string[] }> | null = null;
  for (const m of messages) {
    const cur = next ? next[m.id] : state[m.id];
    const fresh = before !== undefined && cur === before[m.id];
    const built = buildReceiptForMessage(cur, m, fresh);
    if (built === cur || built === undefined) continue;
    next ??= { ...state };
    next[m.id] = built;
    if (built.runs !== cur?.runs) {
      runDiffs ??= new Map();
      const entry = runDiffs.get(m.id);
      if (entry) entry.nextRuns = built.runs;
      else runDiffs.set(m.id, { prevRuns: state[m.id]?.runs, nextRuns: built.runs });
    }
  }
  if (!next) return state;
  if (!runDiffs) {
    carryRunIndex(state, next);
  } else {
    const h = runIndexCache.get(state);
    if (h && h.store.gen === h.gen) {
      for (const [messageId, diff] of runDiffs) {
        applyRunDiffToMap(h.store.map, messageId, diff.prevRuns, diff.nextRuns);
      }
      h.store.gen++;
      runIndexCache.set(next, { store: h.store, gen: h.store.gen });
    } else if (!hasAnyKey(state)) {
      const map = new Map<string, string[]>();
      for (const [messageId, diff] of runDiffs) {
        applyRunDiffToMap(map, messageId, diff.prevRuns, diff.nextRuns);
      }
      const store: RunIndexStore = { map, gen: 0 };
      runIndexCache.set(next, { store, gen: 0 });
    }
  }
  return next;
}

/** The client's guess right after an explicit @mention or an agent DM (not confirmed; times out). */
export function guessReceipt(state: ReceiptsState, messageId: string, agentIds: string[]): ReceiptsState {
  let receipt = state[messageId];
  for (const id of agentIds) receipt = setOnReceipt(receipt, id, "picked", false, false);
  return putReceipt(state, messageId, receipt);
}

export function applyReceiptEvent(
  state: ReceiptsState,
  event: ChannelEvent | (RunSteeredEvent & { agentId?: string }),
): ReceiptsState {
  const next = applyPhase(state, event);
  if (event.type !== "agent.run" && event.type !== "run.finished" && event.type !== "message.handled") return next;
  if (!event.outage) return next;
  const answers = event.runId ? messageIdsForRun(next, event.runId) : [];
  const own =
    event.type === "message.handled"
      ? event.messageId
      : ((event.type === "agent.run" ? event.triggerMessageId : undefined) ?? event.threadId);
  return withQuota(next, answers.length > 0 || !own ? answers : [own], event.agentId, event.quota);
}

function applyPhase(
  state: ReceiptsState,
  event: ChannelEvent | (RunSteeredEvent & { agentId?: string }),
): ReceiptsState {
  switch (event.type) {
    case "message.routing": {
      const current = state[event.messageId] ?? { routed: false, agents: [] };
      if (current.routed || current.picking) return state;
      return putReceipt(state, event.messageId, { ...current, picking: true });
    }
    case "message.routed": {
      // The router's decision wins over any guess: agents not picked only "saw" it.
      const picked = new Set(event.pickedBy);
      const before = state[event.messageId];
      let receipt: MessageReceipt | undefined = before
        ? {
            ...before,
            agents: before.agents.map(([id, p]) => [id, p === "picked" && !picked.has(id) ? "seen" : p]),
          }
        : undefined;
      for (const id of event.seenBy) receipt = setOnReceipt(receipt, id, "seen");
      for (const id of event.pickedBy) receipt = setOnReceipt(receipt, id, "picked");
      for (const r of event.runs ?? []) receipt = linkRunOnReceipt(receipt, r.runId, r.agentId);
      const {
        noAi: _before,
        platformCap: _capped,
        picking: _picking,
        decidedBy: _decidedBy,
        mentionNeeded: _mentionNeeded,
        ...current
      } = receipt ?? { routed: false, agents: [] };
      // Mentioned agents that got nothing: said explicitly, or the whole decision was "nobody".
      const blocked = event.blocked ?? (event.strategy === "none" ? event.seenBy : current.blocked);
      const referenced = event.referenced ?? current.referenced;
      return putReceipt(state, event.messageId, {
        ...current,
        routed: true,
        confirmed: true,
        ...(blocked ? { blocked } : {}),
        ...(referenced ? { referenced } : {}),
        // Routed again once an AI is connected: the decision that replaces it says what happens now.
        ...(event.reason === NO_AI ? { noAi: { intent: event.intent, provider: event.provider } } : {}),
        ...(event.reason === PLATFORM_CAP ? { platformCap: true as const } : {}),
        ...(event.decidedBy ? { decidedBy: event.decidedBy } : {}),
        ...(event.reason === MENTION_NEEDED ? { mentionNeeded: true as const } : {}),
      });
    }
    case "message.claimed": {
      // A run the receipt didn't follow yet (Tentar de novo starts a new one on the same message): it is the news.
      const prev = state[event.messageId];
      const force = prev?.runOf?.[event.agentId] !== event.runId;
      const linked = linkRunOnReceipt(prev, event.runId, event.agentId);
      return putReceipt(state, event.messageId, setOnReceipt(linked, event.agentId, "claimed", force));
    }
    case "message.handled": {
      const prev = state[event.messageId];
      const linked = linkRunOnReceipt(prev, event.runId, event.agentId);
      const phased = setOnReceipt(
        linked,
        event.agentId,
        event.reason === NO_AI
          ? "no_ai"
          : event.status
            ? phaseOf(event.status, event.outage, event.computer, event.passed, event.usage)
            : "handled",
      );
      return putReceipt(state, event.messageId, withFailureOnReceipt(phased, event.agentId, event));
    }
    case "agent.run.steered": {
      // Went into the agent's task in progress: that agent is on it (a "stop" ends it). A task other than the run the
      // receipt follows (Tentar de novo after a failure joins one) is the news, as `message.claimed`'s is.
      const prev = state[event.messageId];
      const linked = linkRunOnReceipt(prev, event.runId, event.agentId);
      const phase = event.stop ? "handled" : (event.computer ?? event.usage ?? "claimed");
      const moved = Boolean(event.agentId && prev?.runOf?.[event.agentId] !== event.runId);
      const nextReceipt = event.agentId ? setOnReceipt(linked, event.agentId, phase, moved) : linked;
      return putReceipt(state, event.messageId, nextReceipt);
    }
    case "agent.run.released": {
      // Not for that agent after all (the triage): it saw it, and its run's news is no longer this message's.
      const base = state[event.messageId];
      if (!base) return state;
      const runOf = base.runOf?.[event.agentId] === event.runId ? { ...base.runOf } : base.runOf;
      if (runOf && runOf !== base.runOf) delete runOf[event.agentId];
      const unlinked: MessageReceipt = {
        ...base,
        ...(base.runs ? { runs: base.runs.filter((r) => r !== event.runId) } : {}),
        ...(runOf ? { runOf } : {}),
      };
      return putReceipt(state, event.messageId, setOnReceipt(unlinked, event.agentId, "seen", true));
    }
    case "agent.run":
      return setForRun(
        state,
        event.runId,
        event.triggerMessageId ?? event.threadId,
        event.agentId,
        phaseOf(event.status, event.outage, event.computer, false, event.usage),
        event.status === "running",
      );
    case "agent.thinking":
      // Announced at post time = picked; a run thinking = answering.
      return event.runId === null
        ? putReceipt(state, event.threadId, setOnReceipt(state[event.threadId], event.agentId, "picked"))
        : setForRun(state, event.runId, event.threadId, event.agentId, "claimed", true);
    case "agent.typing":
      return setForRun(state, event.runId, event.threadId, event.agentId, "claimed", true);
    case "run.finished":
      return setForRun(
        state,
        event.runId,
        event.threadId,
        event.agentId,
        phaseOf(event.status, event.outage, event.computer, event.passed, event.usage),
        event.status === "waiting_approval",
      );
    case "question.asked":
      // The agent waits for a person: "Theo está esperando uma resposta" (on the message its run answers).
      return setForRun(state, event.question.runId, event.threadId, event.question.agentId, "asking", true);
    case "question.answered":
      return setForRun(state, event.question.runId, event.threadId, event.question.agentId, "claimed", true);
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

/** The receipt row's words, e.g. "Ada vai responder" / "Nenhum agente vai responder". */
export interface ReceiptView {
  seen: string[];
  /** Main status, or null when there is nothing to say yet. */
  status:
    | {
        kind:
          | "picked"
          | "claimed"
          | "waiting"
          | "asking"
          | "away"
          | "queued"
          | "plan"
          | "budget"
          | "line"
          | "handled"
          | "canceled"
          | "failed";
        agents: string[];
      }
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
  const seen = receipt.agents.map(([id]) => id);
  const referenced = (receipt.referenced ?? []).filter((id) => seen.includes(id));
  const with_ = (phase: ReceiptPhase) => receipt.agents.filter(([, p]) => p === phase).map(([id]) => id);
  // "Ninguém vai responder: falta uma IA" only while no other agent answers it.
  const noAi = with_("no_ai");
  if ((noAi.length > 0 || receipt.noAi) && receipt.agents.every(([, p]) => p === "seen" || p === "no_ai"))
    return { seen, status: { kind: "no_ai", agents: noAi }, done: false, referenced };
  for (const kind of [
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
  ] as const) {
    const agents = with_(kind);
    if (agents.length && kind === "outage") {
      const quotas = agents.flatMap((id) => receipt.quota?.[id] ?? []);
      const until = quotas.flatMap((q) => q.until ?? []).sort()[0];
      const quota = quotas.length === agents.length ? { quota: until ? { until } : {} } : {};
      return { seen, status: { kind, agents, ...quota }, done: false, referenced, ...decided };
    }
    if (agents.length) return { seen, status: { kind, agents }, done: false, referenced, ...decided };
  }
  // One answer is an answer, whoever else passed.
  const handled = with_("handled");
  if (handled.length) return { seen, status: { kind: "handled", agents: handled }, done: true, referenced, ...decided };
  const canceled = with_("canceled");
  if (canceled.length)
    return { seen, status: { kind: "canceled", agents: canceled }, done: true, referenced, ...decided };
  const passed = with_("passed");
  if (passed.length) return { seen, status: { kind: "passed", agents: passed }, done: true, referenced, ...decided };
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

const ACTED: ReadonlySet<ReceiptPhase> = new Set(["handled", "passed", "canceled", "failed", "no_ai"]);

export function receiptTicks(receipt: MessageReceipt | undefined): ReceiptTicks {
  if (!receipt || (receipt.picking && !receipt.routed)) return "clock";
  const expected = receipt.agents.filter(([id, p]) => p !== "seen" && !receipt.referenced?.includes(id));
  if (expected.length === 0) return receipt.routed ? "checks" : "clock";
  if (expected.every(([, p]) => ACTED.has(p))) return "checks";
  return expected.some(([, p]) => p !== "picked") ? "check" : "clock";
}
