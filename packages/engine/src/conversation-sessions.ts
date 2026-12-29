import { randomUUID } from "node:crypto";
import type { PubSub } from "@dougbot/adapters";
import {
  and,
  asc,
  type Database,
  desc,
  type Executor,
  eq,
  inArray,
  isNull,
  or,
  prepareSql,
  rowsOf as readRows,
  type SQL,
  schema,
  sql,
} from "@dougbot/db";
import {
  FIRST_SESSION_KEY as FIRST_TAB,
  micros,
  reopenedSpans,
  SPANS_KEPT,
  tabResolver,
} from "@dougbot/ui/session-roots";
import { cached, caches, preparedFor } from "./cache";
import { channelHasAgent, requireChannelAccess } from "./channels";
import { onChatCleared } from "./context/memory-review";
import { ForbiddenError, NotFoundError, ValidationError } from "./errors";
import { publishChannelEvent } from "./events";
import { groupBy } from "./groups";
import { readableBody } from "./message-preview";
import { withReceipts } from "./messages";
import { can } from "./organizations";
import { enqueue } from "./outbox";
import { mainTimelineSql } from "./run-scope";
import { closedRefusal } from "./standing";
import { userNamesOf } from "./user-names";

type SessionSpan = schema.SessionSpan;

/*
 * A conversation's sessions (docs/adr/doug-0056-conversation-sessions.md): "Nova sessão" (the pencil, as "new chat" in
 * a chat app) puts a boundary in a conversation. From then on an agent's run there reads only what came after it (and
 * what a reopened session carries), so it starts fresh; its memory, its skills and the workspace's context stay, since
 * none of them is the conversation. A computer brain starts a new session too (`brains/select.ts` never resumes one
 * from before the boundary). Earlier sessions are kept and listed ("Sessões anteriores"), each reopened to go on.
 *
 * Nothing at work is lost: the runs at work when a session starts (`held_run_ids`) keep the session they started in. A
 * run's window is the session that was current when the run was made, so a run that waits and comes back later still
 * reads what it read before.
 *
 * The pencil clears the conversation for everyone in it (addendum 2026-11-21): a DM between a person and an agent is
 * theirs alone, so there it is that person's new session with that agent; in a channel it is one boundary for all its
 * people and agents, started by whoever may write there (an administrator always) and announced on everyone's screen
 * (`conversation.session`). The session it closes is compacted into knowledge by the `session.compact` job
 * (`session-compaction.ts`): its row in `session_summaries` is written here, with the boundary, in one transaction.
 */

const { conversationSessions, conversationSessionNames, sessionSummaries, messages, agentRuns } = schema;

/** The job that compacts a closed session (`session-compaction.ts`); its dedupe key is the boundary that closed it. */
export const SESSION_COMPACT_JOB = "session.compact";

/** Runs that are still at work: they keep the session they started in. */
const AT_WORK = ["queued", "running", "waiting_input", "waiting_approval"] as const;
/** A session's name: the first thing a person said in it, or the one a person gave its tab, this long at most. */
export const SESSION_TITLE_MAX = 80;
const TITLE_MAX = SESSION_TITLE_MAX;
/** How many sessions the list shows. */
const LIST_MAX = 50;
/** How many messages of an earlier session its view reads. */
const VIEW_MAX = 200;
export interface ConversationSession {
  /** `null`: the conversation's first session, before any boundary. */
  id: string | null;
  startedAt: string;
  /** When the next one started; null for the current one. */
  endedAt: string | null;
  current: boolean;
  /** The first thing a person said in it ("Monta o relatório da semana…"); null while nobody wrote. */
  title: string | null;
  /** The name a person gave its tab (addendum 2026-12-11), shown before any other; null: none. */
  name: string | null;
  /** Visible top-level messages in it (its own stretch and any stretches it reopens). */
  messages: number;
  /** Top-level messages in this session's own stretch alone (0 for an empty reopening). */
  ownMessages: number;
  /** What a reopened session carries from the one it reopened. */
  spans: SessionSpan[];
  /** Runs at work when it started, which go on in the session before. */
  heldRunIds: string[];
  continuesId: string | null;
  /** Who started it with the pencil (null: the first session, or an account that is gone). */
  startedBy: { id: string; name: string } | null;
  /** Its compaction once it closed ("Sessões anteriores"); null for the current one. */
  summary: SessionSummaryView | null;
}

/** A closed session's summary as the apps show it. `pending`: being written (or retried). */
export interface SessionSummaryView {
  status: "pending" | "done" | "empty" | "failed";
  title: string | null;
  text: string | null;
  decisions: string[];
  openItems: string[];
  files: string[];
}

/** The window a run in this conversation reads: messages at or after `from`, or inside one of `spans`. */
export interface SessionWindow {
  sessionId: string;
  /** The tab this session belongs to (`first` for the conversation's first tab, or its branch's root session id). */
  tab: string;
  from: Date;
  until: Date | null;
  /** PostgreSQL boundary instants for history queries. JS dates above are millisecond display values. */
  fromIso?: string;
  untilIso?: string;
  spans: SessionSpan[];
  /** Runs at work when it started: their messages belong to the session before. */
  held: string[];
  /** A closed session also owns the work that came back after its end. */
  late?: string[];
}

type Row = typeof conversationSessions.$inferSelect & { iso: string };

