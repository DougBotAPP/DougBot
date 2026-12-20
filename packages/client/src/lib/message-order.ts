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

/** Adds (or replaces) a message in a list, keeping it ordered and without duplicates. */
export function upsertMessage(list: Message[] | undefined, message: Message): Message[] {
  if (!list || list.length === 0) return [message];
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
    return [...rest, message].sort(byTime);
  }
  if (existing !== -1) {
    const prevOk = existing === 0 || byTime(list[existing - 1] as Message, message) <= 0;
    const nextOk = existing === len - 1 || byTime(message, list[existing + 1] as Message) <= 0;
    if (prevOk && nextOk) {
      const next = list.slice();
      next[existing] = message;
      return next;
    }
    const next = list.slice(0, existing).concat(list.slice(existing + 1));
    return insertSorted(next, message);
  }
  // Fast path: 99% of incoming live messages append at the end in O(1) comparison.
  if (byTime(list[len - 1] as Message, message) <= 0) {
    const next = list.slice();
    next.push(message);
    return next;
  }
  return insertSorted(list.slice(), message);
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
