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
  rowsOf as rawRowsOf,
  type SQL,
  schema,
  sql,
} from "@dougbot/db";
import { caches } from "./cache";
import { channelHasAgent, requireChannelAccess } from "./channels";
import { onChatCleared } from "./context/memory-review";
import { ForbiddenError, NotFoundError, ValidationError } from "./errors";
import { publishChannelEvent } from "./events";
import { readableBody } from "./message-preview";
import { withReceipts } from "./messages";
import { can } from "./organizations";
import { enqueue } from "./outbox";
import { mainTimelineSql } from "./run-scope";
import { closedRefusal } from "./standing";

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

const { conversationSessions, conversationSessionNames, sessionSummaries, messages, agentRuns, users } = schema;

/** The job that compacts a closed session (`session-compaction.ts`); its dedupe key is the boundary that closed it. */
export const SESSION_COMPACT_JOB = "session.compact";

/** Runs that are still at work: they keep the session they started in. */
const AT_WORK = ["queued", "running", "waiting_input", "waiting_approval"] as const;
/** A session's name: the first thing a person said in it, or the one a person gave its tab, this long at most. */
export const SESSION_TITLE_MAX = 80;
const TITLE_MAX = SESSION_TITLE_MAX;
/** The tab of the conversation's first session (it has no id). */
const FIRST_TAB = "first";
/** How many sessions the list shows. */
const LIST_MAX = 50;
/** How many messages of an earlier session its view reads. */
const VIEW_MAX = 200;
/** How many reopened stretches a session carries (a chain of reopenings keeps the latest ones). */
const SPANS_MAX = 8;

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
const instant = (at: SQL) => sql<string>`to_char(${at} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
// A stretch saved by an earlier release has only milliseconds.
const micros = (iso: string) => (iso.length === 24 ? `${iso.slice(0, -1)}000Z` : iso);

/**
 * SQL: the run a message counts as for sessions (docs/adr/doug-0056-conversation-sessions.md, addendum 2026-12-18): the
 * run that posted it, the run a `say_now` line spoke for (`meta.sayNow.runId`, posted with no run of its own), or the
 * run a notice came back for (`meta.sessionRun`, `deliverNotice`). The apps read the same (`sessionRunOf`).
 */
export const sessionRunSql = sql`coalesce(${messages.agentRunId}, nullif(${messages.meta}->'sayNow'->>'runId', '')::uuid,
  nullif(${messages.meta}->>'sessionRun', '')::uuid)`;

async function rowsOf(db: Executor, orgId: string, channelId: string): Promise<Row[]> {
  const rows = await db
    .select({ row: conversationSessions, iso: instant(sql`${conversationSessions.startedAt}`) })
    .from(conversationSessions)
    .where(and(eq(conversationSessions.orgId, orgId), eq(conversationSessions.channelId, channelId)))
    .orderBy(asc(conversationSessions.startedAt), asc(conversationSessions.id));
  return rows.map(({ row, iso }) => ({ ...row, iso }));
}

function cachedRows(db: Executor, orgId: string, channelId: string) {
  return caches.sessions.getOrLoad(`${orgId}:${channelId}`, () => rowsOf(db, orgId, channelId)) as Promise<Row[]>;
}

const isEpochSpan = (span: SessionSpan) => new Date(span.from).getTime() === 0;

function directParentOfRow(
  row: Pick<Row, "id" | "continuesId" | "spans">,
  byId: ReadonlyMap<string, Row>,
): string | null {
  if (row.continuesId) {
    if (byId.has(row.continuesId)) return row.continuesId;
    return row.spans.some(isEpochSpan) ? FIRST_TAB : row.continuesId;
  }
  return row.spans.some(isEpochSpan) ? FIRST_TAB : null;
}

/**
 * The tab a session belongs to (docs/adr/doug-0056-conversation-sessions.md, addendum 2026-12-10): its branch's root,
 * `first` for the primary continuation of the conversation's first session. Independent forks from the same parent
 * keep distinct branch keys: the earliest continuation keeps its parent's key and sibling forks keep their own id.
 * The apps key their tabs the same way (`sessionRootKey`, packages/client/src/lib/session-tabs.ts).
 */
function tabResolver(rows: readonly Row[]) {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const primaryChild = new Map<string, Row>();
  for (const r of rows) {
    const parentKey = directParentOfRow(r, byId);
    if (!parentKey) continue;
    // rowsOf already orders by the exact timestamp and id.
    if (!primaryChild.has(parentKey)) primaryChild.set(parentKey, r);
  }
  return (row: Pick<Row, "id" | "continuesId" | "spans">): string => {
    const seen = new Set<string>();
    let node = row;
    for (;;) {
      if (seen.has(node.id)) return node.id;
      seen.add(node.id);
      const parentKey = directParentOfRow(node, byId);
      if (!parentKey) return node.id;
      const primary = primaryChild.get(parentKey);
      if (primary && primary.id !== node.id) return node.id;
      if (parentKey === FIRST_TAB) return FIRST_TAB;
      const parent = byId.get(parentKey);
      if (!parent) return parentKey;
      node = parent;
    }
  };
}

// Canonicalize after removing only empty, closed continuations. Original rows remain
// authoritative for run ownership, context, summaries, spans and direct history reads.
function visibleTabs(rows: readonly Row[], hidden: Set<string>) {
  const parents = new Map<string, string | null>();
  const visible: Row[] = [];
  for (const row of rows) {
    const parent = row.continuesId;
    const continuesId = parent && parents.has(parent) ? parents.get(parent)! : parent;
    if (hidden.has(row.id)) parents.set(row.id, continuesId);
    else visible.push(continuesId === parent ? row : { ...row, continuesId });
  }
  const key = tabResolver(visible);
  const roots = new Map(visible.map((row) => [row.id, key(row)] as const));
  for (const [id, parent] of parents) roots.set(id, parent ? (roots.get(parent) ?? parent) : FIRST_TAB);
  return roots;
}
function collapsible(row: Row, next: Row | undefined, done: Set<string>) {
  return (
    !!next &&
    (row.spans.length > 0 || !!row.continuesId) &&
    !done.has(next.id) &&
    lateRunsOf(row.heldRunIds, next.heldRunIds).length === 0
  );
}
// For a rename or single named session, check ownership in batches. No message
// text or per-session history fetch is needed to find the same visible roots.
async function nameRoots(db: Executor, orgId: string, channelId: string, rows: Row[], done?: Set<string>) {
  if (!done)
    done = new Set(
      (
        await db
          .select({ id: sessionSummaries.closedBy })
          .from(sessionSummaries)
          .where(
            and(
              eq(sessionSummaries.orgId, orgId),
              eq(sessionSummaries.channelId, channelId),
              eq(sessionSummaries.status, "done"),
            ),
          )
      ).map((s) => s.id),
    );
  const empty = new Set<string>();
  const candidates = rows.flatMap((row, i) => {
    const next = rows[i + 1];
    if (!next || !collapsible(row, next, done!)) return [];
    const owns = ownedSql(row.iso, next.iso, row.heldRunIds, []);
    const q = db
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.orgId, orgId),
          eq(messages.channelId, channelId),
          isNull(messages.threadId),
          isNull(messages.deletedAt),
          owns,
        ),
      );
    return [and(eq(conversationSessions.id, row.id), sql`not exists (${q})`)!];
  });
  for (let i = 0; i < candidates.length; i += 48) {
    const absent = await db
      .select({ id: conversationSessions.id })
      .from(conversationSessions)
      .where(
        and(
          eq(conversationSessions.orgId, orgId),
          eq(conversationSessions.channelId, channelId),
          or(...candidates.slice(i, i + 48)),
        ),
      );
    for (const item of absent) empty.add(item.id);
  }
  return visibleTabs(rows, empty);
}

/** The names people gave the conversation's tabs, by tab. */
async function tabNamesOf(db: Executor, orgId: string, channelId: string): Promise<Map<string, string>> {
  const rows = await db
    .select({ tab: conversationSessionNames.tab, title: conversationSessionNames.title })
    .from(conversationSessionNames)
    .where(and(eq(conversationSessionNames.orgId, orgId), eq(conversationSessionNames.channelId, channelId)));
  return new Map(rows.map((r) => [r.tab, r.title]));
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

/** Maps each session id of a conversation to its tab root (`first` for the first session). */
export async function sessionTabMap(db: Executor, orgId: string, channelId: string): Promise<Map<string, string>> {
  const rows = await cachedRows(db, orgId, channelId);
  const tabOf = tabResolver(rows);
  const map = new Map<string, string>([[FIRST_TAB, FIRST_TAB]]);
  for (const row of rows) map.set(row.id, tabOf(row));
  return map;
}

/** The tab root a session belongs to (`first` when `sessionId` is null or before any boundary). */
export async function sessionTabOf(
  db: Executor,
  orgId: string,
  channelId: string,
  sessionId: string | null,
): Promise<string> {
  if (!sessionId || sessionId === FIRST_TAB) return FIRST_TAB;
  const map = await sessionTabMap(db, orgId, channelId);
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
  const rows = await (options?.fresh && "rollback" in db ? rowsOf : cachedRows)(db, orgId, channelId);
  // The last that began by `at` (rows are in start order); for a run, the one it belongs to (`sessionIndexOf`).
  if (rows.length === 0) return null;
  const i = await sessionIndexOf(db, rows, { id: runId ?? null, createdAt: at });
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
  const tabOf = tabResolver(rows);
  return {
    sessionId: row.id,
    tab: tabOf(row),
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
        .select({ iso: instant(sql`${agentRuns.createdAt}`) })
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
      .select({ id: agentRuns.id, iso: instant(sql`${agentRuns.createdAt}`) })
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
        spans: (input.continues?.spans ?? []).slice(-SPANS_MAX),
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
      iso: instant(sql`${conversationSessions.startedAt}`),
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

function formatSessionTitle(body: string | null, meta: Record<string, unknown> | null): string | null {
  if (body === null) return null;
  const text = readableBody(body, meta).trim();
  return text ? (text.length > TITLE_MAX ? `${text.slice(0, TITLE_MAX - 1).trimEnd()}…` : text) : null;
}

/** The first thing a person said matching `scope`, cut to `TITLE_MAX`. */
async function firstTitleWhere(db: Executor, orgId: string, channelId: string, scope: SQL): Promise<string | null> {
  const [first] = await db
    .select({ body: messages.body, meta: messages.meta })
    .from(messages)
    .where(
      and(
        eq(messages.orgId, orgId),
        eq(messages.channelId, channelId),
        mainTimelineSql(),
        isNull(messages.deletedAt),
        eq(messages.authorType, "person"),
        scope,
      ),
    )
    .orderBy(asc(messages.createdAt))
    .limit(1);
  return first ? formatSessionTitle(first.body, first.meta as Record<string, unknown> | null) : null;
}

/**
 * A session's message counts and title: `ownMessages` counts only its own stretch (used to decide whether a reopening
 * added anything of its own), while `messages` counts all visible top-level messages across its own stretch and carried
 * `spans` (matching `sessionMessages`). `skipVisibleWhenEmpty` short-circuits closed empty reopenings that will be
 * collapsed out of the list.
 */
async function sessionFacts(
  db: Executor,
  orgId: string,
  channelId: string,
  own: SQL,
  spans: readonly SessionSpan[] = [],
  options: { skipVisibleWhenEmpty?: boolean } = {},
) {
  const base = [
    eq(messages.orgId, orgId),
    eq(messages.channelId, channelId),
    mainTimelineSql(),
    isNull(messages.deletedAt),
  ];
  const carried = spans.map((s) => spanSql(s));
  if (carried.length === 0 || options.skipVisibleWhenEmpty) {
    const [ownCount] = await db
      .select({ n: sql<number>`count(*)`.mapWith(Number), firstAt: sql<Date | null>`min(${messages.createdAt})` })
      .from(messages)
      .where(and(...base, own));
    const ownMessages = ownCount?.n ?? 0;
    const firstAt = ownCount?.firstAt ? new Date(ownCount.firstAt) : null;
    if (carried.length === 0) {
      const title = ownMessages > 0 ? await firstTitleWhere(db, orgId, channelId, own) : null;
      return { title, ownMessages, messages: ownMessages, firstAt };
    }
    if (ownMessages === 0) return { title: null, ownMessages: 0, messages: 0, firstAt };
  }
  const visible = or(own, ...carried) as SQL;
  const [counts] = await db
    .select({
      own: sql<number>`count(*) filter (where ${own})`.mapWith(Number),
      total: sql<number>`count(*)`.mapWith(Number),
      firstAt: sql<Date | null>`min(${messages.createdAt}) filter (where ${own})`,
    })
    .from(messages)
    .where(and(...base, visible));
  const ownMessages = counts?.own ?? 0;
  const total = counts?.total ?? ownMessages;
  const firstAt = counts?.firstAt ? new Date(counts.firstAt) : null;
  const ownTitle = ownMessages > 0 ? await firstTitleWhere(db, orgId, channelId, own) : null;
  const title = ownTitle ?? (total > 0 ? await firstTitleWhere(db, orgId, channelId, or(...carried) as SQL) : null);
  return { title, ownMessages, messages: total, firstAt };
}

/** The first thing a person said in a session's own stretch, and how many top-level messages it owns. */
async function stretchFacts(
  db: Executor,
  orgId: string,
  channelId: string,
  from: string | null,
  until: string | null,
  held: { own: readonly string[]; late: readonly string[] } = { own: [], late: [] },
) {
  return sessionFacts(db, orgId, channelId, ownedSql(from, until, held.own, held.late));
}

/**
 * What a conversation is about now: its current session's first line, or, for a reopened one with nothing new yet, the
 * one it carries; with no boundary yet, the whole conversation's. Null while nobody wrote in it. No access check: the
 * caller decides who reads it (`bugDeskNow` shows only this title, never the conversation).
 */
export async function currentSessionTitle(db: Database, orgId: string, channelId: string): Promise<string | null> {
  const rows = await rowsOf(db, orgId, channelId);
  const row = rows.at(-1);
  if (!row) return (await stretchFacts(db, orgId, channelId, null, null)).title;
  const names = await tabNamesOf(db, orgId, channelId);
  const named = names.size
    ? (names.get((await nameRoots(db, orgId, channelId, rows)).get(row.id)!) ?? names.get(tabResolver(rows)(row)))
    : null;
  if (named) return named;
  const own = await stretchFacts(db, orgId, channelId, row.iso, null, { own: row.heldRunIds, late: [] });
  if (own.title || row.spans.length === 0) return own.title;
  return firstTitleWhere(db, orgId, channelId, or(...row.spans.map((s) => spanSql(s))) as SQL);
}

interface BucketedSessionRow {
  ord: number | string;
  session_id: string | null;
  started_by: string | null;
  starter_name: string | null;
  from_at: Date | string | null;
  iso: string | null;
  next_id: string | null;
  continues_id: string | null;
  spans: SessionSpan[] | string;
  held_run_ids: string[] | string;
  summary_status: SessionSummaryView["status"] | null;
  summary_title: string | null;
  summary_text: string | null;
  summary_digest: schema.SessionDigest | string | null;
  own_messages: number | string;
  total_messages: number | string;
  first_at: Date | string | null;
  own_body: string | null;
  own_meta: Record<string, unknown> | string | null;
  carried_body: string | null;
  carried_meta: Record<string, unknown> | string | null;
  tab_names: Record<string, string> | string | null;
}

const parseJsonValue = <T>(v: T | string | null | undefined, fallback: T): T => {
  if (v === null || v === undefined) return fallback;
  return typeof v === "string" ? (JSON.parse(v) as T) : v;
};

/**
 * Computes every session bucket's metadata, summary, starter, tab names, counts and earliest person message in one
 * SQL statement using `LEAD(started_at)` intervals joined once to `messages`, preserving exact `heldRunIds` and
 * `spans` ownership semantics.
 */
async function loadBucketedSessions(db: Executor, orgId: string, channelId: string): Promise<BucketedSessionRow[]> {
  return rawRowsOf<BucketedSessionRow>(
    await db.execute(sql`with ordered as (
      select
        cs.id,
        cs.started_by,
        cs.started_at,
        to_char(cs.started_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as iso,
        cs.continues_id,
        cs.spans,
        cs.held_run_ids,
        u.name as starter_name,
        lead(cs.id) over (order by cs.started_at asc, cs.id asc) as next_id,
        lead(cs.started_at) over (order by cs.started_at asc, cs.id asc) as next_started_at,
        lead(cs.held_run_ids) over (order by cs.started_at asc, cs.id asc) as next_held_run_ids,
        row_number() over (order by cs.started_at asc, cs.id asc) as ord
      from ${conversationSessions} cs
      left join ${users} u on u.id = cs.started_by
      where cs.org_id = ${orgId}::uuid and cs.channel_id = ${channelId}::uuid
    ),
    buckets as (
      select
        0::bigint as ord,
        null::uuid as session_id,
        null::text as started_by,
        null::text as starter_name,
        null::timestamptz as from_at,
        null::text as iso,
        o.id as next_id,
        o.started_at as until_at,
        null::uuid as continues_id,
        '[]'::jsonb as spans,
        '[]'::jsonb as held_run_ids,
        array[]::uuid[] as own_skip,
        case
          when jsonb_typeof(o.held_run_ids) = 'array' and jsonb_array_length(o.held_run_ids) > 0 then coalesce(
            array(select x::uuid from jsonb_array_elements_text(o.held_run_ids) as x),
            array[]::uuid[]
          )
          else array[]::uuid[]
        end as own_late
      from ordered o
      where o.ord = 1
      union all
      select
        o.ord,
        o.id as session_id,
        o.started_by,
        o.starter_name,
        o.started_at as from_at,
        o.iso,
        o.next_id,
        o.next_started_at as until_at,
        o.continues_id,
        o.spans,
        o.held_run_ids,
        case
          when jsonb_typeof(o.held_run_ids) = 'array' and jsonb_array_length(o.held_run_ids) > 0 then coalesce(
            array(select x::uuid from jsonb_array_elements_text(o.held_run_ids) as x),
            array[]::uuid[]
          )
          else array[]::uuid[]
        end as own_skip,
        case
          when jsonb_typeof(o.next_held_run_ids) <> 'array' or jsonb_array_length(o.next_held_run_ids) = 0 then array[]::uuid[]
          else coalesce(
            array(
              select x::uuid
              from jsonb_array_elements_text(o.next_held_run_ids) as x
              where not (
                jsonb_typeof(o.held_run_ids) = 'array'
                and exists (
                  select 1 from jsonb_array_elements_text(o.held_run_ids) as h where h = x
                )
              )
            ),
            array[]::uuid[]
          )
        end as own_late
      from ordered o
    ),
    msgs as (
      select
        m.created_at,
        m.author_type,
        m.body,
        m.meta,
        coalesce(
          m.agent_run_id,
          nullif(m.meta->'sayNow'->>'runId', '')::uuid,
          nullif(m.meta->>'sessionRun', '')::uuid
        ) as run_id
      from ${messages} m
      where m.org_id = ${orgId}::uuid
        and m.channel_id = ${channelId}::uuid
        and m.thread_id is null
        and m.meta->>'panelSession' is distinct from 'true'
        and m.deleted_at is null
    ),
    matched as (
      select
        b.ord,
        m.created_at,
        m.author_type,
        m.body,
        m.meta,
        flags.is_own,
        flags.is_carried
      from buckets b
      join msgs m on (
        ((b.from_at is null or m.created_at >= b.from_at) and (b.until_at is null or m.created_at < b.until_at))
        or (cardinality(b.own_late) > 0 and m.run_id = any(b.own_late))
        or (jsonb_typeof(b.spans) = 'array' and jsonb_array_length(b.spans) > 0)
      )
      cross join lateral (
        select
          (
            (
              (b.from_at is null or m.created_at >= b.from_at)
              and (b.until_at is null or m.created_at < b.until_at)
              and (cardinality(b.own_skip) = 0 or m.run_id is null or not (m.run_id = any(b.own_skip)))
            )
            or (
              b.until_at is not null
              and cardinality(b.own_late) > 0
              and m.created_at >= b.until_at
              and m.run_id is not null
              and m.run_id = any(b.own_late)
            )
          ) as is_own,
          (
            jsonb_typeof(b.spans) = 'array'
            and jsonb_array_length(b.spans) > 0
            and exists (
              select 1
              from jsonb_array_elements(b.spans) as sp(s)
              where (
                (
                  (nullif(sp.s->>'from', '') is null or m.created_at >= (sp.s->>'from')::timestamptz)
                  and (nullif(sp.s->>'until', '') is null or m.created_at < (sp.s->>'until')::timestamptz)
                  and (
                    m.run_id is null
                    or jsonb_typeof(sp.s->'skip') <> 'array'
                    or jsonb_array_length(sp.s->'skip') = 0
                    or not exists (
                      select 1 from jsonb_array_elements_text(sp.s->'skip') as sk(id)
                      where sk.id::uuid = m.run_id
                    )
                  )
                )
                or (
                  nullif(sp.s->>'until', '') is not null
                  and jsonb_typeof(sp.s->'late') = 'array'
                  and jsonb_array_length(sp.s->'late') > 0
                  and m.created_at >= (sp.s->>'until')::timestamptz
                  and m.run_id is not null
                  and exists (
                    select 1 from jsonb_array_elements_text(sp.s->'late') as lt(id)
                    where lt.id::uuid = m.run_id
                  )
                )
              )
            )
          ) as is_carried
      ) as flags
      where flags.is_own or flags.is_carried
    ),
    agg as (
      select
        ord,
        count(*) filter (where is_own)::int as own_messages,
        count(*)::int as total_messages,
        min(created_at) filter (where is_own) as first_at
      from matched
      group by ord
    ),
    own_titles as (
      select distinct on (ord) ord, body, meta
      from matched
      where is_own and author_type = 'person'
      order by ord, created_at asc
    ),
    carried_titles as (
      select distinct on (ord) ord, body, meta
      from matched
      where is_carried and author_type = 'person'
      order by ord, created_at asc
    ),
    tab_names as (
      select coalesce(jsonb_object_agg(n.tab, n.title), '{}'::jsonb) as names
      from ${conversationSessionNames} n
      where n.org_id = ${orgId}::uuid and n.channel_id = ${channelId}::uuid
    )
    select
      b.ord,
      b.session_id,
      b.started_by,
      b.starter_name,
      b.from_at,
      b.iso,
      b.next_id,
      b.continues_id,
      b.spans,
      b.held_run_ids,
      ss.status as summary_status,
      ss.title as summary_title,
      ss.summary as summary_text,
      ss.digest as summary_digest,
      coalesce(a.own_messages, 0) as own_messages,
      coalesce(a.total_messages, 0) as total_messages,
      a.first_at,
      ot.body as own_body,
      ot.meta as own_meta,
      ct.body as carried_body,
      ct.meta as carried_meta,
      (select names from tab_names) as tab_names
    from buckets b
    left join ${sessionSummaries} ss
      on ss.org_id = ${orgId}::uuid
      and ss.channel_id = ${channelId}::uuid
      and ss.closed_by = b.next_id
    left join agg a on a.ord = b.ord
    left join own_titles ot on ot.ord = b.ord
    left join carried_titles ct on ct.ord = b.ord
    order by b.ord asc`),
  );
}

/** The conversation's sessions, the current one first, then the earlier ones newest first. */
export async function listSessions(
  db: Database,
  userId: string,
  orgId: string,
  channelId: string,
  options: { only?: { id: string | null } } = {},
): Promise<ConversationSession[]> {
  await requireChannelAccess(db, userId, orgId, channelId);
  const only = options.only;
  if (!only) {
    const bucketRows = await loadBucketedSessions(db, orgId, channelId);
    if (bucketRows.length === 0) return [];
    const firstBucket = bucketRows[0] as BucketedSessionRow;
    const boundaryBuckets = bucketRows.slice(1);
    if (boundaryBuckets.length === 0) return [];
    const rows: Row[] = boundaryBuckets.map((b) => ({
      id: b.session_id as string,
      orgId,
      channelId,
      startedBy: b.started_by,
      startedAt: new Date(b.from_at as Date | string),
      iso: b.iso as string,
      continuesId: b.continues_id,
      spans: parseJsonValue<SessionSpan[]>(b.spans, []),
      heldRunIds: parseJsonValue<string[]>(b.held_run_ids, []),
    }));
    const names = new Map(Object.entries(parseJsonValue<Record<string, string>>(firstBucket.tab_names, {})));
    const done = new Set(bucketRows.flatMap((b) => (b.next_id && b.summary_status === "done" ? [b.next_id] : [])));
    const summaryOfBucket = (b: BucketedSessionRow): SessionSummaryView | null => {
      if (!b.next_id || !b.summary_status) return null;
      const digest = parseJsonValue<schema.SessionDigest | null>(b.summary_digest, null);
      return {
        status: b.summary_status,
        title: b.summary_title,
        text: b.summary_text,
        decisions: digest?.decisions ?? [],
        openItems: digest?.openItems ?? [],
        files: digest?.files ?? [],
      };
    };
    const titleOfBucket = (b: BucketedSessionRow, ownCount: number, totalCount: number): string | null => {
      const ownTitle =
        ownCount > 0
          ? formatSessionTitle(b.own_body, parseJsonValue<Record<string, unknown> | null>(b.own_meta, null))
          : null;
      if (ownTitle) return ownTitle;
      return totalCount > 0
        ? formatSessionTitle(b.carried_body, parseJsonValue<Record<string, unknown> | null>(b.carried_meta, null))
        : null;
    };
    const tabOf = tabResolver(rows);
    const out: ConversationSession[] = [];
    // Closed reopenings where nobody wrote anything new add no distinct history: collapse them out of the full list and
    // re-link any successor's `continuesId` through them so chains stay intact without hiding distinct non-empty branches.
    const collapsedParent = new Map<string, string | null>();
    const resolveContinues = (id: string | null): string | null => {
      const seen = new Set<string>();
      let cur = id;
      while (cur && collapsedParent.has(cur) && !seen.has(cur)) {
        seen.add(cur);
        cur = collapsedParent.get(cur) ?? null;
      }
      return cur;
    };
    // The first session: everything before the first boundary, while it has anything.
    const firstRow = rows[0] as Row;
    const firstTotal = Number(firstBucket.total_messages);
    const firstOwn = Number(firstBucket.own_messages);
    if (firstTotal > 0) {
      const firstAt = firstBucket.first_at ? new Date(firstBucket.first_at) : null;
      out.push({
        id: null,
        startedAt: (firstAt ?? firstRow.startedAt).toISOString(),
        endedAt: firstRow.iso,
        current: false,
        title: titleOfBucket(firstBucket, firstOwn, firstTotal),
        name: names.get(FIRST_TAB) ?? null,
        messages: firstTotal,
        ownMessages: firstOwn,
        spans: [],
        heldRunIds: [],
        continuesId: null,
        startedBy: null,
        summary: summaryOfBucket(firstBucket),
      });
    }
    for (const [i, row] of rows.entries()) {
      const bucket = boundaryBuckets[i] as BucketedSessionRow;
      const next = rows[i + 1];
      const canCollapse = collapsible(row, next, done);
      const ownMessages = Number(bucket.own_messages);
      const totalMessages = Number(bucket.total_messages);
      const continuesId = resolveContinues(row.continuesId);
      if (canCollapse && ownMessages === 0) {
        collapsedParent.set(row.id, continuesId);
        continue;
      }
      out.push({
        id: row.id,
        startedAt: row.iso,
        endedAt: next?.iso ?? null,
        current: !next,
        title: titleOfBucket(bucket, ownMessages, totalMessages),
        name: names.get(tabOf(row)) ?? null,
        messages: totalMessages,
        ownMessages,
        spans: row.spans,
        heldRunIds: row.heldRunIds,
        continuesId,
        startedBy: row.startedBy ? { id: row.startedBy, name: bucket.starter_name ?? "" } : null,
        summary: summaryOfBucket(bucket),
      });
    }
    const roots = visibleTabs(rows, new Set(collapsedParent.keys()));
    for (const item of out) {
      if (!item.id) continue;
      const root = roots.get(item.id);
      if (root) item.name = names.get(root) ?? item.name;
    }
    return out.reverse().slice(0, LIST_MAX);
  }
  const rows = await rowsOf(db, orgId, channelId);
  if (rows.length === 0) return [];
  // One session alone (a tab switched to, the session just opened): its facts only, not every row's. A conversation
  // gains a row with every switch of tab, so reading them all made each switch slower than the one before.
  const wanted = (id: string | null) => only.id === id;
  const starterIds = [...new Set(rows.flatMap((r) => (r.startedBy && wanted(r.id) ? [r.startedBy] : [])))];
  const tabOf = tabResolver(rows);
  const [summaries, starters, names] = await Promise.all([
    db
      .select()
      .from(sessionSummaries)
      .where(and(eq(sessionSummaries.orgId, orgId), eq(sessionSummaries.channelId, channelId))),
    starterIds.length > 0
      ? db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, starterIds))
      : Promise.resolve([]),
    tabNamesOf(db, orgId, channelId),
  ]);
  const summaryOf = new Map(summaries.map((x) => [x.closedBy, summaryView(x)]));
  const done = new Set(summaries.filter((s) => s.status === "done").map((s) => s.closedBy));
  const nameOf = new Map(starters.map((u) => [u.id, u.name]));
  const out: ConversationSession[] = [];
  // Closed reopenings where nobody wrote anything new add no distinct history: collapse them out of the full list and
  // re-link any successor's `continuesId` through them so chains stay intact without hiding distinct non-empty branches.
  const collapsedParent = new Map<string, string | null>();
  const resolveContinues = (id: string | null): string | null => {
    const seen = new Set<string>();
    let cur = id;
    while (cur && collapsedParent.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = collapsedParent.get(cur) ?? null;
    }
    return cur;
  };
  // The first session: everything before the first boundary, while it has anything.
  const firstRow = rows[0];
  if (firstRow && wanted(null)) {
    const facts = await stretchFacts(db, orgId, channelId, null, firstRow.iso, {
      own: [],
      late: firstRow.heldRunIds,
    });
    if (facts.messages > 0)
      out.push({
        id: null,
        startedAt: (facts.firstAt ?? firstRow.startedAt).toISOString(),
        endedAt: firstRow.iso,
        current: false,
        title: facts.title,
        name: names.get(FIRST_TAB) ?? null,
        messages: facts.messages,
        ownMessages: facts.ownMessages,
        spans: [],
        heldRunIds: [],
        continuesId: null,
        startedBy: null,
        summary: summaryOf.get(firstRow.id) ?? null,
      });
  }
  for (const [i, row] of rows.entries()) {
    if (!wanted(row.id)) continue;
    const next = rows[i + 1];
    const late = lateRunsOf(row.heldRunIds, next?.heldRunIds);
    const summary = next ? (summaryOf.get(next.id) ?? null) : null;
    const canCollapse = !only && collapsible(row, next, done);
    const own = ownedSql(row.iso, next?.iso ?? null, row.heldRunIds, late);
    const facts = await sessionFacts(db, orgId, channelId, own, row.spans, { skipVisibleWhenEmpty: canCollapse });
    const continuesId = only ? row.continuesId : resolveContinues(row.continuesId);
    if (canCollapse && facts.ownMessages === 0) {
      collapsedParent.set(row.id, continuesId);
      continue;
    }
    out.push({
      id: row.id,
      startedAt: row.iso,
      endedAt: next?.iso ?? null,
      current: !next,
      title: facts.title,
      name: names.get(tabOf(row)) ?? null,
      messages: facts.messages,
      ownMessages: facts.ownMessages,
      spans: row.spans,
      heldRunIds: row.heldRunIds,
      continuesId,
      startedBy: row.startedBy ? { id: row.startedBy, name: nameOf.get(row.startedBy) ?? "" } : null,
      summary,
    });
  }
  if (only && !names.size) return out.reverse();
  const roots = only
    ? await nameRoots(db, orgId, channelId, rows, done)
    : visibleTabs(rows, new Set(collapsedParent.keys()));
  for (const item of out) if (item.id) item.name = names.get(roots.get(item.id)!) ?? item.name;
  return out.reverse().slice(0, LIST_MAX);
}

function summaryView(row: typeof sessionSummaries.$inferSelect): SessionSummaryView {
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
  const [session] = await listSessions(db, userId, orgId, channelId, { only: { id: sessionId } });
  if (!session) throw new NotFoundError("Session not found");
  // The session that closed it: its held runs that aren't this one's are this one's own.
  const next = session.endedAt
    ? (await rowsOf(db, orgId, channelId)).find((r) => r.iso === session.endedAt)
    : undefined;
  const own = ownedSql(
    session.id === null ? null : session.startedAt,
    session.endedAt,
    session.heldRunIds,
    lateRunsOf(session.heldRunIds, next?.heldRunIds),
  );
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
    .orderBy(asc(messages.createdAt))
    .limit(VIEW_MAX);
  return withReceipts(db, orgId, rows);
}

/**
 * The stretches an earlier session holds: its own and the ones it carries, oldest first (it has an end). A session
 * nothing was said in adds no stretch of its own: going back and forth between two tabs would otherwise fill
 * `SPANS_MAX` with empty stretches and drop the conversation's first ones, and an empty new tab reopened would carry an
 * empty stretch and stop reading as new (docs/adr/doug-0056-conversation-sessions.md, addendum 2026-12-10).
 */
function stretchesOf(session: ConversationSession, late: readonly string[]): SessionSpan[] {
  if (session.ownMessages === 0 && late.length === 0) return [...session.spans];
  return [
    ...session.spans,
    ownSpan(session.startedAt, session.endedAt ?? new Date().toISOString(), session.heldRunIds, late),
  ];
}

/** A stretch with the runs that change what it owns, written only when there are any. */
function ownSpan(from: string, until: string, skip: readonly string[], late: readonly string[]): SessionSpan {
  return {
    from,
    until,
    ...(skip.length > 0 ? { skip: [...skip] } : {}),
    ...(late.length > 0 ? { late: [...late] } : {}),
  };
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
  const [session] = await listSessions(db, userId, orgId, channelId, { only: { id: sessionId } });
  if (!session || session.current) throw new NotFoundError("Session not found");
  // The session that closed it: its held runs that weren't this one's answered here after the boundary.
  const next = (await rowsOf(db, orgId, channelId)).find((r) => r.iso === session.endedAt);
  const late = lateRunsOf(session.heldRunIds, next?.heldRunIds);
  const spans =
    session.id === null
      ? [ownSpan(new Date(0).toISOString(), session.endedAt ?? new Date().toISOString(), [], late)]
      : stretchesOf(session, late);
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
  const tab = row ? (await nameRoots(db, orgId, channelId, rows)).get(row.id)! : FIRST_TAB;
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
      iso: instant(sql`${messages.createdAt}`),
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