/** UTC with all six fractional digits, also for the JSON stretches a tab keeps on reopening. */
export const sessionInstant = (at: SQL) =>
  sql<string>`to_char(${at} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
/**
 * SQL: the run a message counts as for sessions (docs/adr/doug-0056-conversation-sessions.md, addendum 2026-12-18): the
 * run that posted it, the run a `say_now` line spoke for (`meta.sayNow.runId`, posted with no run of its own), or the
 * run a notice came back for (`meta.sessionRun`, `deliverNotice`). The apps read the same (`sessionRunOf`).
 */
export const sessionRunSql = sql`coalesce(${messages.agentRunId}, nullif(${messages.meta}->'sayNow'->>'runId', '')::uuid,
  nullif(${messages.meta}->>'sessionRun', '')::uuid)`;

async function rowsOf(
  db: Executor,
  orgId: string,
  channelId: string | string[],
  selection?: "page" | { id: string | null },
): Promise<Row[]> {
  const page = selection === "page";
  const only = page ? undefined : selection;
  const c = conversationSessions;
  // With no tab names, one visit and its immediate successor suffice for a detail read.
  // Compare the tuple in PostgreSQL so two cuts in the same millisecond stay distinct.
  if (only?.id != null && !UUID_RE.test(only.id)) return [];
  const start = only?.id
    ? sql`(${c.startedAt},${c.id}) >= (
    select started_at,id from ${c} where org_id=${orgId} and channel_id=${channelId} and id=${only.id}
  )`
    : undefined;
  const query = db
    .select({ row: c, iso: sessionInstant(sql`${c.startedAt}`) })
    .from(c)
    .where(
      and(
        eq(c.orgId, orgId),
        typeof channelId === "string" ? eq(c.channelId, channelId) : inArray(c.channelId, channelId),
        start,
      ),
    )
    .orderBy(...(page ? [desc(c.startedAt), desc(c.id)] : [asc(c.startedAt), asc(c.id)]));
  const rows = await (page ? query.limit(LIST_MAX) : only ? query.limit(only.id ? 2 : 1) : query);
  if (page) {
    // Independent sessions cannot disappear or inherit a parent outside the page.
    // Reopenings may do both, so resolve those against the full history.
    if (rows.length === LIST_MAX && rows.some(({ row }) => row.continuesId || row.spans.length))
      return rowsOf(db, orgId, channelId);
    rows.reverse();
  }
  return rows.map(({ row, iso }) => ({ ...row, iso }));
}

function cachedRows(db: Executor, orgId: string, channelId: string) {
  return cached(db, caches.sessions, `${orgId}:${channelId}`, () => rowsOf(db, orgId, channelId));
}

// List, rename and current title must all hide exactly the same empty visits.
// The original boundaries remain authoritative for run ownership and compaction.
async function tabLayout(db: Executor, orgId: string, channelId: string, rows: Row[], named = true) {
  const id = channelId.toLowerCase();
  const hidden = await hiddenVisits(db, orgId, new Map([[id, rows]]));
  return resolveLayout(rows, hidden.get(id) ?? new Set(), named);
}

async function hiddenVisits(db: Executor, orgId: string, visits: Map<string, Row[]>) {
  const candidates: Range[] = [];
  for (const [dm, rows] of visits) {
    for (const [i, row] of rows.entries()) {
      const next = rows[i + 1];
      if (next && (row.continuesId || row.spans.length) && !lateRunsOf(row.heldRunIds, next.heldRunIds).length)
        candidates.push({ dm, slot: i, lo: row.iso, hi: next.iso, skip: row.heldRunIds, closed: next.id });
    }
  }
  const hidden = new Map<string, Set<number>>();
  if (candidates.length) {
    const empty = readRows<{ dm: string; slot: number }>(
      await emptyVisits(db).execute({ orgId, ranges: JSON.stringify(candidates) }),
    );
    for (const { dm, slot } of empty) {
      const set = hidden.get(dm) ?? new Set<number>();
      set.add(slot);
      hidden.set(dm, set);
    }
  }
  return hidden;
}

function resolveLayout(rows: Row[], hidden: Set<number>, named = true) {
  const parents = new Map<string, string | null>();
  const roots = new Map<string, string>();
  if (!hidden.size && !named) return { roots, parents, hidden };
  const visible: Row[] = [];
  for (const [i, row] of rows.entries()) {
    const parent = row.continuesId;
    const continuesId = parent && parents.has(parent) ? (parents.get(parent) ?? null) : parent;
    if (hidden.has(i)) parents.set(row.id, continuesId);
    else if (named) visible.push(continuesId === parent ? row : { ...row, continuesId });
  }
  if (!named) return { roots, parents, hidden };
  const key = tabResolver(visible);
  for (const row of visible) roots.set(row.id, key(row));
  for (const [id, parent] of parents) roots.set(id, parent ? (roots.get(parent) ?? parent) : FIRST_TAB);
  return { roots, hidden, parents };
}

/** The names people gave the conversation's tabs, by tab. */
async function tabNamesOf(db: Executor, orgId: string, channelId: string): Promise<Map<string, string>> {
  return (await tabNamesByChannel(db, orgId, [channelId])).get(channelId.toLowerCase()) ?? new Map();
}

async function tabNamesByChannel(db: Executor, orgId: string, ids: string[]) {
  const names = new Map<string, Map<string, string>>();
  if (!ids.length) return names;
  const t = conversationSessionNames;
  const rows = await db
    .select({ channel: t.channelId, tab: t.tab, title: t.title })
    .from(t)
    .where(and(eq(t.orgId, orgId), inArray(t.channelId, ids)));
  for (const [channel, titles] of groupBy(rows, (r) => r.channel))
    names.set(channel, new Map(titles.map((r) => [r.tab, r.title])));
  return names;
}

/** A name as typed, on one line: blank is none (the tab goes back to its first line). */
export function sessionTitleOf(title: string): string {
  return title.replace(/\s+/g, " ").trim();
}

/**
 * A top-level message that came back for a run (`meta.sessionRun`, `deliverNotice`) holds `ids` in that run's tab
 * (`holdInTabOf`): the notice itself (its run's id) and the run it wakes. False: no such run, a thread's message (a
 * thread is its own conversation), or that tab is the one in front.
 */
export async function holdForMessage(
  tx: Executor,
  message: { orgId: string; channelId: string; threadId: string | null; meta?: unknown },
  ids: (anchorId: string) => readonly string[],
): Promise<boolean> {
  const anchorId = sessionRunOfMeta(message.meta);
  if (!anchorId || message.threadId) return false;
  const rows = await cachedRows(tx, message.orgId, message.channelId);
  if (rows.length === 0) return false;
  const [anchor] = await tx
    .select({ id: agentRuns.id, createdAt: agentRuns.createdAt, channelId: agentRuns.channelId })
    .from(agentRuns)
    .where(and(eq(agentRuns.orgId, message.orgId), eq(agentRuns.id, anchorId)));
  if (!anchor || anchor.channelId !== message.channelId) return false;
  return holdInTabOf(tx, { orgId: message.orgId, channelId: message.channelId, anchor, ids: ids(anchor.id) });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The run a message came back for, from its `meta.sessionRun` (`deliverNotice`). */
export function sessionRunOfMeta(meta: unknown): string | null {
  const id = (meta as { sessionRun?: unknown } | null | undefined)?.sessionRun;
  return typeof id === "string" && UUID_RE.test(id) ? id : null;
}

/** Whether the session a run belongs to (`sessionIndexOf`) is closed: a later one is in front now. */
export async function runSessionClosed(
  db: Executor,
  run: { id: string; orgId: string; channelId: string; createdAt: Date },
): Promise<boolean> {
  const rows = await cachedRows(db, run.orgId, run.channelId);
  return rows.length > 0 && (await sessionIndexOf(db, rows, run)) < rows.length - 1;
}

// A cache refresh or a transactional read gets a new array. Never share derived
// roots across snapshots, and never give callers a mutable reference to the index.
const tabMaps = new WeakMap<Row[], Map<string, string>>();
function tabsOf(rows: Row[]) {
  const hit = tabMaps.get(rows);
  if (hit) return hit;
  const tabOf = tabResolver(rows);
  const map = new Map<string, string>([[FIRST_TAB, FIRST_TAB]]);
  for (const row of rows) map.set(row.id, tabOf(row));
  tabMaps.set(rows, map);
  return map;
}

/** Maps each session id of a conversation to its tab root (`first` for the first session). */
export async function sessionTabMap(db: Executor, orgId: string, channelId: string): Promise<Map<string, string>> {
  return new Map(tabsOf(await cachedRows(db, orgId, channelId)));
}

/** The tab root a session belongs to (`first` when `sessionId` is null or before any boundary). */
export async function sessionTabOf(
  db: Executor,
  orgId: string,
  channelId: string,
  sessionId: string | null,
): Promise<string> {
  if (!sessionId || sessionId === FIRST_TAB) return FIRST_TAB;
  const map = tabsOf(await cachedRows(db, orgId, channelId));
  return map.get(sessionId) ?? sessionId;
}

/**
 * The window of the session that was current at `at` (a run's creation), or null when the conversation never had a
 * boundary. Once there is one, even the first session has an end.
 */
export async function sessionWindowAt(
  db: Executor,
  orgId: string,
  channelId: string,
  at: Date,
  runId?: string | null,
  options?: { fresh?: boolean },
): Promise<SessionWindow | null> {
  // Every boundary of the conversation in one read, kept per process (`caches.sessions`, dropped by `openSession`):
  // a run reads it on every turn, and a conversation has few.
  // Refresh locally for a history check. Only writes invalidate other workers.
  // Never publish an uncommitted boundary from a transaction into the process cache.
  if (options?.fresh) caches.sessions.apply("delete", `${orgId}:${channelId}`);
  return windowAt(db, await cachedRows(db, orgId, channelId), { id: runId ?? null, createdAt: at });
}

/** Simultaneous reads in a transaction share just this snapshot of the boundaries.
 * The trigger sets the time, with the run's exact instant on a millisecond tie. */
export async function sessionWindowsFor(
  db: Executor,
  orgId: string,
  items: { id: string; channelId: string; createdAt: Date; iso?: string }[],
) {
  const channels = [...new Set(items.map((item) => item.channelId))];
  const rows = groupBy(await rowsOf(db, orgId, channels), (row) => row.channelId);
  const windows = new Map<string, SessionWindow>();
  for (const item of items) {
    const visits = rows.get(item.channelId);
    if (!visits) continue;
    const window = await windowAt(db, visits, item);
    if (window) windows.set(item.id, window);
  }
  return windows;
}

async function windowAt(
  db: Executor,
  rows: Row[],
  run: { id: string | null; createdAt: Date; iso?: string },
): Promise<SessionWindow | null> {
  // The last that began by `at` (rows are in start order); for a run, the one it belongs to (`sessionIndexOf`).
  if (rows.length === 0) return null;
  const i = await sessionIndexOf(db, rows, run);
  if (i < 0)
    return {
      sessionId: FIRST_TAB,
      tab: FIRST_TAB,
      from: new Date(0),
      until: rows[0]?.startedAt ?? null,
      untilIso: rows[0]?.iso,
      spans: [],
      held: [],
      late: rows[0]?.heldRunIds ?? [],
    };
  const row = rows[i] as Row;
  const next = rows[i + 1];
  return {
    sessionId: row.id,
    tab: tabsOf(rows).get(row.id) ?? row.id,
    from: row.startedAt,
    until: next?.startedAt ?? null,
    fromIso: row.iso,
    untilIso: next?.iso,
    spans: row.spans,
    held: row.heldRunIds,
    ...(next ? { late: lateRunsOf(row.heldRunIds, next.heldRunIds) } : {}),
  };
}

/** The window a run reads (`sessionWindowAt` at its creation, held back where its work came back to, see `holdInTabOf`). */
export const sessionWindowOfRun = (
  db: Executor,
  run: { id: string; orgId: string; channelId: string; createdAt: Date },
) => sessionWindowAt(db, run.orgId, run.channelId, run.createdAt, run.id);

/**
 * Where a run is among the conversation's sessions (rows in start order): the last that began by its creation, or, for
 * a run held there, the one before it as many times as it is held (`held_run_ids`): a run at work at a boundary, or
 * work that came back to an earlier tab (`holdInTabOf`). -1: the conversation's first session (before any boundary).
 */
async function sessionIndexOf(
  db: Executor,
  rows: readonly Row[],
  run: { id: string | null; createdAt: Date; iso?: string },
): Promise<number> {
  const ms = run.createdAt.getTime();
  let at = rows.length - 1;
  while (at >= 0 && (rows[at]?.startedAt.getTime() ?? 0) > ms) at--;
  // Only a tie needs the original instant. In the common case the cached boundaries suffice.
  const boundary = rows[at];
  if (boundary?.startedAt.getTime() === ms && (run.id || run.iso)) {
    let exact = run.iso;
    if (!exact && run.id) {
      const [stored] = await db
        .select({ iso: sessionInstant(sql`${agentRuns.createdAt}`) })
        .from(agentRuns)
        .where(
          and(
            eq(agentRuns.orgId, boundary.orgId),
            eq(agentRuns.channelId, boundary.channelId),
            eq(agentRuns.id, run.id),
          ),
        );
      exact = stored?.iso;
    }
    const iso = exact ?? micros(run.createdAt.toISOString());
    while (at >= 0 && (rows[at]?.iso ?? "") > iso) at--;
  }
  while (run.id && at >= 0 && rows[at]?.heldRunIds.includes(run.id)) at--;
  return at;
}

/**
 * Work that comes back for a run stays in the tab that run was asked in (docs/adr/doug-0056-conversation-sessions.md,
 * addendum 2026-12-18): another agent's answer, a decision, a late result, and the run it wakes. When the person is on
 * another tab now, `ids` are held in every session after that tab's latest one, as a run at work at a boundary is: the
 * tab owns their messages (its `late` runs), the tab in front leaves them out and says "respondeu em outra aba", and a
 * run among them reads that tab (`sessionWindowOfRun`). In the caller's transaction, under the conversation's session
 * lock. False: that tab is the one in front (or the conversation has no sessions), nothing to hold.
 */
export async function holdInTabOf(
  tx: Executor,
  input: { orgId: string; channelId: string; anchor: { id: string; createdAt: Date }; ids: readonly string[] },
): Promise<boolean> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`session:${input.channelId}`}))`);
  const rows = await rowsOf(tx, input.orgId, input.channelId);
  if (rows.length === 0) return false;
  const at = await sessionIndexOf(tx, rows, input.anchor);
  const tabOf = tabResolver(rows);
  const tab = at < 0 ? FIRST_TAB : tabOf(rows[at] as Row);
  let last = at;
  for (let i = at + 1; i < rows.length; i++) if (tabOf(rows[i] as Row) === tab) last = i;
  if (last === rows.length - 1) return false;
  for (const row of rows.slice(last + 1)) {
    const added = input.ids.filter((id) => !row.heldRunIds.includes(id));
    if (added.length === 0) continue;
    await tx
      .update(conversationSessions)
      .set({ heldRunIds: [...row.heldRunIds, ...added] })
      .where(and(eq(conversationSessions.orgId, input.orgId), eq(conversationSessions.id, row.id)));
  }
  caches.sessions.delete(`${input.orgId}:${input.channelId}`);
  return true;
}

