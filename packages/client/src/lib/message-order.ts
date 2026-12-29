import { compareUtc } from "@dougbot/ui/session-roots";
import { replaceEqualDeep } from "@tanstack/react-query";
import type { Message } from "../api/types";
import { partitionPoint } from "./row-lookup";

/** The server claims each client id per person. Keep this identity when its optimistic row is confirmed. */
export function messageKey(m: Pick<Message, "id" | "clientId" | "author">) {
  return m.clientId ? `c:${m.author.type}:${m.author.id?.length ?? -1}:${m.author.id}${m.clientId}` : m.id;
}

type Timed = { createdAt: string; id: string; local?: Message["local"] };

/**
 * A message on its way (`local: "pending"`) was sent just now: after everything the server has, whatever the two
 * clocks say. By time alone, my first of two quick messages, once the server has it (its clock, later than mine),
 * would move under the second still on its way, and back when that one lands.
 */
const sending = (m: Timed) => (m.local === "pending" ? 1 : 0);

// Preserve microseconds in server UTC timestamps. Older imports may carry a local offset.
// Database timestamps carry up to six fractional digits. Date.parse drops the last three.
export const microsAt = (iso: string) =>
  Date.parse(iso) * 1000 + Number(/\.\d{3}(\d{1,3})/.exec(iso)?.[1]?.padEnd(3, "0") ?? 0);
export const chronological = (a: { createdAt: string }, b: { createdAt: string }) =>
  a.createdAt.endsWith("Z") && b.createdAt.endsWith("Z")
    ? compareUtc(a.createdAt, b.createdAt)
    : microsAt(a.createdAt) - microsAt(b.createdAt);

export const byTime = (a: Timed, b: Timed) =>
  sending(a) - sending(b) || chronological(a, b) || a.id.localeCompare(b.id);

/** Most incoming pages are already ordered. Sort a copy only when a pair crosses. */
export function ordered<T extends Timed>(list: T[]): T[] {
  for (let i = 1; i < list.length; i++)
    if (byTime(list[i - 1] as T, list[i] as T) > 0) return list.slice().sort(byTime);
  return list;
}

// Successive immutable pages can hand off one index. Older snapshots rebuild it
// if they branch. A null value means more than one row has the same id.
type PageIndex = { rows: Map<string, Message | null>; local: boolean; parent?: WeakSet<Message[]> };
const inserted = new WeakMap<Message[], PageIndex>();

export function mayHaveLocal(page: Message[]) {
  return inserted.get(page)?.local ?? true;
}

/** An insertion already shares every untouched row, including those shifted by a late arrival. */
export function shareMessagePage(previous: unknown, next: unknown) {
  if (
    Array.isArray(previous) &&
    Array.isArray(next) &&
    next.length > previous.length &&
    inserted.get(next)?.parent?.has(previous)
  )
    return next;
  if (previous !== next && Array.isArray(previous) && Array.isArray(next) && previous.length === next.length) {
    // Refetches often return an unchanged page. Copy only on the first edit.
    let result = previous;
    for (let i = 0; i < next.length; i++) {
      const row = replaceEqualDeep(previous[i], next[i]);
      if (row === previous[i]) continue;
      if (result === previous) result = previous.slice();
      result[i] = row;
    }
    return result;
  }
  return replaceEqualDeep(previous, next);
}

/** Replace all prior copies of this id, including overlapping pages, without changing the input. */
export function upsertMessage(list: Message[] = [], message: Message, shareEqual = false): Message[] {
  let index = inserted.get(list);
  if (!index) {
    list = ordered(list);
    index = { rows: new Map(), local: false };
    for (const row of list) {
      index.rows.set(row.id, index.rows.has(row.id) ? null : row);
      if (row.local) index.local = true;
    }
  }
  const old = index.rows.get(message.id);
  if (old === message || (old && shareEqual && replaceEqualDeep(old, message) === old)) {
    inserted.set(list, index);
    return list;
  }
  const next = old === undefined ? list.slice() : list.filter((row) => row.id !== message.id);
  const last = next.at(-1);
  if (!last || byTime(last, message) <= 0) next.push(message);
  else
    next.splice(
      partitionPoint(next, (row) => byTime(row, message) > 0),
      0,
      message,
    );
  inserted.delete(list);
  index.parent = new WeakSet([list]);
  index.rows.set(message.id, message);
  if (message.local) index.local = true;
  inserted.set(next, index);
  return next;
}

/** A live update to a work can overtake a read of its anchor, including when a person continues it. */
export function withLiveWork(read: Message[], start?: Message[], now?: Message[]): Message[] {
  if (now === start || !now?.length || !read.length) return read;
  const previous = new Map<string, Message["longWork"]>();
  for (const m of start ?? []) if (m.longWork) previous.set(m.id, m.longWork);
  const changed = new Map<string, Message["longWork"]>();
  for (const m of now) if (m.longWork && m.longWork !== previous.get(m.id)) changed.set(m.id, m.longWork);
  if (!changed.size) return read;
  return read.map((m) => (changed.has(m.id) ? { ...m, longWork: changed.get(m.id) } : m));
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
  if (!before?.length) return read;
  const live = before !== start;
  if (!live && !before.some((m) => m.local)) return read;
  // A long history can contain thousands of delivery IDs, with just one local send outstanding.
  const locals = new Set<string>();
  for (const m of before) if (m.local && m.clientId) locals.add(m.clientId);
  const written = new Set<string>();
  const known = new Set<string>();
  if (live) for (const m of start ?? []) known.add(m.id);
  for (const m of read) {
    if (m.clientId && locals.has(m.clientId)) written.add(messageKey(m));
    if (live) known.add(m.id);
  }
  const kept = before.filter((m) =>
    m.local
      ? (m.local === "pending" || waits(m.clientId)) && (!m.clientId || !written.has(messageKey(m)))
      : live && !known.has(m.id),
  );
  return kept.length === 0 ? read : ordered([...read, ...kept]);
}
