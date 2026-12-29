import type { Approval, Message, ReplyRef } from "../api/types";
import type { LiveRun } from "../realtime/streams";
import { messageMediaOf } from "./media";
import { byTime, getMessageAppendLineage, upsertMessage } from "./message-order";
import {
  answeredNotices,
  isAgentOnlyNotice,
  isAnsweredNotice,
  isEventLine,
  isTalkerReply,
  noticeOf,
  settledNotices,
} from "./notices";
import { quoteExcerpt, replyOf } from "./reply";
import { isRoutineCall, routineReplyOf } from "./routines";
import { listedText, voiceOf } from "./voice";

export { upsertMessage };

/**
 * How far before its post a message's `createdAt` can be (replies were once placed where their streamed words first
 * showed): what landed in such a place still reads as new. Mirrors the engine's `PLACE_KEPT_MS`
 * (packages/engine/src/message-place.ts).
 */
export const PLACE_KEPT_MS = 10 * 60_000;

/** When the server posted a message (ms): its id is a UUIDv7 from the clock at its insert. NaN for an id made here. */
export const postedAtOf = (id: string) => Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);

/**
 * The id of the message the server posted last, wherever its place (one placed before its post, `PLACE_KEPT_MS`, sits
 * above what came after it). Messages still on their way (`local-…`) are left out.
 */
export function lastPostedId(list: readonly Pick<Message, "id">[] | undefined): string | undefined {
  let last: string | undefined;
  for (const m of list ?? []) if (!m.id.startsWith("local-") && (last === undefined || m.id > last)) last = m.id;
  return last;
}

/**
 * A message landed after `at` (ms), for whoever last looked then: written after it, or posted since in a place before
 * it (`PLACE_KEPT_MS`). As the server counts unread (`landedAfterSql`).
 */
export function landedAfter(m: Pick<Message, "id" | "createdAt">, at: number) {
  const placed = Date.parse(m.createdAt);
  return placed > at || (placed > at - PLACE_KEPT_MS && postedAtOf(m.id) > at);
}

export { withLocalCopies } from "./message-order";

/**
 * Agents reply inside the thread of the message that called them (the
 * executor posts with `threadId = root`), but the channel lists only
 * top-level messages. The channel view shows the conversation as one
 * timeline: top-level messages plus the loaded
 * thread replies, in time order.
 */
export function mergeTimeline(topLevel: Message[], threads: (Message[] | undefined)[]): Message[] {
  const seen = new Map<string, Message>();
  for (const m of topLevel) seen.set(m.id, m);
  for (const thread of threads) for (const m of thread ?? []) seen.set(m.id, m);
  return [...seen.values()].sort(byTime);
}

export type TimelineItem =
  | { kind: "day"; key: string; iso: string }
  | {
      kind: "message";
      key: string;
      message: Message;
      grouped: boolean;
      /** A reply shown away from the message it answers (others came in between): that message, quoted. */
      context?: ReplyRef;
    }
  | { kind: "approval"; key: string; approval: Approval }
  | { kind: "run"; key: string; run: LiveRun };

export const GROUP_WINDOW_MS = 5 * 60_000;

/**
 * A row's React key. An optimistic message keeps its key when the server
 * copy (same `clientId`, new id) replaces it: no remount, no flash.
 */
export const messageKey = (m: Pick<Message, "id" | "clientId">) => (m.clientId ? `c:${m.clientId}` : m.id);

const scratchDate = new Date(0);

/** Same author (person or agent) writing again within 5 minutes: the row collapses under the previous one. */
export function groupsWith(
  prev: { author: Message["author"]; createdAt: string } | null | undefined,
  author: Message["author"],
  createdAt: string,
) {
  if (!prev) return false;
  if (prev.author.type !== author.type || prev.author.id !== author.id) return false;
  return Date.parse(createdAt) - Date.parse(prev.createdAt) < GROUP_WINDOW_MS;
}

const dayKeyOfMs = (ms: number) => {
  scratchDate.setTime(ms);
  return `${scratchDate.getFullYear()}-${scratchDate.getMonth()}-${scratchDate.getDate()}`;
};

type TimelineAppendLink = { base: readonly unknown[]; baseLen: number };
const TIMELINE_APPEND_LINEAGE = new WeakMap<readonly unknown[], TimelineAppendLink>();

/** Records that `next` extends `base` (at `baseLen`) by appending zero or more rows at the tail. */
export function recordTimelineAppend<T>(next: readonly T[], base: readonly T[], baseLen = base.length): void {
  TIMELINE_APPEND_LINEAGE.set(next, { base, baseLen });
}

