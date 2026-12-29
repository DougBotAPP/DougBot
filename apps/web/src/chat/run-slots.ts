import { browserSteps, isQuiet, type LiveRun } from "@dougbot/client";
import { waitsForWords } from "@dougbot/client/lib/activity";
import { isMediaAfterReply } from "@dougbot/client/lib/media";
import type { TimelineItem } from "@dougbot/client/lib/timeline";
import { makingMedia } from "@dougbot/client/lib/work";

/**
 * One block per agent answer, from "pensando" to the final message, at the end of the conversation, where its message
 * is posted. Each lives under a key that never changes. A "pensando…" guessed on send hands its key to the real run that
 * replaces it, and the final message is rendered under the same key, so React keeps a drawn block's element: no
 * remount, no flash, no height jump.
 */
export interface RunSlot {
  key: string;
  runId: string;
  agentId: string;
  provisional: boolean;
  /** When its run left the live store (it waits there for its message to land). */
  goneAt: number | null;
}

export interface SlotRun {
  runId: string;
  agentId: string;
  provisional?: boolean;
}

/** How long a finished block waits for its message (normally a frame or two). */
export const SLOT_HOLD_MS = 4000;

export const slotKeyOf = (runId: string) => `run:${runId}`;

const sameOwner = (s: RunSlot, r?: SlotRun) =>
  s.runId === r?.runId && s.agentId === r.agentId && s.provisional === !!r.provisional;

/**
 * The next blocks, in order. `live` are the runs on screen now (oldest first); `landed(runId)`: its
 * final message is in the timeline (it takes the block's place); `expected(runId)`: its message is on
 * its way (the block holds until it lands). A run that ends with nothing to show goes at once.
 * `taken(key)`: a key the view still draws something under (a landed message keeps its block's key), which a new
 * block never takes.
 */
export function nextSlots(
  prev: RunSlot[],
  live: SlotRun[],
  opts: {
    landed: (runId: string) => boolean;
    expected: (runId: string) => boolean;
    now: number;
    taken?: (key: string) => boolean;
  },
): RunSlot[] {
  // A new message often leaves all live rows untouched.
  if (prev.length === live.length && prev.every((s, i) => s.goneAt === null && sameOwner(s, live[i]))) return prev;

  // Reserve exact matches before pairing the remaining runs and guesses FIFO, independently per agent.
  const fresh = new Map<string, SlotRun>();
  for (const r of live) fresh.set(r.runId, r);
  let orphan = false;
  const claims = prev.map((s) => {
    const r = fresh.get(s.runId);
    if (r) fresh.delete(s.runId);
    else if (s.provisional) orphan = true;
    return r;
  });
  if (orphan && fresh.size) {
    const waiting = new Map<string, number[]>();
    for (let i = prev.length - 1; i >= 0; i--) {
      const s = prev[i];
      if (!s?.provisional || claims[i]) continue;
      const stack = waiting.get(s.agentId);
      if (stack) stack.push(i);
      else waiting.set(s.agentId, [i]);
    }
    for (const r of fresh.values()) {
      const i = waiting.get(r.agentId)?.pop();
      if (i === undefined) continue;
      claims[i] = r;
      fresh.delete(r.runId);
    }
  }
  const out: RunSlot[] = [];
  const place = (r: SlotRun, key: string) =>
    out.push({ key, runId: r.runId, agentId: r.agentId, provisional: !!r.provisional, goneAt: null });
  for (const [i, s] of prev.entries()) {
    const r = claims[i];
    if (r) place(r, s.key);
    else if (!s.provisional && !opts.landed(s.runId)) {
      const goneAt = s.goneAt ?? opts.now;
      if (opts.now - goneAt < SLOT_HOLD_MS && opts.expected(s.runId)) out.push({ ...s, goneAt });
    }
  }
  if (!fresh.size) return out;
  // A repeated guess cannot use the key its predecessor handed to a real reply.
  const used = new Set(out.map((s) => s.key));
  for (const r of fresh.values()) {
    const base = slotKeyOf(r.runId);
    let key = base;
    for (let n = 2; used.has(key) || opts.taken?.(key); n++) key = `${base}:${n}`;
    used.add(key);
    place(r, key);
  }
  return out;
}

/** Later arrivals must never extend the first missing reply's wait. */
export function slotDeadline(slots: readonly RunSlot[]) {
  let at = Infinity;
  for (const s of slots) if (s.goneAt !== null) at = Math.min(at, s.goneAt + SLOT_HOLD_MS);
  return at;
}

/** Transfers keep the same key. Only the run that last owned a disappearing block can land a reply. */
export function slotChanges(before: readonly RunSlot[], after: readonly RunSlot[]) {
  const keys = new Set(after.map((s) => s.key));
  const gone = new Set<string>();
  for (const s of before) if (!keys.delete(s.key)) gone.add(s.runId);
  return { newBlock: keys.size > 0, gone };
}

/** Only the last non-sticker reply can inherit a live key. */
export function timelineIndex(items: TimelineItem[]) {
  const messages = [];
  // Local sends can have different row keys and message ids. Fill both backwards so a duplicate
  // resolves to its first position, like findIndex, without probing each map twice.
  const keys = new Map<string, number>();
  const ids = new Map<string, number>();
  for (let at = items.length - 1; at >= 0; at--) {
    const item = items[at];
    if (!item) continue;
    keys.set(item.key, at);
    if (item.kind === "message") ids.set(item.message.id, at);
  }
  const lastByRun = new Map<string, string>();
  for (const item of items) {
    if (item.kind !== "message") continue;
    const m = item.message;
    messages.push(m);
    if (m.agentRunId && !isMediaAfterReply(m.meta)) lastByRun.set(m.agentRunId, item.key);
  }
  const rowKeys = { length: items.length, indexOf: (key: string) => keys.get(key) ?? -1 };
  return { items, messages, keys, ids, lastByRun, rowKeys };
}

export function blockKeyFor(
  run: string | null,
  row: string,
  last: ReadonlyMap<string, string>,
  live: ReadonlySet<string>,
  keys: ReadonlyMap<string, string>,
) {
  return run && last.get(run) === row && !live.has(run) ? keys.get(run) : undefined;
}

/** Same blocks (keys and runs) in the same order. */
export const sameSlots = (a: RunSlot[], b: RunSlot[]) =>
  a === b ||
  (a.length === b.length && a.every((s, i) => s.key === b[i]?.key && s.goneAt === b[i]?.goneAt && sameOwner(s, b[i])));

/**
 * The blocks in the order they draw: every agent at work has its own, and the ones still at work (`waiting`) stay last,
 * after one that ended badly; each group keeps its order.
 */
export function waitingLast<S extends Pick<RunSlot, "runId">>(
  slots: readonly S[],
  waiting: (runId: string) => boolean,
) {
  const ready: S[] = [],
    pending: S[] = [];
  for (const slot of slots) (waiting(slot.runId) ? pending : ready).push(slot);
  return pending.length ? ready.concat(pending) : ready;
}

/**
 * Its block is in the conversation: it ended badly, or it has something to show while it works (its browser card, the
 * picture it is making, "sem notícias · Atualizar" on a run gone quiet, its reply as it is written: `agent.draft`). Otherwise the bar above the composer speaks for it: its face, what it
 * does now, for how long, and its stop. Its words show whole, once its message is posted.
 */
export const rowShows = (r: LiveRun, now: number) =>
  !waitsForWords(r) ||
  Boolean(r.draft?.text.trim()) ||
  browserSteps(r.work).length > 0 ||
  makingMedia(r) !== null ||
  isQuiet(r, now);
