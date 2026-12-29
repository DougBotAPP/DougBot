import type { Approval, Message, ReplyRef } from "../api/types";
import type { LiveRun } from "../realtime/streams";
import { byTime, messageKey, ordered, upsertMessage } from "./message-order";
import {
  answeredNotices,
  isAgentOnlyNotice,
  isAnsweredNotice,
  isEventLine,
  isTalkerReply,
  settledNotices,
} from "./notices";
import { messageQuote, replyOf } from "./reply";
import { isRoutineCall, routineReplyOf } from "./routines";
import { rowLookup } from "./row-lookup";

export { messageKey, upsertMessage };

/**
 * How far before its post a message's `createdAt` can be (replies were once placed where their streamed words first
 * showed): what landed in such a place still reads as new. Mirrors the engine's `PLACE_KEPT_MS`
 * (packages/engine/src/message-place.ts).
 */
export const PLACE_KEPT_MS = 10 * 60_000;

/** When the server posted a message (ms): its id is a UUIDv7 from the clock at its insert. NaN for an id made here. */
export const postedAtOf = (id: string) => Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);

const rootById = rowLookup<Message>((m) => m.id, "last");
const lastPosts = new WeakMap<readonly Pick<Message, "id">[], string | null>();

/**
 * The id of the message the server posted last, wherever its place (one placed before its post, `PLACE_KEPT_MS`, sits
 * above what came after it). Messages still on their way (`local-…`) are left out.
 */
export function lastPostedId(list: readonly Pick<Message, "id">[] | undefined): string | undefined {
  if (!list?.length) return;
  const known = lastPosts.get(list);
  if (known !== undefined) return known ?? undefined;
  let last: string | undefined;
  for (const { id } of list) if (!id.startsWith("local-") && (last === undefined || id > last)) last = id;
  lastPosts.set(list, last ?? null);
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
  return ordered([...seen.values()]);
}

type DayRow = { kind: "day"; key: string; iso: string };

export type TimelineItem =
  | DayRow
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

const scratchDate = new Date(0);

/** Same author (person or agent) writing again within 5 minutes: the row collapses under the previous one. */
export function groupsWith(
  prev: { author: Message["author"]; createdAt: string } | null | undefined,
  author: Message["author"],
  createdAt: string,
  elapsed?: number | null,
) {
  if (!prev || elapsed === null) return false;
  if (prev.author.type !== author.type || prev.author.id !== author.id) return false;
  const gap = elapsed ?? Date.parse(createdAt) - Date.parse(prev.createdAt);
  return gap >= 0 && gap < GROUP_WINDOW_MS;
}

const dateKey = () => `${scratchDate.getFullYear()}-${scratchDate.getMonth()}-${scratchDate.getDate()}`;

export const dayKeyOfMs = (ms: number) => {
  scratchDate.setTime(ms);
  return dateKey();
};

/** Elapsed time since the preceding visible row, or null across a local day divider.
 * A pending send can go back across midnight. Parse each timestamp only once. */
export function timelineDays(rows: { push(row: DayRow): void }) {
  let last: number | undefined,
    previous = 0;
  return ({ createdAt: iso, local }: Pick<Message, "createdAt" | "local">) => {
    const ms = Date.parse(iso);
    const gap = ms - previous;
    previous = ms;
    // Compare local calendar fields without allocating a key for every message.
    scratchDate.setTime(ms);
    const day = (scratchDate.getFullYear() * 12 + scratchDate.getMonth()) * 32 + scratchDate.getDate();
    if (Object.is(day, last)) return gap;
    const key = `day-${dateKey()}${local === "pending" ? "-pending" : ""}`;
    rows.push({ kind: "day", key, iso });
    last = day;
    return null;
  };
}

/** Choose visible row keys before opening a day or grouping rows in either client. */
export function timelineRowKeys(messages: readonly Message[]) {
  const answered = answeredNotices(messages);
  const settled = settledNotices(messages);
  const posted = new Set<string>();
  if (messages.some((m) => m.local)) for (const m of messages) if (!m.local && m.clientId) posted.add(messageKey(m));
  const used = new Set<string>();
  const hidden = (m: Message) =>
    isRoutineCall(m) ||
    isAnsweredNotice(m, answered) ||
    isAgentOnlyNotice(m.meta) ||
    settled.has(m.id) ||
    Boolean(m.local && m.clientId && posted.has(messageKey(m)));
  const keyOf = (m: Message) => {
    if (hidden(m)) return null;
    if (!m.clientId) return m.id;
    const key = messageKey(m);
    // The server can accept the same client id again after its seven-day claim expires.
    if (used.has(key)) return m.id;
    used.add(key);
    return key;
  };
  return Object.assign(keyOf, { hidden });
}

/**
 * The rows of the channel: day dividers, messages (grouped when the same
 * author writes again within 5 minutes), approval cards at the time they
 * were asked, and live agent runs at the end.
 */
export function buildTimeline(
  messages: Message[],
  approvals: Approval[],
  runs: LiveRun[],
  breaksGroupAfter?: (m: Message) => boolean,
): TimelineItem[] {
  const orderedMessages = ordered(messages);
  const orderedApprovals = ordered(approvals);
  const out: TimelineItem[] = [];
  const advance = timelineDays(out);
  const quotes = new Map<string, ReplyRef>();
  const rowKey = timelineRowKeys(orderedMessages);
  let lastShown: Message | null = null;
  let previousStandalone = false;

  // An approval breaks grouping but does not displace the previous message for quotes.
  let mi = 0,
    ai = 0;
  for (;;) {
    const m = orderedMessages[mi],
      a = orderedApprovals[ai];
    if (a && (!m || byTime(a, m) < 0)) {
      ai++;
      advance(a);
      out.push({ kind: "approval", key: a.id, approval: a });
      previousStandalone = true;
      continue;
    }
    if (!m) break;
    mi++;
    const key = rowKey(m);
    if (key === null) continue;
    const gap = advance(m);
    // A routine's answer (or an automatic line: a notice) always shows its own header, and nothing groups under it.
    const routine = Boolean(routineReplyOf(m)) || isEventLine(m.meta);
    const quote = replyOf(m.meta);
    const id = m.threadId;
    let context: ReplyRef | undefined;
    if (id && lastShown && lastShown.threadId !== id && lastShown.id !== id && quote?.messageId !== id) {
      context = quotes.get(id);
      if (!context) {
        const root = rootById(orderedMessages, id);
        if (root && !rowKey.hidden(root)) {
          context = { ...messageQuote(root, ""), threadId: null };
          quotes.set(id, context);
        }
      }
    }
    const grouped =
      !context &&
      !quote &&
      !routine &&
      !previousStandalone &&
      !isTalkerReply(m.meta) &&
      groupsWith(lastShown, m.author, m.createdAt, gap) &&
      !(lastShown && breaksGroupAfter?.(lastShown));
    out.push({ kind: "message", key, message: m, grouped, ...(context && { context }) });
    previousStandalone = routine;
    lastShown = m;
  }
  for (const run of runs) out.push({ kind: "run", key: `run-${run.runId}`, run });
  return out;
}