/**
 * The condition a message meets to be in `window`: in its own stretch or one it carries, and not a reply of a run that
 * stayed in the session before; a message of `runId` (the run reading it) always is.
 */
export function inSessionSql(window: SessionWindow, runId?: string): SQL {
  const scoped = windowSql(window, "messages");
  return runId ? (or(scoped, eq(messages.agentRunId, runId)) as SQL) : scoped;
}

/** Usage and handoff read the same stretches, exclusions and late work as the messages. */
export function runInSessionSql(window: SessionWindow, alias?: SQL): SQL {
  return windowSql(window, alias ? { at: sql`${alias}.created_at`, id: sql`${alias}.id` } : "runs");
}

type SessionRows = "messages" | "runs" | { at: SQL; id: SQL };

/** A delayed reaction belongs to the session on screen. Recheck that boundary in the
 * history query itself, including when there was no session yet when the job started. */
export async function currentSessionFilters(db: Executor, orgId: string, channelId: string) {
  const c = conversationSessions;
  const scope = and(eq(c.orgId, orgId), eq(c.channelId, channelId));
  const last = (await cachedRows(db, orgId, channelId)).at(-1);
  if (!last) return { messages: sql`not exists (${db.select({ id: c.id }).from(c).where(scope)})`, runs: undefined };
  // holdInTabOf can move a late run without opening another session.
  const expected = JSON.stringify([last.id, last.heldRunIds]);
  const latest = db
    .select({ ownership: sql`jsonb_build_array(${c.id}, ${c.heldRunIds})` })
    .from(c)
    .where(scope)
    .orderBy(desc(c.startedAt), desc(c.id))
    .limit(1);
  const same = sql`(${latest}) = ${expected}::jsonb`;
  const window = { from: last.startedAt, fromIso: last.iso, until: null, spans: last.spans, held: last.heldRunIds };
  return { messages: and(same, windowSql(window, "messages")), runs: windowSql(window, "runs") };
}