/**
 * Returns true if `rows` was produced from `prev` solely by one or more recorded tail appends (walking up to 8 hops
 * so batched renders still hit the incremental fast-path) and neither array was truncated/mutated in length.
 */
export function isTimelineAppendedFrom<T>(rows: readonly T[], prev: readonly T[]): boolean {
  if (rows === prev) return false;
  let cur: readonly unknown[] = rows;
  for (let hop = 0; hop < 8; hop++) {
    const link = TIMELINE_APPEND_LINEAGE.get(cur);
    if (!link || cur.length < link.baseLen || link.base.length !== link.baseLen) return false;
    if (link.base === prev) return true;
    cur = link.base;
  }
  return false;
}

interface TimelineBuildState {
  approvals: readonly Approval[];
  baseLen: number;
  lastDay: string;
  prev: Message | null;
  prevMs: number;
  prevRoutine: boolean;
  lastShown: Message | null;
  byId: Map<string, Message>;
  answered: Set<string>;
  unresolvedThreads: Set<string>;
  unsettledWakeMessageIds: Set<string>;
  lastMsg: Message | null;
  lastApproval: Approval | null;
  consumed: boolean;
  /** Idempotence slot for repeated identical single-append calls (e.g. React StrictMode double-invoke). */
  lastAppend?: {
    added: Message;
    approvals: readonly Approval[];
    runs: readonly LiveRun[];
    out: TimelineItem[];
  };
}

const TIMELINE_STATE = new WeakMap<TimelineItem[], TimelineBuildState>();
const MESSAGES_TIMELINE = new WeakMap<readonly Message[], TimelineItem[]>();
let lastTimelineCall: { messages: WeakRef<readonly Message[]>; len: number; out: WeakRef<TimelineItem[]> } | null =
  null;

function sameArrayShallow<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function appendShownMessage(state: TimelineBuildState, out: TimelineItem[], m: Message): void {
  const ms = Date.parse(m.createdAt);
  const day = dayKeyOfMs(ms);
  if (day !== state.lastDay) {
    out.push({ kind: "day", key: `day-${day}`, iso: m.createdAt });
    state.lastDay = day;
    state.prev = null;
    state.prevMs = Number.NaN;
    state.prevRoutine = false;
  }
  // A routine's answer (or an automatic line: a notice) always shows its own header, and nothing groups under it.
  const routine = Boolean(routineReplyOf(m)) || isEventLine(m.meta);
  const root = m.threadId ? state.byId.get(m.threadId) : undefined;
  const away =
    root &&
    state.lastShown &&
    state.lastShown.id !== root.id &&
    state.lastShown.threadId !== root.id &&
    !replyQuotes(m, root.id);
  // A root that is a GIF or a sticker with no text: its quote names it (ADR 0091).
  const rootVoice = away && voiceOf(root.meta) !== null && !listedText(root.body, root.meta);
  const rootMedia = rootVoice ? ("voice" as const) : away ? messageMediaOf(root.meta)?.kind : undefined;
  const context: ReplyRef | undefined = away
    ? {
        messageId: root.id,
        threadId: null,
        author: root.author,
        authorName: "",
        excerpt: quoteExcerpt(listedText(root.body, root.meta)),
        ...(rootMedia ? { media: rootMedia } : {}),
      }
    : undefined;
  const grouped =
    !context &&
    !replyOf(m.meta) &&
    !routine &&
    !state.prevRoutine &&
    !isTalkerReply(m.meta) &&
    state.prev !== null &&
    state.prev.author.type === m.author.type &&
    state.prev.author.id === m.author.id &&
    ms - state.prevMs < GROUP_WINDOW_MS;
  out.push({
    kind: "message",
    key: messageKey(m),
    message: m,
    grouped,
    ...(context ? { context } : {}),
  });
  state.prev = m;
  state.prevMs = ms;
  state.prevRoutine = routine;
  state.lastShown = m;
}

/**
 * Incrementally appends one or more newly arrived tail messages onto a `TimelineItem[]` returned by `buildTimeline`
 * (or a prior `appendTimelineMessages`), returning `null` if any earlier row could be affected so callers can fall back
 * to a full `buildTimeline`. When non-null, output is deep-equal to a full `buildTimeline` rebuild.
 */
