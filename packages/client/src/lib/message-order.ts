import type { Message } from "../api/types";

type Timed = { createdAt: string; id: string; local?: Message["local"] };

/**
 * A message on its way (`local: "pending"`) was sent just now: after everything the server has, whatever the two
 * clocks say. By time alone, my first of two quick messages, once the server has it (its clock, later than mine),
 * would move under the second still on its way, and back when that one lands.
 */
const sending = (m: Timed) => (m.local === "pending" ? 1 : 0);

export const byTime = (a: Timed, b: Timed) =>
  sending(a) - sending(b) ||
  (a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : a.createdAt < b.createdAt ? -1 : 1);

type MessageAppendLineage = { base: readonly Message[]; baseLen: number; added: Message };
const MESSAGE_APPEND_LINEAGE = new WeakMap<readonly Message[], MessageAppendLineage>();
type ChronoOrderedMeta = { len: number; firstAt: string; lastAt: string };
const CHRONO_ORDERED = new WeakMap<readonly unknown[], ChronoOrderedMeta>();

/** Marks `list` as known non-decreasing by `createdAt` (with no trailing `local: "pending"` messages). */
export function recordChronoOrdered(list: readonly Pick<Message, "createdAt" | "local">[]): void {
  const len = list.length;
  if (len > 0 && list[len - 1]?.local === "pending") return;
  CHRONO_ORDERED.set(list, {
    len,
    firstAt: len > 0 ? (list[0]?.createdAt ?? "") : "",
    lastAt: len > 0 ? (list[len - 1]?.createdAt ?? "") : "",
  });
}

/** True iff `list` was recorded as chronologically ordered by `createdAt` and its length/endpoints have not changed. */
export function isChronoOrdered(list: readonly { createdAt: string }[]): boolean {
  const meta = CHRONO_ORDERED.get(list);
  if (!meta || meta.len !== list.length) return false;
  if (meta.len === 0) return true;
  return list[0]?.createdAt === meta.firstAt && list[meta.len - 1]?.createdAt === meta.lastAt;
}

/** Records that `next` is `base` (at its current length) with `added` appended at the tail. */
export function recordMessageAppend(next: readonly Message[], base: readonly Message[], added: Message): void {
  MESSAGE_APPEND_LINEAGE.set(next, { base, baseLen: base.length, added });
}

/** Returns `{ base, added }` when `list` was created by appending one message to `base` and neither changed length. */
export function getMessageAppendLineage(list: readonly Message[]): { base: readonly Message[]; added: Message } | null {
  const entry = MESSAGE_APPEND_LINEAGE.get(list);
  if (!entry) return null;
  if (entry.base.length !== entry.baseLen || list.length !== entry.baseLen + 1 || list[entry.baseLen] !== entry.added) {
    return null;
  }
  return { base: entry.base, added: entry.added };
}

/** Adds (or replaces) a message in a list, keeping it ordered and without duplicates. */
export function upsertMessage(list: Message[] | undefined, message: Message): Message[] {
  if (!list || list.length === 0) {
    const out = [message];
    recordChronoOrdered(out);
    return out;
  }
  const len = list.length;
  let existing = -1;
  let sorted = true;
  for (let i = 0; i < len; i++) {
    const cur = list[i] as Message;
    if (cur.id === message.id) existing = i;
    if (i > 0 && byTime(list[i - 1] as Message, cur) > 0) sorted = false;
  }
  if (!sorted) {
    const rest = existing === -1 ? list : list.filter((m) => m.id !== message.id);
    const out = [...rest, message].sort(byTime);
    recordChronoOrdered(out);
    return out;
  }
  if (existing !== -1) {
    const prevOk = existing === 0 || byTime(list[existing - 1] as Message, message) <= 0;
    const nextOk = existing === len - 1 || byTime(message, list[existing + 1] as Message) <= 0;
    if (prevOk && nextOk) {
      const next = list.slice();
      next[existing] = message;
      recordChronoOrdered(next);
      return next;
    }
    const next = list.slice(0, existing).concat(list.slice(existing + 1));
    const out = insertSorted(next, message);
    recordChronoOrdered(out);
    return out;
  }
  // Fast path: 99% of incoming live messages append at the end in O(1) comparison.
  if (byTime(list[len - 1] as Message, message) <= 0) {
    const next = list.slice();
    next.push(message);
    recordMessageAppend(next, list, message);
    recordChronoOrdered(next);
    return next;
  }
  const out = insertSorted(list.slice(), message);
  recordChronoOrdered(out);
  return out;
}

/** Inserts `message` into a mutable already-sorted list using binary search (O(log N) comparisons). */
function insertSorted(sorted: Message[], message: Message): Message[] {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (byTime(sorted[mid] as Message, message) <= 0) lo = mid + 1;
    else hi = mid;
  }
  sorted.splice(lo, 0, message);
  return sorted;
}

/**
 * A list read again from the server, keeping my messages of the list before that are still on their way or wait to
 * go out (`waits`, by `clientId`) while the server doesn't have them (no message of its with their `clientId`). One
 * the server refused goes with the read. `start` is the list when the read began: a message that came live while it
 * was on its way (in `before`, not in `start`) is kept too, since a read made before it was written lacks it.
 */
export function withLocalCopies(
  read: Message[],
  before: Message[] | undefined,
  waits: (clientId: string | null | undefined) => boolean,
  start?: Message[],
): Message[] {
  const written = new Set(read.map((m) => m.clientId));
  const readIds = new Set(read.map((m) => m.id));
  const had = new Set((start ?? []).map((m) => m.id));
  const kept = (before ?? []).filter((m) =>
    m.local
      ? (m.local === "pending" || waits(m.clientId)) && !written.has(m.clientId)
      : !had.has(m.id) && !readIds.has(m.id),
  );
  return kept.length === 0 ? read : [...read, ...kept].sort(byTime);
}