function windowSql(window: Omit<SessionWindow, "sessionId" | "tab">, rows: SessionRows): SQL {
  const own = ownedSql(
    window.fromIso ?? window.from.toISOString(),
    window.untilIso ?? window.until?.toISOString() ?? null,
    window.held,
    window.late ?? [],
    rows,
  );
  return or(own, ...window.spans.map((span) => spanSql(span, rows))) as SQL;
}

/** The in-memory counterpart of spanSql for work still running when a tab is reopened. */
const inSpans = (run: { id: string; iso: string }, spans: readonly SessionSpan[]) =>
  spans.some((s) =>
    run.iso >= micros(s.until) ? s.late?.includes(run.id) : run.iso >= micros(s.from) && !s.skip?.includes(run.id),
  );

/**
 * Who may put a boundary here: whoever reads the conversation and may write in it, or an administrator. A DM is its
 * own people's; in a channel one boundary holds for everyone in it, so a person who only reads there can't clear it
 * for the others (`session.not_allowed`, said in lay words by the apps).
 */
async function requireSessionStarter(db: Database, userId: string, orgId: string, channelId: string) {
  const place = await requireChannelAccess(db, userId, orgId, channelId);
  const closed = closedRefusal(place.membership.standing);
  if (closed) throw closed;
  if (!can(place.membership, "post") && !can(place.workspace, "administrator"))
    throw new ForbiddenError(
      "Only who can write in this conversation starts a new session in it",
      "session.not_allowed",
    );
  if (!(await channelHasAgent(db, orgId, channelId)))
    throw new ValidationError("A conversation without agents has no sessions", "session.no_agent");
  return place;
}