export function appendTimelineMessages(
  prevTimeline: TimelineItem[],
  added: readonly Message[],
  approvals: Approval[] = [],
  runs: LiveRun[] = [],
): TimelineItem[] | null {
  const prevState = TIMELINE_STATE.get(prevTimeline);
  if (!prevState) return null;
  if (
    prevState.lastAppend &&
    added.length === 1 &&
    added[0] === prevState.lastAppend.added &&
    sameArrayShallow(approvals, prevState.lastAppend.approvals) &&
    sameArrayShallow(runs, prevState.lastAppend.runs)
  ) {
    return prevState.lastAppend.out;
  }
  if (prevState.consumed) return null;
  if (!sameArrayShallow(approvals, prevState.approvals)) return null;

  // Validate all preconditions before mutating or transferring state so a rejected append leaves `prevState` intact.
  let prevMsg = prevState.lastMsg;
  let batchIds: Set<string> | null = null;
  for (let i = 0; i < added.length; i++) {
    const m = added[i] as Message;
    if (prevMsg && byTime(prevMsg, m) > 0) return null;
    if (prevState.lastApproval && byTime(m, prevState.lastApproval) <= 0) return null;
    if (prevState.byId.has(m.id)) return null;
    if (added.length > 1) {
      batchIds ??= new Set();
      if (batchIds.has(m.id)) return null;
      batchIds.add(m.id);
    }
    if (prevState.unresolvedThreads.has(m.id)) return null;
    if (prevState.unsettledWakeMessageIds.has(m.id)) return null;
    if (m.meta?.notice != null) return null;
    if (routineReplyOf(m)?.noticeId) return null;
    prevMsg = m;
  }

  prevState.consumed = true;
  const out = prevTimeline.slice(0, prevState.baseLen);
  const nextState: TimelineBuildState = {
    approvals,
    baseLen: prevState.baseLen,
    lastDay: prevState.lastDay,
    prev: prevState.prev,
    prevMs: prevState.prevMs,
    prevRoutine: prevState.prevRoutine,
    lastShown: prevState.lastShown,
    byId: prevState.byId,
    answered: prevState.answered,
    unresolvedThreads: prevState.unresolvedThreads,
    unsettledWakeMessageIds: prevState.unsettledWakeMessageIds,
    lastMsg: prevState.lastMsg,
    lastApproval: prevState.lastApproval,
    consumed: false,
  };

  for (let i = 0; i < added.length; i++) {
    const m = added[i] as Message;
    nextState.byId.set(m.id, m);
    if (m.threadId && !nextState.byId.has(m.threadId)) nextState.unresolvedThreads.add(m.threadId);
    nextState.lastMsg = m;
    if (!isRoutineCall(m)) appendShownMessage(nextState, out, m);
  }

  nextState.baseLen = out.length;
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i] as LiveRun;
    out.push({ kind: "run", key: `run-${run.runId}`, run });
  }
  TIMELINE_STATE.set(out, nextState);
  if (added.length === 1) {
    prevState.lastAppend = { added: added[0] as Message, approvals, runs, out };
  }
  if (prevTimeline.length === prevState.baseLen && runs.length === 0) {
    recordTimelineAppend(out, prevTimeline, prevTimeline.length);
  }
  return out;
}

/**
 * The rows of the channel: day dividers, messages (grouped when the same
 * author writes again within 5 minutes), approval cards at the time they
 * were asked, and live agent runs at the end.
 */
