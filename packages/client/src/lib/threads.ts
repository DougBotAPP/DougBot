import type { ApiClient } from "../api/client";
import type { Actor, Message, ThreadActor, ThreadInfo, ThreadStartMeta } from "../api/types";
import { plainLine } from "./markdown";

export { timeSpan } from "./format";

/**
 * Threads in the web (ADR 0029): the range suggested by "Criar thread a partir daqui", the
 * selection model of "Ajustar trecho", and what the channel shows for each
 * thread (context marks, closed lines). Pure functions; the components are in
 * components/threads.
 */

/** First appearance of each face. An app has no workspace avatar (ADR 0251). */
export function threadFaces(participants: readonly ThreadActor[], limit = Infinity): Actor[] {
  const people: Actor[] = [];
  const seen = new Set<string>();
  for (const { type, id } of participants) {
    if (people.length >= limit) break;
    if (!id || type === "app") continue;
    const key = `${type}:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    people.push({ type, id });
  }
  return people;
}

/** Never resolve an app's id as a person in the workspace. */
export const threadAuthor = (a: ThreadActor): Actor =>
  a.type === "app" ? { type: "person", id: "" } : { type: a.type, id: a.id ?? "" };

/** A pause longer than this ends the suggested range (the subject probably changed). */
export const SUGGEST_GAP_MS = 15 * 60_000;
/** The most messages a suggestion takes; the person can extend it in "Ajustar trecho". */
export const SUGGEST_MAX = 50;

/** `meta.threadStart` of a thread's root made from a range, when it is one. */
export function threadStartOf(meta: Message["meta"]): ThreadStartMeta | null {
  const start = meta?.threadStart;
  if (!start || typeof start !== "object") return null;
  const s = start as Partial<ThreadStartMeta>;
  if (typeof s.firstMessageId !== "string" || typeof s.lastMessageId !== "string") return null;
  return {
    title: typeof s.title === "string" ? s.title : "",
    contextChannelId: typeof s.contextChannelId === "string" ? s.contextChannelId : "",
    firstMessageId: s.firstMessageId,
    lastMessageId: s.lastMessageId,
    count: typeof s.count === "number" ? s.count : 0,
    moved: s.moved === true,
    movedCount: typeof s.movedCount === "number" ? s.movedCount : 0,
  };
}

/** Read the saved range in database order. Older servers only expose conversation pages. */
export async function loadThreadRange(api: ApiClient, orgId: string, thread: ThreadInfo): Promise<Message[]> {
  const ctx = thread.context;
  if (!ctx) return [];
  if (ctx.direct && api.threads?.context) return api.threads.context(orgId, thread.id);
  if (ctx.moved) {
    // Only those before the root: a thread's read holds its latest replies, and these are its oldest.
    const all = await api.chat.messages(orgId, thread.channelId, {
      threadId: thread.id,
      before: thread.createdAt,
      limit: 200,
    });
    return all.filter((m) => m.id !== thread.id && m.createdAt < thread.createdAt);
  }
  let list = await api.chat.messages(orgId, ctx.channelId, { limit: 200 });
  for (let page = 1; page < 5 && !list.some((m) => m.id === ctx.firstMessageId); page++) {
    const oldest = list[0];
    if (!oldest) break;
    const older = await api.chat.messages(orgId, ctx.channelId, { before: oldest.createdAt, limit: 200 });
    if (older.length === 0) break;
    list = [...older, ...list];
  }
  const from = list.findIndex((m) => m.id === ctx.firstMessageId);
  const to = list.findIndex((m) => m.id === ctx.lastMessageId);
  if (from < 0 || to < from) return [];
  const excluded = new Set(ctx.excludedMessageIds);
  return list.slice(from, to + 1).filter((m) => !excluded.has(m.id) && m.id !== thread.id && !m.meta?.threadStart);
}

/** Adjusting a moved range can take messages newer than the marker. Only older servers require a time cutoff. */
export function threadReplyFilter(thread: ThreadInfo, range?: Message[]) {
  const moved = thread.context?.moved && range ? new Set(range.map((m) => m.id)) : null;
  return (m: Message) => {
    if (!thread.context || m.local) return true;
    if (m.id === thread.id) return false;
    return !thread.context.moved || (moved ? !moved.has(m.id) : m.createdAt > thread.createdAt);
  };
}

/** What a range can hold: top-level messages already saved (no thread markers, no unsent ones). */
const candidate = (m: Message) => !m.threadId && !m.local && !threadStartOf(m.meta);
export const rangeCandidates = (list: Message[]) => list.filter(candidate);

/**
 * "Criar thread a partir daqui": the clicked message starts the range ("a
 * partir daqui"), and it runs forward over the conversation that follows
 * without a pause longer than `SUGGEST_GAP_MS`, up to `SUGGEST_MAX`
 * messages. A simple heuristic on purpose (no model): the toast offers
 * "Ajustar" right away, and the selection there shows exactly what went in.
 */
export function suggestRange(
  list: Message[],
  fromId: string,
  options: { gapMs?: number; max?: number } = {},
): { firstId: string; lastId: string; ids: string[] } | null {
  const gap = options.gapMs ?? SUGGEST_GAP_MS;
  const max = options.max ?? SUGGEST_MAX;
  const ids: string[] = [];
  let last: Message | undefined;
  for (const m of list) {
    if ((!last && m.id !== fromId) || !candidate(m)) continue;
    if (last && Date.parse(m.createdAt) - Date.parse(last.createdAt) > gap) break;
    ids.push(m.id);
    last = m;
    if (ids.length >= max) break;
  }
  return last ? { firstId: fromId, lastId: last.id, ids } : null;
}

/** A thread's name: its title, else its first message in plain words. */
export const threadTitle = (t: Pick<ThreadInfo, "title" | "rootText">) => t.title?.trim() || plainLine(t.rootText);

// ── "Ajustar trecho": the selection on the channel ───────────────────────────

/** Start (`a`), end (`b`) and what is left out in between. */
export interface RangeSelection {
  a: string;
  b: string;
  excluded: ReadonlySet<string>;
}

export interface SelectionInfo {
  /** Indexes of the start and the end in the list. */
  ia: number;
  ib: number;
  range: Message[];
  included: Message[];
  left: Message[];
  count: number;
  from: string | null;
  to: string | null;
}

const indexOf = (list: Message[], id: string) => list.findIndex((m) => m.id === id);

export function selectionInfo(list: Message[], sel: RangeSelection): SelectionInfo {
  const ia = indexOf(list, sel.a);
  const ib = indexOf(list, sel.b);
  const range = ia >= 0 && ib >= ia ? list.slice(ia, ib + 1) : [];
  const included: Message[] = [],
    left: Message[] = [];
  for (const row of range) (sel.excluded.has(row.id) ? left : included).push(row);
  return {
    ia,
    ib,
    range,
    included,
    left,
    count: included.length,
    from: included[0]?.createdAt ?? null,
    to: included.at(-1)?.createdAt ?? null,
  };
}

/** Exclusions only inside the range (moving an edge drops the ones that fell out). */
function clampExcluded(list: Message[], a: string, b: string, excluded: ReadonlySet<string>): Set<string> {
  if (!excluded.size) return new Set();
  const ia = indexOf(list, a),
    ib = indexOf(list, b);
  const inside = new Set<string>();
  for (let i = ia; i >= 0 && i <= ib; i++) {
    const id = (list[i] as Message).id;
    if (excluded.has(id)) inside.add(id);
  }
  // The update request retains the order in which the user excluded rows.
  return new Set([...excluded].filter((id) => inside.has(id)));
}

/**
 * A tap on a row: before the range moves the start there, after it moves the
 * end, inside it toggles the row in or out.
 */
export function pickRow(list: Message[], sel: RangeSelection, id: string): RangeSelection {
  const j = indexOf(list, id);
  const ia = indexOf(list, sel.a);
  const ib = indexOf(list, sel.b);
  if (j < 0) return sel;
  if (j < ia) return { ...sel, a: id };
  if (j > ib) return { ...sel, b: id };
  const excluded = new Set(sel.excluded);
  if (excluded.has(id)) excluded.delete(id);
  else excluded.add(id);
  return { ...sel, excluded };
}

/** Drags an edge to a row; it never crosses the other edge. */
export function moveEdge(list: Message[], sel: RangeSelection, edge: "a" | "b", id: string): RangeSelection {
  const j = indexOf(list, id);
  if (j < 0) return sel;
  let target = id;
  if (edge === "a" && j > indexOf(list, sel.b)) target = sel.b;
  if (edge === "b" && j < indexOf(list, sel.a)) target = sel.a;
  if (sel[edge] === target) return sel;
  const next = { ...sel, [edge]: target };
  return { ...next, excluded: clampExcluded(list, next.a, next.b, sel.excluded) };
}

/** Arrow keys on an edge: one row up (-1) or down (+1). */
export function stepEdge(list: Message[], sel: RangeSelection, edge: "a" | "b", delta: -1 | 1): RangeSelection {
  const j = indexOf(list, sel[edge]) + delta;
  const row = list[Math.max(0, Math.min(list.length - 1, j))];
  return row ? moveEdge(list, sel, edge, row.id) : sel;
}

/**
 * Left-out rows collapse to one line; consecutive ones share it. Returns the
 * first row of each run (with the whole run) and the rows hidden under it.
 * Rows in `open` were expanded by the person and stay as they are.
 */
export function excludedRuns(list: Message[], sel: RangeSelection, open: ReadonlySet<string> = new Set()) {
  const heads = new Map<string, Message[]>();
  const hidden = new Set<string>();
  const end = indexOf(list, sel.b);
  let run: Message[] | undefined;
  for (let i = indexOf(list, sel.a); i >= 0 && i <= end; i++) {
    const m = list[i] as Message;
    if (!sel.excluded.has(m.id) || open.has(m.id)) run = undefined;
    else if (!run) {
      run = [m];
      heads.set(m.id, run);
    } else {
      run.push(m);
      hidden.add(m.id);
    }
  }
  return { heads, hidden };
}

/** The selection a thread's context starts from (what is in the list between its first and last). */
export function selectionOf(list: Message[], ctx: ThreadInfo["context"]): RangeSelection | null {
  if (!ctx) return null;
  if (indexOf(list, ctx.firstMessageId) < 0 || indexOf(list, ctx.lastMessageId) < 0) return null;
  return {
    a: ctx.firstMessageId,
    b: ctx.lastMessageId,
    excluded: clampExcluded(list, ctx.firstMessageId, ctx.lastMessageId, new Set(ctx.excludedMessageIds)),
  };
}

// ── What the channel shows ─────────────────────────────────────────────────

/**
 * Messages of this channel that are the context of a thread (still in the
 * channel): they get the quiet mark in the gutter. `list` is the channel's
 * top-level timeline, oldest first.
 */
export function contextMarks(threads: ThreadInfo[], list: Message[], channelId: string): Set<string> {
  const marks = new Set<string>();
  // Index only requested boundaries. Pages may overlap, so the first occurrence wins.
  const contexts = [];
  const ends = new Map<string, number>();
  for (const { context: c, state } of threads) {
    if (!c || c.moved || c.channelId !== channelId || state === "archived") continue;
    contexts.push(c);
    ends.set(c.firstMessageId, -1);
    ends.set(c.lastMessageId, -1);
  }
  if (!contexts.length) return marks;
  let missing = ends.size;
  for (let i = 0; i < list.length && missing; i++) {
    const m = list[i] as Message;
    const id = m.id;
    if (ends.get(id) === -1 && candidate(m)) {
      ends.set(id, i);
      missing--;
    }
  }
  // At most a page of visits needs no index. Beyond it, skip processed
  // positions. Local exclusions stay reachable for later ranges.
  let budget = list.length;
  let next: Uint32Array | undefined;
  for (const c of contexts) {
    const first = ends.get(c.firstMessageId) as number,
      last = ends.get(c.lastMessageId) as number;
    if (first < 0 || last < first) continue;
    const excluded = c.excludedMessageIds;
    const skip = excluded.length ? new Set(excluded) : undefined;
    budget -= last - first + 1;
    if (budget < 0) {
      next ??= new Uint32Array(list.length);
      markOverlap(first, last, list, marks, skip, next);
      continue;
    }
    for (let i = first; i <= last; i++) {
      const m = list[i] as Message;
      const id = m.id;
      if (!skip?.has(id) && candidate(m)) marks.add(id);
    }
  }
  return marks;
}

function markOverlap(
  first: number,
  last: number,
  list: Message[],
  marks: Set<string>,
  skip: Set<string> | undefined,
  next: Uint32Array,
) {
  for (let i = unmarked(next, first); i <= last; i = unmarked(next, i + 1)) {
    const m = list[i] as Message;
    const id = m.id;
    if (skip?.has(id)) continue;
    if (candidate(m)) marks.add(id);
    next[i] = i + 1;
  }
}

function unmarked(next: Uint32Array, i: number) {
  while (next[i]) {
    const after = next[i] as number;
    const jump = next[after] || after;
    next[i] = jump;
    i = jump;
  }
  return i;
}

/**
 * What the channel hides because of threads: the replies of closed and
 * archived threads (a closed one is one line; an archived one isn't shown),
 * archived roots, and the replies of threads made from a range (those live in
 * the thread view, not in the channel).
 */
export function hiddenByThreads(threads: ThreadInfo[], list: Message[]) {
  const collapsed = new Set(threads.filter((t) => t.state !== "open").map((t) => t.id));
  const archived = new Set(threads.filter((t) => t.state === "archived").map((t) => t.id));
  let fromRange: Set<string> | undefined;
  return (m: Message) => {
    if (archived.has(m.id)) return true;
    if (!m.threadId) return false;
    if (collapsed.has(m.threadId)) return true;
    fromRange ??= new Set(list.filter((row) => threadStartOf(row.meta)).map((row) => row.id));
    return fromRange.has(m.threadId);
  };
}

/**
 * Closed by itself when the run that answered there ended with nothing waiting (ADR 0261 addendum of 2026-12-02), not
 * by a person: its first message stays in the channel with the closed line under it, and any reply reopens it.
 */
export const closedByItself = (t: Pick<ThreadInfo, "state" | "closedBy">) => t.state === "closed" && !t.closedBy;

/** The chip a thread shows: what it waits on or how it is, never a colored dot. */
export type ThreadStatus = "needsYou" | "working" | "open" | "closed" | "archived";
export function threadStatus(t: Pick<ThreadInfo, "state" | "working" | "needsYou">): ThreadStatus {
  if (t.state === "archived") return "archived";
  if (t.state === "closed") return "closed";
  if (t.needsYou) return "needsYou";
  if (t.working) return "working";
  return "open";
}

/**
 * Messages a thread holds, for the lines and rows ("12 mensagens"). Plain
 * thread: its root and replies. Made from a range: the range and the replies
 * (its root is only the marker); moved messages are replies already.
 */
export const threadMessageCount = (t: Pick<ThreadInfo, "replyCount" | "context">) =>
  !t.context ? t.replyCount + 1 : t.context.moved ? t.replyCount : t.context.count + t.replyCount;