/**
 * "Nova sessão": a boundary now, in a conversation the person may write in. The runs at work there keep going in the
 * session before (`held_run_ids`). In a channel it is everyone's new session, announced on their screens. Returns the
 * new session.
 */
export async function startSession(
  db: Database,
  userId: string,
  orgId: string,
  channelId: string,
  options: { pubsub?: PubSub } = {},
) {
  await requireSessionStarter(db, userId, orgId, channelId);
  return openSession(db, { orgId, channelId, userId, continues: null, pubsub: options.pubsub });
}

async function openSession(
  db: Database,
  input: {
    orgId: string;
    channelId: string;
    userId: string;
    continues: { id: string | null; spans: SessionSpan[] } | null;
    pubsub?: PubSub;
  },
) {
  const row = await db.transaction(async (tx) => {
    // One boundary at a time per conversation: two pencils at once make two sessions in order, each closing one.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`session:${input.channelId}`}))`);
    const atWork = await tx
      .select({ id: agentRuns.id, iso: sessionInstant(sql`${agentRuns.createdAt}`) })
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.orgId, input.orgId),
          eq(agentRuns.channelId, input.channelId),
          inArray(agentRuns.status, [...AT_WORK]),
        ),
      );
    const [closing] = await tx
      .select({ id: conversationSessions.id, startedAt: conversationSessions.startedAt })
      .from(conversationSessions)
      .where(and(eq(conversationSessions.orgId, input.orgId), eq(conversationSessions.channelId, input.channelId)))
      .orderBy(desc(conversationSessions.startedAt), desc(conversationSessions.id))
      .limit(1);
    const [inserted] = await tx
      .insert(conversationSessions)
      .values({
        id: randomUUID(),
        orgId: input.orgId,
        channelId: input.channelId,
        startedBy: input.userId,
        // The time after the lock, not the transaction's start: a boundary that waited on another comes after it.
        startedAt: sql`clock_timestamp()`,
        continuesId: input.continues?.id ?? null,
        spans: (input.continues?.spans ?? []).slice(-SPANS_KEPT),
        // The runs at work stay in the session they started in: a reopened session's own runs (made inside what it
        // carries) are this new one's, so they are not held away from it.
        heldRunIds: atWork.filter((r) => !inSpans(r, input.continues?.spans ?? [])).map((r) => r.id),
      })
      .returning();
    if (!inserted) throw new Error("session not created");
    // The session it closes, to compact (its own stretch: what a reopened one carries was compacted before).
    const summaryId = randomUUID();
    await tx.insert(sessionSummaries).values({
      id: summaryId,
      orgId: input.orgId,
      channelId: input.channelId,
      sessionId: closing?.id ?? null,
      closedBy: inserted.id,
      fromAt: closing?.startedAt ?? null,
      untilAt: inserted.startedAt,
    });
    await enqueue(tx, {
      orgId: input.orgId,
      kind: SESSION_COMPACT_JOB,
      payload: { summaryId },
      dedupeKey: `${SESSION_COMPACT_JOB}:${inserted.id}`,
    });
    return inserted;
  });
  // The conversation's sessions as each run reads them (`sessionWindowAt`) are read again after this boundary.
  caches.sessions.delete(`${input.orgId}:${input.channelId}`);
  // Trigger background memory review on the stretch before the new session (docs/adr/doug-0096-memory-reviewer.md).
  await onChatCleared({ db, pubsub: input.pubsub }, input.orgId, input.channelId).catch(() => {});
  await publishChannelEvent(input.pubsub, {
    type: "conversation.session",
    channelId: input.channelId,
    sessionId: row.id,
    change: "started",
    startedByUserId: input.userId,
  });
  return (await listSessions(db, input.userId, input.orgId, input.channelId, { only: { id: row.id } }))[0] ?? null;
}

const uuidList = (ids: readonly string[]) =>
  sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  );

/**
 * The messages a session owns in its own stretch (docs/adr/doug-0056-conversation-sessions.md, addendum 2026-11-22):
 * a message a run made belongs to the session that run started in, whenever it is posted. So the stretch from `from`
 * to `until` (open: the current session) leaves out what runs held from the session before posted in it (`own`, the
 * session's `held_run_ids`), and takes what its own runs posted after it closed (`late`: the next session's held runs
 * that aren't its own held ones).
 */
function ownedSql(
  from: string | null,
  until: string | null,
  own: readonly string[],
  late: readonly string[],
  rows: SessionRows = "messages",
): SQL {
  const at = typeof rows === "object" ? rows.at : rows === "runs" ? agentRuns.createdAt : messages.createdAt;
  const id = typeof rows === "object" ? rows.id : rows === "runs" ? sql`${agentRuns.id}` : sessionRunSql;
  const stretch = and(
    from ? sql`${at} >= ${from}::timestamptz` : undefined,
    until ? sql`${at} < ${until}::timestamptz` : undefined,
    own.length > 0 ? sql`(${id} is null or ${id} not in (${uuidList(own)}))` : undefined,
  ) as SQL;
  if (late.length === 0 || !until) return stretch;
  return or(stretch, and(sql`${at} >= ${until}::timestamptz`, sql`${id} in (${uuidList(late)})`)) as SQL;
}

/** The runs a session closed with still at work: the next session's held runs that weren't held into it already. */
const lateRunsOf = (own: readonly string[], next: readonly string[] | undefined) =>
  (next ?? []).filter((id) => !own.includes(id));

/**
 * A carried stretch as its session owned it: without what runs held from the session before posted in it, and with
 * what its own runs posted after it closed, so a reopened session comes back with the answer that landed late.
 */
function spanSql(span: SessionSpan, rows: SessionRows = "messages"): SQL {
  return ownedSql(span.from, span.until, span.skip ?? [], span.late ?? [], rows);
}