export function buildTimeline(messages: Message[], approvals: Approval[], runs: LiveRun[]): TimelineItem[] {
  // Fast path 1: `messages` was produced by `upsertMessage` appending one message to a cached list (O(1) lookup).
  const lineage = getMessageAppendLineage(messages);
  if (lineage) {
    const cached = MESSAGES_TIMELINE.get(lineage.base);
    if (cached) {
      const next = appendTimelineMessages(cached, [lineage.added], approvals, runs);
      if (next !== null) {
        MESSAGES_TIMELINE.set(messages, next);
        lastTimelineCall = { messages: new WeakRef(messages), len: messages.length, out: new WeakRef(next) };
        return next;
      }
    }
  }
  // Fast path 2: `messages` is a fresh array sharing the exact previous `messages` prefix + 1 appended tail message.
  if (lastTimelineCall && messages.length === lastTimelineCall.len + 1) {
    const prevMsgs = lastTimelineCall.messages.deref();
    const prevOut = lastTimelineCall.out.deref();
    if (prevMsgs && prevOut && prevMsgs !== messages && prevMsgs.length === lastTimelineCall.len) {
      let samePrefix = true;
      for (let i = 0; i < lastTimelineCall.len; i++) {
        if (messages[i] !== prevMsgs[i]) {
          samePrefix = false;
          break;
        }
      }
      if (samePrefix) {
        const next = appendTimelineMessages(prevOut, [messages[lastTimelineCall.len] as Message], approvals, runs);
        if (next !== null) {
          MESSAGES_TIMELINE.set(messages, next);
          lastTimelineCall = { messages: new WeakRef(messages), len: messages.length, out: new WeakRef(next) };
          return next;
        }
      }
    }
  }

  let orderedMessages: readonly Message[] = messages;
  let orderedApprovals: readonly Approval[] = approvals;
  let needSort = false;
  for (let i = 1; i < messages.length; i++) {
    if (byTime(messages[i - 1] as Message, messages[i] as Message) > 0) {
      needSort = true;
      break;
    }
  }
  if (needSort) orderedMessages = messages.slice().sort(byTime);
  if (approvals.length > 1) {
    let appUnsorted = false;
    for (let i = 1; i < approvals.length; i++) {
      if (byTime(approvals[i - 1] as Approval, approvals[i] as Approval) > 0) {
        appUnsorted = true;
        break;
      }
    }
    if (appUnsorted) orderedApprovals = approvals.slice().sort(byTime);
  }

  const out: TimelineItem[] = [];
  const byId = new Map<string, Message>();
  for (let i = 0; i < orderedMessages.length; i++) {
    const m = orderedMessages[i] as Message;
    byId.set(m.id, m);
  }
  // Routine reports an agent's message already answers: they fold into it.
  const answered = answeredNotices(orderedMessages as Message[]);
  // A return's line, a mention its message's own line explains.
  const settled = settledNotices(orderedMessages as Message[]);
  const unresolvedThreads = new Set<string>();
  const unsettledWakeMessageIds = new Set<string>();
  for (let i = 0; i < orderedMessages.length; i++) {
    const m = orderedMessages[i] as Message;
    if (m.threadId && !byId.has(m.threadId)) unresolvedThreads.add(m.threadId);
    if (m.meta?.notice && !settled.has(m.id)) {
      const notice = noticeOf(m.meta);
      if (notice?.kind === "wake_skipped" && notice.refs.messageId) {
        unsettledWakeMessageIds.add(notice.refs.messageId);
      }
    }
  }

  const state: TimelineBuildState = {
    approvals,
    baseLen: 0,
    lastDay: "",
    prev: null,
    prevMs: Number.NaN,
    prevRoutine: false,
    lastShown: null,
    byId,
    answered,
    unresolvedThreads,
    unsettledWakeMessageIds,
    lastMsg: orderedMessages.length > 0 ? (orderedMessages[orderedMessages.length - 1] as Message) : null,
    lastApproval: orderedApprovals.length > 0 ? (orderedApprovals[orderedApprovals.length - 1] as Approval) : null,
    consumed: false,
  };

  // A routine's call written as its creator, a report the agent already told people about, a notice only its agent
  // reads, a return's line, a mention its message explains: not shown, nor the day they alone would open.
  const unshown = (m: Message) =>
    isRoutineCall(m) || isAnsweredNotice(m, answered) || isAgentOnlyNotice(m.meta) || settled.has(m.id);

  const pushMessage = (m: Message) => {
    if (unshown(m)) return;
    appendShownMessage(state, out, m);
  };

  const pushApproval = (a: Approval) => {
    const day = dayKeyOfMs(Date.parse(a.createdAt));
    if (day !== state.lastDay) {
      out.push({ kind: "day", key: `day-${day}`, iso: a.createdAt });
      state.lastDay = day;
      state.prev = null;
      state.prevMs = Number.NaN;
      state.prevRoutine = false;
    }
    out.push({ kind: "approval", key: a.id, approval: a });
    state.prev = null;
    state.prevMs = Number.NaN;
    state.prevRoutine = false;
  };

  if (orderedApprovals.length === 0) {
    for (let i = 0; i < orderedMessages.length; i++) pushMessage(orderedMessages[i] as Message);
  } else {
    // O(M + A) merge of two sorted arrays instead of allocating Entry wrappers and sorting M + A items.
    let mi = 0;
    let ai = 0;
    while (mi < orderedMessages.length && ai < orderedApprovals.length) {
      const m = orderedMessages[mi] as Message;
      const a = orderedApprovals[ai] as Approval;
      if (byTime(m, a) <= 0) {
        pushMessage(m);
        mi++;
      } else {
        pushApproval(a);
        ai++;
      }
    }
    while (mi < orderedMessages.length) pushMessage(orderedMessages[mi++] as Message);
    while (ai < orderedApprovals.length) pushApproval(orderedApprovals[ai++] as Approval);
  }
  state.baseLen = out.length;
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i] as LiveRun;
    out.push({ kind: "run", key: `run-${run.runId}`, run });
  }
  TIMELINE_STATE.set(out, state);
  MESSAGES_TIMELINE.set(messages, out);
  lastTimelineCall = { messages: new WeakRef(messages), len: messages.length, out: new WeakRef(out) };
  return out;
}

/** The message already quotes that one itself (a person's "Responder"). */
function replyQuotes(m: Message, id: string) {
  const r = m.meta?.replyTo as { messageId?: unknown } | undefined;
  return r?.messageId === id;
}