/** Read a closed stretch at its original boundaries for compaction, including delayed replies. */
export async function closedStretch(db: Executor, row: typeof sessionSummaries.$inferSelect) {
  const edges = await db
    .select({
      id: conversationSessions.id,
      held: conversationSessions.heldRunIds,
      iso: sessionInstant(sql`${conversationSessions.startedAt}`),
    })
    .from(conversationSessions)
    .where(
      and(
        eq(conversationSessions.orgId, row.orgId),
        eq(conversationSessions.channelId, row.channelId),
        inArray(conversationSessions.id, row.sessionId ? [row.sessionId, row.closedBy] : [row.closedBy]),
      ),
    );
  const own = edges.find((r) => r.id === row.sessionId);
  const closing = edges.find((r) => r.id === row.closedBy);
  const before = own?.held ?? [];
  const heldHere = lateRunsOf(before, closing?.held);
  return {
    heldHere,
    stretch: ownedSql(
      own?.iso ?? row.fromAt?.toISOString() ?? null,
      closing?.iso ?? row.untilAt.toISOString(),
      before,
      heldHere,
    ),
  };
}

type Range = {
  dm?: string;
  slot: number;
  lo: string;
  hi: string;
  skip?: readonly string[];
  late?: readonly string[];
  carried?: boolean;
  closed?: string;
};
const rangeRows = sql`jsonb_to_recordset(${sql.placeholder("ranges")}::jsonb)
  s(dm uuid,slot int,lo timestamptz,hi timestamptz,skip uuid[],late uuid[],carried boolean,closed uuid)`;

// Keep the time bounds on the indexed columns. Only a run held across a cut can add a later message.
export function sessionRangeTime(late = false) {
  return late
    ? sql`created_at>=s.hi and ${sessionRunSql}=any(s.late)`
    : sql`created_at>=s.lo and created_at<s.hi and
     case when cardinality(s.skip)>0 then coalesce(${sessionRunSql}<>all(s.skip),true) else true end`;
}

function inRange(late = false, channel = sql`${sql.placeholder("channelId")}`) {
  return sql`org_id=${sql.placeholder("orgId")} and channel_id=${channel} and deleted_at is null and ${mainTimelineSql()} and ${sessionRangeTime(late)}`;
}

type Facts = {
  slot: number;
  total: number;
  own: number;
  first: string | null;
  carried: boolean | null;
  body: string | null;
  meta: Record<string, unknown> | null;
};
function titleOf(line: Pick<Facts, "body" | "meta"> | undefined) {
  const text = line?.body != null ? readableBody(line.body, line.meta).trim() : "";
  return text ? (text.length > TITLE_MAX ? `${text.slice(0, TITLE_MAX - 1).trimEnd()}…` : text) : null;
}

// Without carried or late work the intervals already partition the page. Count
// directly and stop at the first person instead of sorting every matching message.
const simpleFacts = preparedFor((db) =>
  prepareSql(
    db,
    "session_simple_facts",
    sql`
  select s.slot,c.total,c.total as own,c.first,false as carried,t.body,t.meta
  from ${rangeRows}
  cross join lateral (
    select count(*)::int as total,min(created_at) as first from ${messages} where ${inRange()}
  ) c left join lateral (
    select body,meta from ${messages} where ${inRange()} and author_type='person'
    order by created_at,id limit 1
  ) t on true`,
  ),
);

// Deduplicate by the partitioned primary key across overlapping spans. Only the two
// candidate titles per session need message bodies, even in a very long conversation.
const pageFacts = preparedFor((db) => {
  const matches = (late: boolean) => sql`select id,created_at,author_type from ${messages}
    where ${late ? sql`cardinality(s.late)>0 and` : sql``} ${inRange(late)}`;
  return prepareSql(
    db,
    "session_facts",
    sql`
   with hits as (
     select s.slot,coalesce(s.carried,false) as carried,m.*
     from ${rangeRows} cross join lateral (
       ${matches(false)} union all ${matches(true)}
     ) m
   ), counts as (
     select slot,count(distinct (created_at,id))::int as total,
       (count(*) filter(where not carried))::int as own,min(created_at) filter(where not carried) as first
     from hits group by slot
   ), titles as (
     select distinct on (slot,carried) slot,carried,created_at,id from hits
     where author_type='person' order by slot,carried,created_at,id
   )
   select c.*,t.carried,m.body,m.meta from counts c left join titles t using(slot)
     left join ${messages} m on m.id=t.id and m.created_at=t.created_at and m.org_id=${sql.placeholder("orgId")} and m.channel_id=${sql.placeholder("channelId")}`,
  );
});

const emptyVisits = preparedFor((db) =>
  prepareSql(
    db,
    "empty_visits",
    sql`
   select s.dm,s.slot from ${rangeRows}
   where not exists (select from ${sessionSummaries} where org_id=${sql.placeholder("orgId")} and channel_id=s.dm
     and closed_by=s.closed and status='done')
   and not exists (select from ${messages} where ${inRange(false, sql`s.dm`)})`,
  ),
);

async function sessionFacts(db: Executor, orgId: string, channelId: string, ranges: Range[]) {
  const query = ranges.some((r) => r.carried || r.late?.length) ? pageFacts : simpleFacts;
  const rows = readRows<Facts>(await query(db).execute({ orgId, channelId, ranges: JSON.stringify(ranges) }));
  const facts = new Map<number, Facts & { title: string | null }>();
  for (const row of rows) {
    const prior = facts.get(row.slot)?.title;
    const title = row.carried && prior ? prior : (titleOf(row) ?? prior ?? null);
    facts.set(row.slot, { ...row, title });
  }
  return facts;
}

function addRanges(ranges: Range[], slot: number, row?: Row, next?: Row, dm?: string) {
  const skip = row?.heldRunIds ?? [];
  const late = lateRunsOf(skip, next?.heldRunIds);
  ranges.push({ dm, slot, lo: row?.iso ?? "-infinity", hi: next?.iso ?? "infinity", skip, late });
  for (const span of row?.spans ?? [])
    ranges.push({ dm, slot, lo: span.from, hi: span.until, skip: span.skip, late: span.late, carried: true });
  return late;
}

// One index seek per stretch. A blank current line falls back to the earliest carried line.
const firstLines = preparedFor((db) => {
  const first = (late: boolean) => sql`select body,meta,created_at,id from ${messages}
    where ${late ? sql`cardinality(s.late)>0 and` : sql``} ${inRange(late, sql`s.dm`)} and author_type='person'
    order by created_at,id limit 1`;
  return prepareSql(
    db,
    "current_session_titles",
    sql`
    select distinct on (s.dm,coalesce(s.carried,false)) s.dm,t.body,t.meta
    from ${rangeRows} cross join lateral ((${first(false)}) union all (${first(true)})) t
    order by s.dm,coalesce(s.carried,false),t.created_at,t.id`,
  );
});

/** One title per channel, keyed by canonical UUID. Caller controls visibility as for currentSessionTitle. */
export async function currentSessionTitles(db: Database, orgId: string, channelIds: string[]) {
  const channels = [...new Set(channelIds.map((id) => id.toLowerCase()))];
  const titles = new Map<string, string>();
  if (!channels.length) return titles;
  const visits = groupBy(await rowsOf(db, orgId, channels), (row) => row.channelId);
  const names = await tabNamesByChannel(db, orgId, [...visits.keys()]);
  const named = new Map([...visits].filter(([id]) => names.has(id)));
  const hidden = await hiddenVisits(db, orgId, named);
  const ranges: Range[] = [];
  for (const dm of channels) {
    const rows = visits.get(dm) ?? [];
    const row = rows.at(-1);
    const given = names.get(dm);
    if (row && given) {
      const layout = resolveLayout(rows, hidden.get(dm) ?? new Set());
      const name = given.get(layout.roots.get(row.id) ?? row.id) ?? given.get(tabResolver(rows)(row));
      if (name) titles.set(dm, name);
    }
    if (!titles.has(dm)) addRanges(ranges, 0, row, undefined, dm);
  }
  if (ranges.length) {
    const lines = readRows<Pick<Facts, "body" | "meta"> & { dm: string }>(
      await firstLines(db).execute({ orgId, ranges: JSON.stringify(ranges) }),
    );
    for (const line of lines) {
      const title = titleOf(line);
      if (title && !titles.has(line.dm)) titles.set(line.dm, title);
    }
  }
  return titles;
}

/**
 * What a conversation is about now: its current session's first line, or, for a reopened one with nothing new yet, the
 * one it carries; with no boundary yet, the whole conversation's. Null while nobody wrote in it. No access check: the
 * caller decides who reads it (`bugDeskNow` shows only this title, never the conversation).
 */
export async function currentSessionTitle(db: Database, orgId: string, channelId: string): Promise<string | null> {
  const id = channelId.toLowerCase();
  return (await currentSessionTitles(db, orgId, [id])).get(id) ?? null;
}

/** The conversation's sessions, the current one first, then the earlier ones newest first. */
export async function listSessions(
  db: Database,
  userId: string,
  orgId: string,
  channelId: string,
  options: { only?: { id: string | null } } = {},
): Promise<ConversationSession[]> {
  return (await readSessions(db, userId, orgId, channelId, options.only)).map((item) => item.session);
}

async function readSessions(
  db: Database,
  userId: string,
  orgId: string,
  channelId: string,
  only?: { id: string | null },
): Promise<{ session: ConversationSession; late: string[] }[]> {
  await requireChannelAccess(db, userId, orgId, channelId);
  const names = await tabNamesOf(db, orgId, channelId);
  const rows = await rowsOf(db, orgId, channelId, names.size ? undefined : (only ?? "page"));
  if (!rows.length) return [];
  const layout = !only || names.size ? await tabLayout(db, orgId, channelId, rows, names.size > 0) : undefined;
  const originalKey = names.size ? tabResolver(rows) : null;
  // Keep the original next boundary even when that visit is hidden. Stop before fetching
  // counts, titles, people or summary contents for anything outside the requested page.
  const selected = [];
  const ranges: Range[] = [];
  for (let i = rows.length - 1; i >= -1 && selected.length < LIST_MAX; i--) {
    const row = rows[i];
    const id = row?.id ?? null;
    if (only ? only.id !== id : layout?.hidden.has(i)) continue;
    const next = rows[i + 1];
    const late = addRanges(ranges, i, row, next);
    const parent = row?.continuesId ?? null;
    const continuesId = !only && parent && layout?.parents.has(parent) ? (layout.parents.get(parent) ?? null) : parent;
    selected.push({ slot: i, row, id, next, late, continuesId });
  }
  if (!selected.length) return [];
  const closed = selected.flatMap(({ next }) => (next ? [next.id] : []));
  const [facts, summaries, nameOf] = await Promise.all([
    sessionFacts(db, orgId, channelId, ranges),
    closed.length
      ? db
          .select({
            closedBy: sessionSummaries.closedBy,
            status: sessionSummaries.status,
            title: sessionSummaries.title,
            summary: sessionSummaries.summary,
            digest: sessionSummaries.digest,
          })
          .from(sessionSummaries)
          .where(
            and(
              eq(sessionSummaries.orgId, orgId),
              eq(sessionSummaries.channelId, channelId),
              inArray(sessionSummaries.closedBy, closed),
            ),
          )
      : [],
    userNamesOf(
      db,
      selected.map(({ row }) => row?.startedBy),
    ),
  ]);
  const summaryOf = new Map(summaries.map((x) => [x.closedBy, summaryView(x)]));
  return selected.flatMap(({ slot, row, id, next, late, continuesId }) => {
    const f = facts.get(slot);
    if (!row && !f?.first) return [];
    const key = row ? (layout?.roots.get(row.id) ?? row.id) : FIRST_TAB;
    const name = names.get(key) ?? (row && originalKey ? names.get(originalKey(row)) : null) ?? null;
    return [
      {
        late,
        session: {
          id,
          startedAt: row?.iso ?? new Date(f?.first ?? 0).toISOString(),
          endedAt: next?.iso ?? null,
          current: !next,
          title: f?.title ?? null,
          name,
          messages: f?.total ?? 0,
          ownMessages: f?.own ?? 0,
          spans: row?.spans ?? [],
          heldRunIds: row?.heldRunIds ?? [],
          continuesId,
          startedBy: row?.startedBy ? { id: row.startedBy, name: nameOf.get(row.startedBy) ?? "" } : null,
          summary: next ? (summaryOf.get(next.id) ?? null) : null,
        },
      },
    ];
  });
}

function summaryView(
  row: Pick<typeof sessionSummaries.$inferSelect, "status" | "title" | "summary" | "digest">,
): SessionSummaryView {
  return {
    status: row.status,
    title: row.title,
    text: row.summary,
    decisions: row.digest?.decisions ?? [],
    openItems: row.digest?.openItems ?? [],
    files: row.digest?.files ?? [],
  };
}

/** The top-level messages of one session, oldest first (an earlier session's view, "Sessões anteriores"). */
export async function sessionMessages(
  db: Database,
  userId: string,
  orgId: string,
  channelId: string,
  sessionId: string | null,
) {
  const [item] = await readSessions(db, userId, orgId, channelId, { id: sessionId });
  if (!item) throw new NotFoundError("Session not found");
  const { session, late } = item;
  const own = ownedSql(session.id === null ? null : session.startedAt, session.endedAt, session.heldRunIds, late);
  // What a reopened session carries comes back whole.
  const carried = session.spans.map((s) => spanSql(s));
  const rows = await db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.orgId, orgId),
        eq(messages.channelId, channelId),
        mainTimelineSql(),
        isNull(messages.deletedAt),
        or(own, ...carried),
      ),
    )
    .orderBy(asc(messages.createdAt), asc(messages.id))
    .limit(VIEW_MAX);
  return withReceipts(db, orgId, rows);
}

/**
 * Reopens an earlier session to go on with it: a new boundary now that carries that session's stretches, so the
 * agent's next run reads it again and the screen shows it. The current session is kept, and listed.
 */
export async function reopenSession(
  db: Database,
  userId: string,
  orgId: string,
  channelId: string,
  sessionId: string | null,
  options: { pubsub?: PubSub } = {},
) {
  await requireSessionStarter(db, userId, orgId, channelId);
  const [item] = await readSessions(db, userId, orgId, channelId, { id: sessionId });
  if (!item || item.session.current) throw new NotFoundError("Session not found");
  const { session, late } = item;
  const spans = reopenedSpans(session, late, new Date().toISOString());
  return openSession(db, { orgId, channelId, userId, continues: { id: session.id, spans }, pubsub: options.pubsub });
}

/**
 * Names a tab (docs/adr/doug-0056-conversation-sessions.md, addendum 2026-12-11): the name goes to the tab the session
 * belongs to, its whole chain, so it holds while the person goes back and forth; blank gives the tab back its first
 * line. Who may start a session here may name its tabs: in a channel the tabs are everyone's. Returns the session.
 */
export async function renameSession(
  db: Database,
  userId: string,
  orgId: string,
  channelId: string,
  sessionId: string | null,
  title: string,
  options: { pubsub?: PubSub } = {},
) {
  const place = await requireSessionStarter(db, userId, orgId, channelId);
  const name = sessionTitleOf(title);
  if (name.length > TITLE_MAX)
    throw new ValidationError(`A tab's name has at most ${TITLE_MAX} characters`, "session.title_too_long", {
      max: TITLE_MAX,
    });
  const rows = await rowsOf(db, orgId, channelId);
  const row = sessionId === null ? null : rows.find((r) => r.id === sessionId);
  // The first session is listed only once a boundary closed it.
  if (sessionId === null ? rows.length === 0 && !place.channel.dmKey?.includes("|x:tab:") : !row)
    throw new NotFoundError("Session not found");
  const tab = row ? ((await tabLayout(db, orgId, channelId, rows)).roots.get(row.id) ?? row.id) : FIRST_TAB;
  const where = and(
    eq(conversationSessionNames.orgId, orgId),
    eq(conversationSessionNames.channelId, channelId),
    eq(conversationSessionNames.tab, tab),
  );
  if (!name) await db.delete(conversationSessionNames).where(where);
  else
    await db
      .insert(conversationSessionNames)
      .values({ orgId, channelId, tab, title: name, namedBy: userId })
      .onConflictDoUpdate({
        target: [conversationSessionNames.channelId, conversationSessionNames.tab],
        set: { title: name, namedBy: userId, namedAt: new Date() },
        setWhere: eq(conversationSessionNames.orgId, orgId),
      });
  await publishChannelEvent(options.pubsub, {
    type: "conversation.session",
    channelId,
    sessionId: sessionId ?? FIRST_TAB,
    change: "renamed",
  });
  return (await listSessions(db, userId, orgId, channelId, { only: { id: sessionId } }))[0] ?? null;
}

/**
 * The earlier session a message belongs to, for a push that opens it there (docs/adr/doug-0068-agent-as-cli-session.md,
 * addendum 2026-11-27): the session current when it was posted, or the one before for a reply of a run that stayed in
 * the session before (`held_run_ids`); `first` for the conversation's first one. Null when it belongs to the current
 * session (the conversation already shows it), or the conversation never had a boundary.
 */
export async function earlierSessionOf(
  db: Executor,
  orgId: string,
  channelId: string,
  messageId: string,
): Promise<string | null> {
  const [m] = await db
    .select({
      createdAt: messages.createdAt,
      iso: sessionInstant(sql`${messages.createdAt}`),
      runId: sql<string | null>`${sessionRunSql}`,
    })
    .from(messages)
    .where(and(eq(messages.orgId, orgId), eq(messages.channelId, channelId), eq(messages.id, messageId)));
  if (!m) return null;
  const rows = await cachedRows(db, orgId, channelId);
  if (rows.length === 0) return null;
  const at = await sessionIndexOf(db, rows, { id: m.runId, createdAt: m.createdAt, iso: m.iso });
  if (at === rows.length - 1) return null;
  return at < 0 ? "first" : (rows[at]?.id ?? null);
}
