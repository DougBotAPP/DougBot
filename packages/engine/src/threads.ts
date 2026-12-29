import type { PubSub } from "@dougbot/adapters";
import {
  aliasedTable,
  and,
  type Database,
  desc,
  type Executor,
  eq,
  getTableColumns,
  inArray,
  isNull,
  ne,
  notInArray,
  rowsOf,
  type SQL,
  schema,
  sql,
} from "@dougbot/db";
import type * as AppApi from "@dougbot/ui/app-api";
import { outageIn, waitSinceIn, workStateOf } from "./agent-work";
import { decidableBySql } from "./approvals";
import { recordAudit } from "./audit";
import { actingFor } from "./audit-chain";
import { caches } from "./cache";
import { type Channel, requireChannelAccess } from "./channels";
import { onSideThreadClosed } from "./context/memory-review";
import { conversationNewsSql } from "./conversation-list";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "./errors";
import { publishChannelEvent, publishMessageCreated, publishUserEvent } from "./events";
import { pendingReturns } from "./follow-through";
import { followsThreadSql, threadReadAtSql } from "./follows";
import { authorIdOf } from "./integrations/author";
import { landedAfterSql, messagePosition, messagePositionOf } from "./message-place";
import {
  type PreviewMediaKind,
  type PreviewMeta,
  previewMediaKind,
  previewMeta,
  readableBody,
} from "./message-preview";
import { type Message, messageView, replyExcerpt, withReceipts } from "./messages";
import { pendingCommandsSql } from "./mission-command-rules";
import { quietNoticeSql, silentAutoWorkSql } from "./notices";
import {
  conversationReadSql,
  emitReadWholeConversation,
  markedEventsSql,
  markedInboxSql,
  type ReadEvent,
} from "./notifications";
import { can, type Membership, requirePermission } from "./organizations";
import { maySql } from "./permissions";
import { readMark } from "./read-mark";
import { mainTimelineSql } from "./run-scope";
import { workspaceReaderSql } from "./standing";
import {
  fileConversationReaderSql,
  fileSeenSql,
  memberConversationReaderSql,
  taskReaderSql,
  taskSeenSql,
} from "./task-access";

const { threads, messages, channels, channelMembers } = schema;

/**
 * Threads (ADR 0029, sections 1, 9, 11 and 12).
 *
 * A thread is still implicit: its replies carry `thread_id` = the root
 * message id. A `threads` row holds what a thread has of its own: a title,
 * a state (`open | closed | archived`) and a context range.
 *
 * Thread from a range ("Criar thread a partir daqui"): the new thread needs
 * a root, and no message of the range can be it (the range may change, may
 * come from another channel, and its first message may already have
 * replies). So the root is a NEW top-level message in the thread's channel,
 * written by the person who created it, with the title as its text and
 * `meta.threadStart` describing the range. It is written directly (no
 * outbox): it routes to no agent and starts no run. The web shows it as the
 * context marker ("Este trecho virou contexto da thread …") and, once the
 * range is moved, as the stub ("N mensagens movidas para a thread …").
 * Replies, runs and summaries then work exactly as for any thread.
 */

export type ThreadState = AppApi.ThreadState;
export type ThreadChange = AppApi.ThreadChange;
export type ThreadTab = AppApi.ThreadTab;

/** What a thread's work waits on (`ThreadInfo.wait`). */
export type ThreadWait = AppApi.ThreadWait;

/** The most messages a context range may hold (after exclusions). */
export const MAX_CONTEXT_MESSAGES = 500;
export const MAX_THREAD_TITLE_LENGTH = 200;
/** An automatic title: the first message of the range, on one line, this long at most. */
export const AUTO_TITLE_LENGTH = 60;
/** Message ids carried by a `thread.updated` event at most (more: clients refetch). */
const MAX_EVENT_IDS = 50;

export interface ThreadDeps {
  db: Database;
  pubsub?: PubSub;
}

/** An app (ADR 0251) shows by its `meta.app`: in a thread's faces only through its latest message. */
type Actor = AppApi.ThreadActor;

export type ThreadContextView = AppApi.ThreadContext;

export type ThreadInfo = AppApi.ThreadInfo<schema.ChannelKind, PreviewMeta, PreviewMediaKind>;

export type ThreadTaskSummary = AppApi.ThreadTaskSummary;

export type ThreadMissionSummary = AppApi.ThreadMissionSummary;

/** `meta.threadStart` of a root written by `createThreadFromRange` (the web's context marker and stub). */
export type ThreadStartMeta = AppApi.ThreadStartMeta;

// ── Access ─────────────────────────────────────────────────────────────────────

type ThreadRow = typeof threads.$inferSelect;

/**
 * Who sees a thread: whoever reads its channel (ADR 0029 §9; the same check
 * as the channel's messages). Returns the root, its row (if any), the channel
 * and the actor's membership.
 */
async function requireThread(db: Database, userId: string, orgId: string, rootId: string) {
  const [found] = await db
    .select({ root: messages, row: threads })
    .from(messages)
    .leftJoin(threads, and(eq(threads.orgId, orgId), eq(threads.rootMessageId, messages.id)))
    .where(and(eq(messages.id, rootId), eq(messages.orgId, orgId)));
  if (!found || found.root.deletedAt || found.root.threadId) throw new NotFoundError("Thread not found");
  const { channel, membership } = await requireChannelAccess(db, userId, orgId, found.root.channelId);
  return { root: found.root, row: found.row, channel, membership };
}

/** Reads and follows only need the root's address, even for a long message or a large context range. */
async function threadAddress(db: Database, userId: string, orgId: string, rootId: string) {
  if (!UUID.test(rootId)) throw new NotFoundError("Thread not found");
  const [root] = await db
    .select({ id: messages.id, channelId: messages.channelId })
    .from(messages)
    .where(
      and(eq(messages.id, rootId), eq(messages.orgId, orgId), isNull(messages.deletedAt), isNull(messages.threadId)),
    );
  if (!root) throw new NotFoundError("Thread not found");
  return { root, ...(await requireChannelAccess(db, userId, orgId, root.channelId)) };
}

/** Plain threads have no owner (ADR 0029 §9): their creator, the root's author or an admin manage them. */
function mayManage(userId: string, membership: Membership, row: ThreadRow | null, root: Message) {
  return row?.createdBy === userId || root.authorUserId === userId || can(membership, "manage_channels");
}

function requireManage(userId: string, membership: Membership, row: ThreadRow | null, root: Message) {
  if (!mayManage(userId, membership, row, root)) {
    throw new ForbiddenError(
      "Only who created the thread, who wrote its first message or an admin can do this",
      "thread.not_allowed",
    );
  }
}

/**
 * While a mission is open in a thread (ADR 0029 §9), only its owner and
 * admins close, archive, move or re-range it; otherwise as for a plain thread.
 */
async function requireManageThread(
  db: Database,
  userId: string,
  membership: Membership,
  row: ThreadRow | null,
  root: Message,
) {
  const [mission] = await db
    .select({ ownerId: schema.missions.ownerId })
    .from(schema.missions)
    .where(
      and(
        eq(schema.missions.orgId, root.orgId),
        eq(schema.missions.threadRootId, root.id),
        inArray(schema.missions.status, ["proposed", "active", "paused", "awaiting_close"]),
      ),
    );
  if (mission) {
    if (mission.ownerId === userId || can(membership, "manage_channels")) return;
    throw new ForbiddenError(
      "Only the mission's owner or an admin can do this while the mission is open",
      "thread.not_allowed",
    );
  }
  requireManage(userId, membership, row, root);
}

/** The thread's row, created on first need (implicit threads get one when closed, archived or titled). */
async function ensureRow(db: Executor, root: Message): Promise<ThreadRow> {
  await db
    .insert(threads)
    .values({ orgId: root.orgId, channelId: root.channelId, rootMessageId: root.id })
    .onConflictDoNothing({ target: [threads.orgId, threads.rootMessageId] });
  const [row] = await db
    .select()
    .from(threads)
    .where(and(eq(threads.orgId, root.orgId), eq(threads.rootMessageId, root.id)));
  if (!row) throw new Error("thread row missing after upsert");
  return row;
}

// ── Ranges ─────────────────────────────────────────────────────────────────────

interface Range {
  source: Channel;
  first: Message;
  last: Message;
  excluded: string[];
  count: number;
}

/** A message's exact `created_at` (microseconds), as SQL. */
const createdAtOf = (orgId: string, messageId: string) =>
  sql`(select x.created_at from ${messages} x where x.id = ${messageId}::uuid and x.org_id = ${orgId}::uuid)`;

/**
 * Checks a range: both ends are live top-level messages of the source
 * channel (in either order), exclusions are kept only when they fall in it,
 * and what is left holds 1 to MAX_CONTEXT_MESSAGES messages.
 */
async function resolveRange(
  db: Database,
  orgId: string,
  source: Channel,
  input: { firstMessageId: string; lastMessageId: string; excludedMessageIds?: string[] },
  options: { rootId?: string; movedIds?: string[] } = {},
): Promise<Range> {
  const ids = [...new Set([input.firstMessageId, input.lastMessageId])];
  const ends = await db
    .select()
    .from(messages)
    .where(and(eq(messages.orgId, orgId), eq(messages.channelId, source.id), inArray(messages.id, ids)))
    .orderBy(messages.createdAt, messages.id);
  const first = ends[0];
  const last = ends.at(-1);
  if (
    !first ||
    !last ||
    ends.length !== ids.length ||
    ends.some(
      (m) =>
        m.deletedAt ||
        m.id === options.rootId ||
        m.meta.threadStart ||
        m.meta.panelSession ||
        (m.threadId !== null && (m.threadId !== options.rootId || !options.movedIds?.includes(m.id))),
    )
  ) {
    throw new ValidationError(
      "The range must start and end on messages of the conversation (not replies)",
      "thread.range_invalid",
    );
  }
  const wanted = new Set([...new Set(input.excludedMessageIds ?? [])].slice(0, MAX_CONTEXT_MESSAGES));
  const inRange = and(
    eq(messages.orgId, orgId),
    eq(messages.channelId, source.id),
    sql`${messagePosition} between ${messagePositionOf(orgId, source.id, first.id)} and ${messagePositionOf(orgId, source.id, last.id)}`,
    isNull(messages.deletedAt),
    sql`${messages.meta}->'threadStart' is null and ${messages.meta}->>'panelSession' is distinct from 'true'`,
    options.rootId ? ne(messages.id, options.rootId) : undefined,
    options.movedIds?.length
      ? sql`(${messages.threadId} is null or ${inArray(messages.id, options.movedIds)})`
      : isNull(messages.threadId),
  );
  // Even excluding every requested id cannot make a longer range fit.
  const rows = await db
    .select({ id: messages.id })
    .from(messages)
    .where(inRange)
    .limit(MAX_CONTEXT_MESSAGES + wanted.size + 1);
  const excluded = rows.filter((r) => wanted.has(r.id)).map((r) => r.id);
  const count = rows.length - excluded.length;
  if (count < 1) throw new ValidationError("The range has no messages left", "thread.range_empty");
  if (count > MAX_CONTEXT_MESSAGES) {
    throw new ValidationError(
      `A thread's context holds at most ${MAX_CONTEXT_MESSAGES} messages`,
      "thread.range_too_long",
      { max: MAX_CONTEXT_MESSAGES },
    );
  }
  return { source, first, last, excluded, count };
}

/**
 * A range may only come from a channel everyone in the destination can see
 * (ADR 0029 §1): a public channel, or one where every member of the
 * destination (people and agents) is also a member. Refused with
 * `thread.context_not_visible` and who can't see it.
 */
/**
 * At run time (ADR 0029): a range from another channel is used only while
 * everyone in the thread can still see that channel (cached briefly; a run
 * with it gone reads the thread without the range).
 */
export async function rangeStillVisible(db: Database, orgId: string, destinationId: string, sourceId: string) {
  if (sourceId === destinationId) return true;
  return (await caches.rangeVisible.getOrLoad(`${orgId}:${destinationId}:${sourceId}`, async () => {
    const [source] = await db
      .select()
      .from(schema.channels)
      .where(and(eq(schema.channels.orgId, orgId), eq(schema.channels.id, sourceId)));
    if (!source) return false;
    return requireRangeVisible(db, orgId, destinationId, source as Channel).then(
      () => true,
      () => false,
    );
  })) as boolean;
}

async function requireRangeVisible(db: Database, orgId: string, destinationId: string, source: Channel) {
  if (source.id === destinationId) return;
  if (source.kind === "channel" && source.visibility === "public") return;
  const [dest, src] = await Promise.all(
    [destinationId, source.id].map((channelId) =>
      db
        .select({ userId: channelMembers.userId, agentId: channelMembers.agentId })
        .from(channelMembers)
        .where(and(eq(channelMembers.orgId, orgId), eq(channelMembers.channelId, channelId))),
    ),
  );
  const seeing = new Set((src ?? []).map((m) => m.userId ?? `a:${m.agentId}`));
  const blind = (dest ?? []).filter((m) => !seeing.has(m.userId ?? `a:${m.agentId}`));
  if (blind.length === 0) return;
  throw new ForbiddenError(
    "Not everyone in this conversation can see where these messages come from",
    "thread.context_not_visible",
    {
      userIds: blind.flatMap((m) => (m.userId ? [m.userId] : [])),
      agentIds: blind.flatMap((m) => (m.agentId ? [m.agentId] : [])),
    },
  );
}

/** A short title from the first message: one line, no code fences. */
export function autoThreadTitle(body: string): string {
  return replyExcerpt(body, AUTO_TITLE_LENGTH) || "Thread";
}

const cleanTitle = (title: string | null | undefined) => {
  const t = title?.replace(/\s+/g, " ").trim() ?? "";
  if (t.length > MAX_THREAD_TITLE_LENGTH) {
    throw new ValidationError(`A title has at most ${MAX_THREAD_TITLE_LENGTH} characters`, "thread.title_too_long", {
      max: MAX_THREAD_TITLE_LENGTH,
    });
  }
  return t || null;
};

/** Keeps the root's `meta.threadStart` (what the channel shows) in step with the row. */
async function syncThreadStart(db: Executor, root: Message, patch: Partial<ThreadStartMeta>) {
  if (!root.meta.threadStart) return;
  await db
    .update(messages)
    .set({
      meta: sql`jsonb_set(${messages.meta}, '{threadStart}',
        coalesce(${messages.meta}->'threadStart', '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb)`,
    })
    .where(and(eq(messages.id, root.id), eq(messages.orgId, root.orgId)));
}

// ── Create, adjust, move ──────────────────────────────────────────────────────

/**
 * One click: a thread whose context is a range of a conversation (a
 * reference; nothing leaves the channel). The range may come from another
 * channel only when everyone in this one can see it. No title: one is made
 * from the first message of the range.
 */
export async function createThreadFromRange(
  deps: ThreadDeps,
  actorId: string,
  input: {
    orgId: string;
    /** Where the thread lives. */
    channelId: string;
    /** Where the range comes from (default: `channelId`). */
    contextChannelId?: string;
    firstMessageId: string;
    lastMessageId: string;
    excludedMessageIds?: string[];
    title?: string | null;
  },
): Promise<ThreadInfo> {
  const { db } = deps;
  const { orgId } = input;
  const { channel, membership } = await requireChannelAccess(db, actorId, orgId, input.channelId);
  if (!can(membership, "post")) throw new ForbiddenError();
  const source =
    input.contextChannelId && input.contextChannelId !== channel.id
      ? (await requireChannelAccess(db, actorId, orgId, input.contextChannelId)).channel
      : channel;
  const range = await resolveRange(db, orgId, source, input);
  await requireRangeVisible(db, orgId, channel.id, source);
  const given = cleanTitle(input.title);
  const title = given ?? autoThreadTitle(readableBody(range.first.body, range.first.meta));
  const start: ThreadStartMeta = {
    title,
    contextChannelId: source.id,
    firstMessageId: range.first.id,
    lastMessageId: range.last.id,
    count: range.count,
    moved: false,
    movedCount: 0,
  };
  const root = await db.transaction(async (tx) => {
    const [message] = await tx
      .insert(messages)
      .values({
        // `created_at` from the database clock (now()), like every message: it sorts after the range.
        id: Bun.randomUUIDv7(),
        orgId,
        channelId: channel.id,
        authorType: "person",
        authorUserId: actorId,
        body: title,
        meta: { threadStart: start },
      })
      .returning();
    if (!message) throw new Error("thread root insert returned nothing");
    await tx.insert(threads).values({
      orgId,
      channelId: channel.id,
      rootMessageId: message.id,
      title,
      // Made from the first message: a model may write a better one later; a person's title stays.
      titleAuto: given === null,
      createdBy: actorId,
      contextChannelId: source.id,
      contextFirstMessageId: range.first.id,
      contextLastMessageId: range.last.id,
      contextFirstAt: createdAtOf(orgId, range.first.id),
      contextLastAt: createdAtOf(orgId, range.last.id),
      contextExcludedMessageIds: range.excluded,
    });
    await recordAudit(tx, {
      orgId,
      ...actingFor(actorId),
      action: "thread.created",
      target: { type: "thread", id: message.id },
      details: { channelId: channel.id, contextChannelId: source.id, count: range.count },
    });
    return message;
  });
  if (deps.pubsub) await publishMessageCreated(deps.pubsub, messageView(root));
  return publishThread(deps, actorId, orgId, root.id, "created", { alsoChannelId: source.id });
}

/**
 * Renames a thread, or changes its range ("Ajustar trecho"). A moved range is
 * returned and moved again, so the channel and the thread stay consistent.
 * An empty title goes back to the root's text.
 */
export async function updateThread(
  deps: ThreadDeps,
  actorId: string,
  orgId: string,
  rootId: string,
  input: {
    title?: string | null;
    firstMessageId?: string;
    lastMessageId?: string;
    excludedMessageIds?: string[];
  },
): Promise<ThreadInfo> {
  const { db } = deps;
  const { root, row, channel, membership } = await requireThread(db, actorId, orgId, rootId);
  await requireManageThread(db, actorId, membership, row, root);
  if (row?.state === "archived") throw new ConflictError("This thread is archived", "thread.archived");
  const rangeChange =
    input.firstMessageId !== undefined || input.lastMessageId !== undefined || input.excludedMessageIds !== undefined;
  const titleChange = input.title !== undefined;
  if (!rangeChange && !titleChange) return getThread(db, actorId, orgId, rootId);
  let range: Range | null = null;
  if (rangeChange) {
    const sourceId = row?.contextChannelId ?? channel.id;
    const source =
      sourceId === channel.id ? channel : (await requireChannelAccess(db, actorId, orgId, sourceId)).channel;
    const first = input.firstMessageId ?? row?.contextFirstMessageId;
    const last = input.lastMessageId ?? row?.contextLastMessageId;
    if (!first || !last) {
      throw new ValidationError("Give the first and the last message of the range", "thread.range_invalid");
    }
    range = await resolveRange(
      db,
      orgId,
      source,
      {
        firstMessageId: first,
        lastMessageId: last,
        excludedMessageIds: input.excludedMessageIds ?? row?.contextExcludedMessageIds ?? [],
      },
      { rootId: root.id, movedIds: row?.contextMovedMessageIds ?? [] },
    );
    await requireRangeVisible(db, orgId, channel.id, source);
  }
  const title = titleChange ? cleanTitle(input.title) : undefined;
  let movedIds: string[] = [];
  let returnedIds: string[] = [];
  await db.transaction(async (tx) => {
    const current = await ensureRow(tx, root);
    const wasMoved = current.contextMoved;
    if (range && wasMoved) returnedIds = await returnMoved(tx, current);
    await tx
      .update(threads)
      .set({
        // A person's title: the model never overwrites it (an empty one gives the model the floor again).
        ...(title !== undefined ? { title, titleAuto: false } : {}),
        ...(range
          ? {
              contextChannelId: range.source.id,
              contextFirstMessageId: range.first.id,
              contextLastMessageId: range.last.id,
              contextFirstAt: createdAtOf(orgId, range.first.id),
              contextLastAt: createdAtOf(orgId, range.last.id),
              contextExcludedMessageIds: range.excluded,
              contextMoved: false,
              contextMovedMessageIds: [],
            }
          : {}),
        updatedAt: new Date(),
      })
      .where(eq(threads.id, current.id));
    if (range && wasMoved) {
      const [fresh] = await tx.select().from(threads).where(eq(threads.id, current.id));
      if (fresh) movedIds = await moveRange(tx, fresh, root);
    }
    await syncThreadStart(tx, root, {
      ...(title !== undefined ? { title: title ?? readableBody(root.body, root.meta) } : {}),
      ...(range
        ? {
            contextChannelId: range.source.id,
            firstMessageId: range.first.id,
            lastMessageId: range.last.id,
            count: range.count,
            moved: wasMoved,
            movedCount: movedIds.length,
          }
        : {}),
    });
  });
  if (rangeChange && (movedIds.length > 0 || returnedIds.length > 0)) {
    // The channel redraws: some messages came back, others left.
    const back = returnedIds.filter((id) => !movedIds.includes(id));
    const left = movedIds.filter((id) => !returnedIds.includes(id));
    if (back.length > 0) await publishThread(deps, actorId, orgId, rootId, "returned", { messageIds: back });
    if (left.length > 0) await publishThread(deps, actorId, orgId, rootId, "moved", { messageIds: left });
  }
  return publishThread(deps, actorId, orgId, rootId, rangeChange ? "context" : "title");
}

/** Message m in the saved range t. A move records exactly which rows changed, including legacy timestamp ties. */
const savedRange = sql`m.org_id = t.org_id and m.channel_id = t.context_channel_id
  and m.created_at between t.context_first_at and t.context_last_at
  and m.deleted_at is null and m.id <> t.root_message_id
  and not (m.id = any(t.context_excluded_message_ids))
  and ((t.context_moved and m.thread_id = t.root_message_id and m.id = any(t.context_moved_message_ids))
    or (not t.context_moved and m.thread_id is null and m.meta->'threadStart' is null
      and m.meta->>'panelSession' is distinct from 'true'
      and (m.created_at, m.id) between (t.context_first_at, t.context_first_message_id)
        and (t.context_last_at, t.context_last_message_id)))`;

export async function listThreadContext(db: Database, userId: string, orgId: string, rootId: string) {
  const { row, root } = await requireThread(db, userId, orgId, rootId);
  if (!row?.contextChannelId) return [];
  if (row.contextChannelId !== root.channelId) await requireChannelAccess(db, userId, orgId, row.contextChannelId);
  const m = aliasedTable(messages, "m");
  const t = aliasedTable(threads, "t");
  const rows = await db
    .select(getTableColumns(m))
    .from(m)
    .innerJoin(t, savedRange)
    .where(
      and(
        eq(t.id, row.id),
        eq(t.orgId, orgId),
        eq(t.rootMessageId, rootId),
        eq(t.contextChannelId, row.contextChannelId),
      ),
    )
    .orderBy(m.createdAt, m.id)
    .limit(MAX_CONTEXT_MESSAGES);
  return withReceipts(db, orgId, rows);
}

/** Moves the range's messages into the thread (`thread_id` = root). Returns their ids. */
async function moveRange(tx: Executor, row: ThreadRow, root: Message): Promise<string[]> {
  if (!row.contextFirstAt || !row.contextLastAt) return [];
  const nested = rowsOf<{ id: string }>(
    await tx.execute(sql`select m.id from ${messages} m
      join ${threads} t on t.id = ${row.id}::uuid
      where ${savedRange}
        and exists (select 1 from ${messages} r where r.org_id = m.org_id and r.thread_id = m.id
          and r.deleted_at is null)
      limit 20`),
  ).map((r) => r.id);
  if (nested.length > 0) {
    throw new ConflictError("Some of these messages have replies of their own", "thread.range_has_replies", {
      messageIds: nested,
    });
  }
  const moved = rowsOf<{ id: string }>(
    await tx.execute(sql`update ${messages} m set thread_id = ${root.id}::uuid
      from ${threads} t
      where t.id = ${row.id}::uuid and not t.context_moved and ${savedRange}
      returning m.id`),
  ).map((r) => r.id);
  await tx
    .update(threads)
    .set({ contextMoved: true, contextMovedMessageIds: moved, updatedAt: new Date() })
    .where(eq(threads.id, row.id));
  return moved;
}

/** Puts moved messages back in the channel: exactly the ones moved, never real replies. */
async function returnMoved(tx: Executor, row: ThreadRow): Promise<string[]> {
  if (!row.contextMoved || !row.contextFirstAt || !row.contextLastAt) return [];
  const back = rowsOf<{ id: string }>(
    await tx.execute(sql`update ${messages} m set thread_id = null
      from ${threads} t
      where t.id = ${row.id}::uuid and m.org_id = t.org_id and m.channel_id = t.context_channel_id
        and m.created_at >= t.context_first_at and m.created_at <= t.context_last_at
        and m.thread_id = t.root_message_id and m.id = any(t.context_moved_message_ids)
      returning m.id`),
  ).map((r) => r.id);
  await tx
    .update(threads)
    .set({ contextMoved: false, contextMovedMessageIds: [], updatedAt: new Date() })
    .where(eq(threads.id, row.id));
  return back;
}

/**
 * "Tirar do canal": the range leaves the channel and lives in the thread; the
 * root stays in the channel as the stub ("N messages moved"). Only for a
 * range of the thread's own channel; a message of the range that has
 * replies of its own can't move (its thread would be lost).
 */
export async function moveContextIntoThread(
  deps: ThreadDeps,
  actorId: string,
  orgId: string,
  rootId: string,
): Promise<ThreadInfo> {
  const { db } = deps;
  const { root, row, membership } = await requireThread(db, actorId, orgId, rootId);
  await requireManageThread(db, actorId, membership, row, root);
  if (!row?.contextFirstAt || !row.contextLastAt) {
    throw new ValidationError("This thread has no context range", "thread.no_context");
  }
  if (row.state === "archived") throw new ConflictError("This thread is archived", "thread.archived");
  if (row.contextChannelId !== root.channelId) {
    throw new ValidationError("Only messages of this thread's channel can move into it", "thread.move_other_channel");
  }
  if (row.contextMoved) return getThread(db, actorId, orgId, rootId);
  const moved = await db.transaction(async (tx) => {
    const ids = await moveRange(tx, row, root);
    await syncThreadStart(tx, root, { moved: true, movedCount: ids.length });
    await recordAudit(tx, {
      orgId,
      ...actingFor(actorId),
      action: "thread.context_moved",
      target: { type: "thread", id: root.id },
      details: { channelId: root.channelId, count: ids.length },
    });
    return ids;
  });
  return publishThread(deps, actorId, orgId, rootId, "moved", { messageIds: moved });
}

/** Undo of "Tirar do canal": the moved messages go back to the channel; the thread keeps them as context. */
export async function returnContextToChannel(
  deps: ThreadDeps,
  actorId: string,
  orgId: string,
  rootId: string,
): Promise<ThreadInfo> {
  const { db } = deps;
  const { root, row, membership } = await requireThread(db, actorId, orgId, rootId);
  await requireManageThread(db, actorId, membership, row, root);
  if (!row?.contextMoved) return getThread(db, actorId, orgId, rootId);
  if (row.state === "archived") throw new ConflictError("This thread is archived", "thread.archived");
  const back = await db.transaction(async (tx) => {
    const ids = await returnMoved(tx, row);
    await syncThreadStart(tx, root, { moved: false, movedCount: 0 });
    await recordAudit(tx, {
      orgId,
      ...actingFor(actorId),
      action: "thread.context_returned",
      target: { type: "thread", id: root.id },
      details: { channelId: root.channelId, count: ids.length },
    });
    return ids;
  });
  return publishThread(deps, actorId, orgId, rootId, "returned", { messageIds: back });
}

/**
 * Undo of "Criar thread" (the toast's "Desfazer"): only a thread made from a
 * range that nobody replied to yet. Moved messages go back first; the root
 * is deleted (soft) and the row removed.
 */
export async function deleteThread(deps: ThreadDeps, actorId: string, orgId: string, rootId: string) {
  const { db } = deps;
  const { root, row, membership } = await requireThread(db, actorId, orgId, rootId);
  await requireManageThread(db, actorId, membership, row, root);
  if (!row || !root.meta.threadStart) {
    throw new ValidationError("Only a thread made from a range can be undone", "thread.not_undoable");
  }
  const [replies] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(messages)
    .where(
      and(
        eq(messages.orgId, orgId),
        eq(messages.threadId, root.id),
        isNull(messages.deletedAt),
        row.contextMovedMessageIds.length > 0
          ? sql`not (${messages.id} = any(${`{${row.contextMovedMessageIds.join(",")}}`}::uuid[]))`
          : undefined,
      ),
    );
  if (Number(replies?.n ?? 0) > 0) {
    throw new ConflictError("Someone already replied in this thread", "thread.has_replies");
  }
  const back = await db.transaction(async (tx) => {
    const ids = await returnMoved(tx, row);
    await tx
      .update(messages)
      .set({ deletedAt: new Date() })
      .where(and(eq(messages.id, root.id), eq(messages.orgId, orgId)));
    await tx.delete(threads).where(eq(threads.id, row.id));
    await recordAudit(tx, {
      orgId,
      ...actingFor(actorId),
      action: "thread.deleted",
      target: { type: "thread", id: root.id },
      details: { channelId: root.channelId },
    });
    return ids;
  });
  const event = {
    type: "thread.updated" as const,
    threadId: root.id,
    change: "deleted" as const,
    ...(back.length > 0 && back.length <= MAX_EVENT_IDS ? { messageIds: back } : {}),
  };
  await publishChannelEvent(deps.pubsub, { ...event, channelId: root.channelId });
  if (row.contextChannelId && row.contextChannelId !== root.channelId) {
    await publishChannelEvent(deps.pubsub, { ...event, channelId: row.contextChannelId });
  }
}

// ── Close and archive ─────────────────────────────────────────────────────────

type StateAction = "close" | "reopen" | "archive" | "unarchive";

/**
 * Fechar / Reabrir / Arquivar / Desarquivar (ADR 0029 §11). Closed: resolved,
 * reopens when a person replies. Archived: hidden from lists by default and
 * read only. Unarchiving returns to what it was before (closed or open).
 * Idempotent: asking for the state it is already in changes nothing.
 */
async function setThreadState(
  deps: ThreadDeps,
  actorId: string,
  orgId: string,
  rootId: string,
  action: StateAction,
): Promise<ThreadInfo> {
  const { db } = deps;
  const { root, row, membership } = await requireThread(db, actorId, orgId, rootId);
  await requireManageThread(db, actorId, membership, row, root);
  const state: ThreadState = row?.state ?? "open";
  if ((action === "close" || action === "reopen") && state === "archived") {
    throw new ConflictError("This thread is archived", "thread.archived");
  }
  const next: ThreadState =
    action === "close"
      ? "closed"
      : action === "reopen"
        ? "open"
        : action === "archive"
          ? "archived"
          : state === "archived"
            ? row?.closedAt
              ? "closed"
              : "open"
            : state;
  if (next === state) return getThread(db, actorId, orgId, rootId);
  const now = new Date();
  await db.transaction(async (tx) => {
    const current = await ensureRow(tx, root);
    await tx
      .update(threads)
      .set({
        state: next,
        // Any decision about the state answers the "resolved?" suggestion.
        resolvedSuggestedAt: null,
        ...(action === "close" ? { closedBy: actorId, closedAt: now } : {}),
        ...(action === "reopen" ? { closedBy: null, closedAt: null } : {}),
        ...(action === "archive" ? { archivedBy: actorId, archivedAt: now } : {}),
        ...(action === "unarchive" ? { archivedBy: null, archivedAt: null } : {}),
        updatedAt: now,
      })
      .where(eq(threads.id, current.id));
    await recordAudit(tx, {
      orgId,
      ...actingFor(actorId),
      action: `thread.${{ close: "closed", reopen: "reopened", archive: "archived", unarchive: "unarchived" }[action]}`,
      target: { type: "thread", id: root.id },
      details: { channelId: root.channelId },
    });
  });
  const change: ThreadChange = (
    { close: "closed", reopen: "reopened", archive: "archived", unarchive: "unarchived" } as const
  )[action];
  if (action === "close") {
    await onSideThreadClosed({ db }, orgId, root.channelId, root.id).catch(() => {});
  }
  return publishThread(deps, actorId, orgId, rootId, change);
}

export const closeThread = (deps: ThreadDeps, actorId: string, orgId: string, rootId: string) =>
  setThreadState(deps, actorId, orgId, rootId, "close");
export const reopenThread = (deps: ThreadDeps, actorId: string, orgId: string, rootId: string) =>
  setThreadState(deps, actorId, orgId, rootId, "reopen");
export const archiveThread = (deps: ThreadDeps, actorId: string, orgId: string, rootId: string) =>
  setThreadState(deps, actorId, orgId, rootId, "archive");
export const unarchiveThread = (deps: ThreadDeps, actorId: string, orgId: string, rootId: string) =>
  setThreadState(deps, actorId, orgId, rootId, "unarchive");

async function publishThread(
  deps: ThreadDeps,
  actorId: string,
  orgId: string,
  rootId: string,
  change: ThreadChange,
  options: { messageIds?: string[]; alsoChannelId?: string } = {},
): Promise<ThreadInfo> {
  const view = await getThread(deps.db, actorId, orgId, rootId);
  const event = {
    type: "thread.updated" as const,
    threadId: view.id,
    change,
    state: view.state,
    // `canManage` is the actor's own: everyone else reads theirs from the API. A large view
    // (many exclusions or participants) is left out: clients fetch it.
    // `following` is the actor's own too: left out.
    ...(Buffer.byteLength(JSON.stringify(view)) <= 4000
      ? { thread: { ...withoutFollowing(view), canManage: false } }
      : {}),
    // Pub/sub payloads stay small (NOTIFY < 8 KB): a long list is left out and clients refetch.
    ...(options.messageIds && options.messageIds.length <= MAX_EVENT_IDS ? { messageIds: options.messageIds } : {}),
  };
  await publishChannelEvent(deps.pubsub, { ...event, channelId: view.channelId });
  const other = options.alsoChannelId ?? view.context?.channelId;
  if (other && other !== view.channelId) await publishChannelEvent(deps.pubsub, { ...event, channelId: other });
  return view;
}

// ── Listing ────────────────────────────────────────────────────────────────────

export interface ListThreadsInput {
  orgId: string;
  tab?: ThreadTab;
  channelId?: string;
  /** The agent wrote in the thread or ran in it. */
  agentId?: string;
  /** "Precisa de você": an open question where the actor took part, or an approval waiting for them. */
  needsYou?: boolean;
  unreadOnly?: boolean;
  /** The actor created the thread, wrote its root or replied in it. */
  mine?: boolean;
  /** Words in the title or the root's text. */
  q?: string;
  cursor?: string | null;
  limit?: number;
}

interface ThreadSqlRow {
  id: string;
  channel_id: string;
  channel_name: string;
  channel_kind: schema.ChannelKind;
  created_at: Date | string;
  body: string;
  root_meta: Record<string, unknown> | null;
  author_type: "person" | "agent" | "app";
  author_user_id: string | null;
  author_agent_id: string | null;
  reply_count: number | string;
  last_at: Date | string;
  title: string | null;
  state: ThreadState | null;
  opened_by_reply_at?: Date | string | null;
  created_by: string | null;
  closed_by: string | null;
  closed_at: Date | string | null;
  archived_by: string | null;
  archived_at: Date | string | null;
  context_channel_id: string | null;
  context_first_message_id: string | null;
  context_last_message_id: string | null;
  context_excluded_message_ids: string[] | string | null;
  context_moved: boolean | null;
  context_count: number | string | null;
  working: boolean;
  needs_you: boolean;
  needs_you_since?: string | Date | null;
  work_runs?: ThreadWorkRun[] | string | null;
  suggested_resolved?: boolean | null;
  following?: boolean | null;
  unread?: number | string | null;
  mission_id?: string | null;
  mission_agent_id?: string | null;
  mission_status?: ThreadMissionSummary["status"] | null;
  mission_plan_done?: number | string | null;
  mission_plan_total?: number | string | null;
  mission_waiting?: number | string | null;
  task_id?: string | null;
  task_number?: number | string | null;
  task_title?: string | null;
  task_status?: string | null;
  /** `last_at` with microseconds, for the cursor. */
  cursor_at: string;
}

const toDate = (v: Date | string) => (v instanceof Date ? v : new Date(v));
const isoOrNull = (v: Date | string | null) => (v === null ? null : toDate(v).toISOString());
const uuidArray = (v: string[] | string | null) =>
  Array.isArray(v) ? v : v ? v.replace(/^{|}$/g, "").split(",").filter(Boolean) : [];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function encodeCursor(lastAt: string, id: string) {
  return Buffer.from(`${lastAt}|${id}`).toString("base64url");
}

/** Microseconds kept (the database's precision), so a page never skips a row inside the same millisecond. */
const CURSOR_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

function decodeCursor(cursor: string): { at: string; id: string } {
  const [at, id] = Buffer.from(cursor, "base64url").toString().split("|");
  if (!at || !id || !UUID.test(id) || !CURSOR_AT.test(at)) {
    throw new ValidationError("Invalid cursor", "invalid_cursor");
  }
  return { at, id };
}

const ACTIVE_RUN = sql`('queued', 'running', 'waiting_approval', 'waiting_input')`;

/** A run still on for a thread: its own, or one a run of it handed work to. Times as ISO strings. */
export interface ThreadWorkRun {
  agent: string;
  status: string;
  machine: boolean;
  outage: boolean;
  code: string | null;
  /** Its start, or the hand-off's for work handed to it. */
  started: string;
  /** Since when it waits (in line, on its computer, its plan, its provider), else its last change. */
  waited: string;
}

/**
 * The runs still on for the listed thread `l`, as JSON (`ThreadWorkRun[]`): its own, and those its runs handed work to
 * in two agents' DM (one hop: the open `agent_consultations` of a run here). Read only for the page's rows.
 */
const threadWorkRunsSql = (orgId: string) => sql`(select coalesce(json_agg(json_build_object('agent', x.agent,
    'status', x.status, 'machine', x.machine, 'outage', x.outage, 'code', x.code, 'started', x.started,
    'waited', x.waited)), '[]'::json)
  from (
    select ar.agent_id as agent, ar.status, ar.waiting_machine_id is not null as machine, ${outageIn("ar")} as outage,
      ar.transcript->'waitingForBrain'->>'code' as code, coalesce(ar.started_at, ar.created_at) as started,
      ${waitSinceIn("ar")} as waited
    from ${schema.agentRuns} ar
    where ar.org_id = ${orgId}::uuid and ar.thread_root_id = l.id and ar.status in ${ACTIVE_RUN}
    union all
    select hr.agent_id, hr.status, hr.waiting_machine_id is not null, ${outageIn("hr")},
      hr.transcript->'waitingForBrain'->>'code',
      hc.created_at, ${waitSinceIn("hr")}
    from ${schema.agentRuns} ar
    join ${schema.agentConsultations} hc on hc.org_id = ${orgId}::uuid and hc.asker_run_id = ar.id and hc.status = 'open'
    join ${schema.agentRuns} hr on hr.id = hc.target_run_id and hr.status in ${ACTIVE_RUN}
    where ar.org_id = ${orgId}::uuid and ar.thread_root_id = l.id
  ) x)`;

const WAIT_OF: Partial<Record<NonNullable<ReturnType<typeof workStateOf>>, ThreadWait>> = {
  approval: "approval",
  answer: "input",
  computer: "computer",
  queued: "queued",
};

/**
 * What a thread's chip says of its work, after what waits on the actor: it works (since the oldest run at it started,
 * or was handed the work), else what the work waits on (since the oldest of those waits began), else nothing.
 */
function threadWork(r: Pick<ThreadSqlRow, "needs_you" | "needs_you_since" | "work_runs">): {
  wait: ThreadWait | null;
  since: string | null;
  worker: string | null;
} {
  const raw = r.work_runs ?? [];
  const runs = (typeof raw === "string" ? JSON.parse(raw) : raw) as ThreadWorkRun[];
  const oldest = (times: string[]) =>
    times.length ? new Date(Math.min(...times.map((t) => Date.parse(t)))).toISOString() : null;
  const states = runs.map((run) => ({
    run,
    state: workStateOf({
      status: run.status,
      onMachine: run.machine,
      outage: run.outage,
      waitCode: run.code,
      you: false,
    }),
  }));
  const working = states.filter((s) => s.state === "working").map((s) => s.run.started);
  const neutral = (["approval", "answer", "computer", "queued"] as const).find((w) =>
    states.some((s) => s.state === w),
  );
  const wait = working.length > 0 || !neutral ? null : (WAIT_OF[neutral] ?? null);
  const shown = states
    .filter((s) => (working.length > 0 ? s.state === "working" : s.state === neutral))
    .sort((a, b) => Date.parse(a.run.started) - Date.parse(b.run.started));
  const since =
    r.needs_you && r.needs_you_since
      ? new Date(r.needs_you_since).toISOString()
      : working.length > 0
        ? oldest(working)
        : neutral
          ? oldest(states.filter((s) => s.state === neutral).map((s) => s.run.waited))
          : null;
  return { wait, since, worker: shown[0]?.run.agent ?? null };
}

/**
 * Threads of the channels the actor reads (members only, like the channel's
 * messages; DMs: its participants), built from the messages that have
 * replies plus the `threads` rows (a thread made from a range may have no
 * reply yet). Most recent activity first, paginated by a cursor.
 *
 * Unread: replies after my read of the thread, or my joining its channel (`unreadReplySql`).
 */
async function queryThreads(
  db: Database,
  userId: string,
  input: ListThreadsInput & { rootId?: string; anyState?: boolean },
): Promise<{ rows: ThreadSqlRow[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(input.limit ?? 30, 1), 100);
  const orgId = input.orgId;
  const tab = input.tab ?? "all";
  const cursor = input.cursor ? decodeCursor(input.cursor) : null;
  const q = input.q?.trim().slice(0, 200);
  const like = q ? `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
  const participated = sql`(root.author_user_id = ${userId} or exists (select 1 from ${messages} pm
    where pm.org_id = ${orgId}::uuid and pm.thread_id = root.id and pm.author_user_id = ${userId}
      and pm.deleted_at is null))`;
  const stateFilter = input.anyState
    ? sql`true`
    : tab === "closed"
      ? sql`l.state = 'closed'`
      : tab === "archived"
        ? sql`l.state = 'archived'`
        : tab === "working"
          ? sql`l.state <> 'archived' and l.working`
          : tab === "missions"
            ? sql`l.state <> 'archived' and l.mission_id is not null`
            : sql`l.state <> 'archived'`;
  // The agent wrote the root or a reply, or ran in the thread.
  const agentFilter = input.agentId
    ? sql`and (l.author_agent_id = ${input.agentId}::uuid
        or exists (select 1 from ${messages} am where am.org_id = ${orgId}::uuid and am.thread_id = l.id
          and am.author_agent_id = ${input.agentId}::uuid)
        or exists (select 1 from ${schema.agentRuns} ar2 where ar2.org_id = ${orgId}::uuid
          and ar2.thread_root_id = l.id and ar2.agent_id = ${input.agentId}::uuid))`
    : sql``;
  // One channel's list: an administrator reads it without being in it (ADR 0151). The Threads page stays their own.
  const inList = input.channelId
    ? sql`c.id = ${input.channelId}::uuid and (cm.id is not null
        or (c.kind = 'channel' and ${maySql(sql`${orgId}::uuid`, sql`${userId}::text`, "administrator")}))`
    : sql`cm.id is not null`;
  const unreadReply = unreadReplySql(orgId, userId, sql`l.id`, sql`l.joined_at`);
  const rows = rowsOf<ThreadSqlRow>(
    await db.execute(sql`with visible as (
        select c.id, c.name, c.kind, cm.created_at as joined_at from ${channels} c
        left join ${channelMembers} cm on cm.org_id = c.org_id and cm.channel_id = c.id and cm.user_id = ${userId}
        where c.org_id = ${orgId}::uuid and c.archived_at is null and c.kind in ('channel', 'dm') and ${inList}
      ), replies as (
        select m.thread_id as root_id, count(*)::int as reply_count, max(m.created_at) as last_at
        from ${messages} m
        where m.org_id = ${orgId}::uuid and m.channel_id in (select id from visible)
          and m.thread_id is not null and m.deleted_at is null
          and not ${quietNoticeSql(sql`m.meta`)}
          -- An agent's sticker or GIF after its own reply (ADR 0091) and legacy background-work progress updates
          -- (ADR 0121 addendum 2026-11-29) aren't thread replies.
          and m.meta->>'mediaAfter' is null
          and m.meta->>'workUpdate' is null
          and not ${silentAutoWorkSql(sql`m.meta`)}
          ${input.rootId ? sql`and m.thread_id = ${input.rootId}::uuid` : sql``}
        group by m.thread_id
      ), candidates as (
        select root_id from replies
        union
        select t.root_message_id from ${threads} t
        where t.org_id = ${orgId}::uuid and t.channel_id in (select id from visible)
          ${input.rootId ? sql`and t.root_message_id = ${input.rootId}::uuid` : sql``}
      ), listed as (
        select root.id, root.channel_id, v.name as channel_name, v.kind as channel_kind, v.joined_at, root.created_at,
          root.body, root.meta as root_meta, root.author_type, root.author_user_id, root.author_agent_id,
          coalesce(r.reply_count, 0) as reply_count, coalesce(r.last_at, root.created_at) as last_at,
          t.title, coalesce(t.state, 'open') as state, t.opened_by_reply_at, t.created_by, t.closed_by, t.closed_at,
          t.archived_by, t.archived_at, t.context_channel_id, t.context_first_message_id,
          t.context_last_message_id, t.context_excluded_message_ids, t.context_moved,
          case when t.context_first_at is null then null else (
            select count(*)::int from ${messages} m where ${savedRange}
          ) end as context_count,
          exists (select 1 from ${schema.agentRuns} ar where ar.org_id = ${orgId}::uuid
            and ar.thread_root_id = root.id and (ar.status in ('queued', 'running')
              or exists (select 1 from ${schema.agentConsultations} hc
                join ${schema.agentRuns} hr on hr.id = hc.target_run_id and hr.status in ('queued', 'running')
                where hc.org_id = ${orgId}::uuid and hc.asker_run_id = ar.id and hc.status = 'open'))) as working,
          (select min(y.at) from (
            select aq.created_at as at from ${schema.agentQuestions} aq where aq.org_id = ${orgId}::uuid
              and aq.channel_id = root.channel_id and aq.thread_id = root.id and aq.status = 'open'
              and aq.expires_at > now()
              and (aq.requested_for_user_id = ${userId} or (aq.requested_for_user_id is null and ${participated}))
            union all
            -- Who decides by the one rule of decides(): a role, the agent's owner, the people it names, a cover.
            select ${schema.approvals.createdAt} from ${schema.approvals} where ${schema.approvals.orgId} = ${orgId}::uuid
              and ${schema.approvals.status} = 'pending' and ${schema.approvals.threadRootId} = root.id
              and ${decidableBySql(userId)}
          ) y) as needs_you_since,
          -- The model's "resolved?" holds while no message came after the one it read.
          (coalesce(t.state, 'open') = 'open' and t.resolved_suggested_at is not null
            and t.resolved_suggested_at >= coalesce(r.last_at, root.created_at)) as suggested_resolved,
          ${participated} as participated,
          ${followsThreadSql(orgId, userId, sql`root.id`)} as following,
          mi.id as mission_id, mi.agent_id as mission_agent_id, mi.status as mission_status, mi.plan_done as mission_plan_done,
          mi.plan_total as mission_plan_total,
          case when mi.id is null then null else mi.plan_waiting
            + (select count(*)::int from ${schema.missionDecisions} md where md.mission_id = mi.id and md.status = 'pending')
            + (select count(*)::int from ${schema.missionReviews} mr where mr.mission_id = mi.id and mr.status = 'pending')
            + case when mi.owner_id = ${userId} or exists (select 1 from ${schema.missionParticipants} mpc
                where mpc.mission_id = mi.id and mpc.user_id = ${userId} and mpc.role = 'decide')
              then ${pendingCommandsSql(sql`mi.id`)} + case when mi.status = 'awaiting_close' then 1 else 0 end else 0 end
          end as mission_waiting,
          ti.id as task_id, ti.number as task_number, ti.title as task_title, ti.status as task_status
        from candidates c
        join ${messages} root on root.id = c.root_id and root.org_id = ${orgId}::uuid
        join visible v on v.id = root.channel_id
        left join replies r on r.root_id = root.id
        left join ${threads} t on t.org_id = ${orgId}::uuid and t.root_message_id = root.id
        left join ${schema.missions} mi on mi.org_id = ${orgId}::uuid and mi.thread_root_id = root.id
        -- The task this thread is the conversation of (ADR doug-0018), for who sees that task.
        left join ${schema.issues} ti on ti.org_id = ${orgId}::uuid
          and (ti.conversation_root_id = root.id or ti.thread_root_id = root.id)
          and ${taskSeenSql("ti", sql`${userId}::text`)}
        where root.thread_id is null and root.deleted_at is null
      )
      select l.*, l.needs_you_since is not null as needs_you, ${threadWorkRunsSql(orgId)} as work_runs,
        to_char(l.last_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at,
        case when l.following then (select count(*)::int from (select 1 from ${messages} ur
          where ${unreadReply} limit ${MAX_THREAD_UNREAD}) x) else 0 end
          as unread
      from listed l
      where ${stateFilter}
        ${input.unreadOnly ? sql`and l.following and exists (select 1 from ${messages} ur where ${unreadReply})` : sql``}
        ${agentFilter}
        ${input.needsYou ? sql`and l.needs_you_since is not null` : sql``}
        ${input.mine ? sql`and (l.created_by = ${userId} or l.participated)` : sql``}
        ${like ? sql`and (l.title ilike ${like} or l.body ilike ${like})` : sql``}
        ${cursor ? sql`and (l.last_at, l.id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)` : sql``}
      order by l.last_at desc, l.id desc
      limit ${limit + 1}`),
  );
  const more = rows.length > limit;
  const page = rows.slice(0, limit);
  const tail = page.at(-1);
  return { rows: page, nextCursor: more && tail ? encodeCursor(tail.cursor_at, tail.id) : null };
}

/**
 * Distinct authors, the latest reply and the soonest return still to come (for `userId`) of each thread on the page:
 * three queries for the whole page.
 */
async function threadExtras(db: Database, orgId: string, userId: string, rows: ThreadSqlRow[]) {
  const ids = rows.map((r) => r.id);
  if (ids.length === 0)
    return {
      authors: new Map<string, Actor[]>(),
      latest: new Map<string, Message>(),
      later: new Map<string, string>(),
    };
  const channelIds = new Set(rows.map((r) => r.channel_id));
  const scope = and(
    eq(messages.orgId, orgId),
    inArray(messages.threadId, ids),
    isNull(messages.deletedAt),
    sql`not ${quietNoticeSql(sql`${messages.meta}`)}`,
  );
  const [authorRows, latestRows, returns] = await Promise.all([
    db
      .selectDistinct({
        threadId: messages.threadId,
        authorType: messages.authorType,
        userId: messages.authorUserId,
        agentId: messages.authorAgentId,
      })
      .from(messages)
      .where(scope),
    db
      .selectDistinctOn([messages.threadId])
      .from(messages)
      // The reply, not the agent's sticker or GIF after it (ADR 0091) nor legacy background-work updates.
      .where(
        and(
          scope,
          sql`${messages.meta}->>'mediaAfter' is null`,
          sql`${messages.meta}->>'workUpdate' is null`,
          sql`not ${silentAutoWorkSql(sql`${messages.meta}`)}`,
        ),
      )
      .orderBy(messages.threadId, desc(messages.createdAt), desc(messages.id)),
    pendingReturns(db, userId, orgId, channelIds.size === 1 ? { channelId: [...channelIds][0] } : {}),
  ]);
  // Soonest first: each thread keeps its first one still ahead (a held one says its wait in the thread's bar).
  const later = new Map<string, string>();
  for (const r of returns) if (r.threadId && !r.held && !later.has(r.threadId)) later.set(r.threadId, r.at);
  const authors = new Map<string, Actor[]>();
  const push = (threadId: string, a: Actor) => {
    if (!a.id) return;
    const list = authors.get(threadId) ?? [];
    if (!list.some((x) => x.type === a.type && x.id === a.id)) list.push(a);
    authors.set(threadId, list);
  };
  for (const r of rows) {
    push(r.id, { type: r.author_type, id: r.author_type === "person" ? r.author_user_id : r.author_agent_id });
  }
  for (const a of authorRows) {
    if (!a.threadId) continue;
    push(a.threadId, { type: a.authorType, id: a.authorType === "person" ? a.userId : a.agentId });
  }
  const latest = new Map(latestRows.map((m) => [m.threadId ?? "", m]));
  return { authors, latest, later };
}

function toView(
  r: ThreadSqlRow,
  extras: Awaited<ReturnType<typeof threadExtras>>,
  userId: string,
  isAdmin: boolean,
): ThreadInfo {
  const last = extras.latest.get(r.id);
  return {
    id: r.id,
    channelId: r.channel_id,
    channelName: r.channel_name,
    channelKind: r.channel_kind,
    title: r.title,
    rootText: replyExcerpt(readableBody(r.body, r.root_meta)),
    rootAuthor: { type: r.author_type, id: r.author_type === "person" ? r.author_user_id : r.author_agent_id },
    state: r.state ?? "open",
    openedByReplyAt: isoOrNull(r.opened_by_reply_at ?? null),
    createdBy: r.created_by,
    closedBy: r.closed_by,
    closedAt: isoOrNull(r.closed_at),
    archivedBy: r.archived_by,
    archivedAt: isoOrNull(r.archived_at),
    context:
      r.context_channel_id && r.context_first_message_id && r.context_last_message_id
        ? {
            channelId: r.context_channel_id,
            firstMessageId: r.context_first_message_id,
            lastMessageId: r.context_last_message_id,
            excludedMessageIds: uuidArray(r.context_excluded_message_ids),
            moved: r.context_moved === true,
            direct: true,
            count: Number(r.context_count ?? 0),
          }
        : null,
    replyCount: Number(r.reply_count),
    lastActivityAt: toDate(r.last_at).toISOString(),
    lastMessage: last
      ? {
          author: { type: last.authorType, id: authorIdOf(last) },
          excerpt: replyExcerpt(readableBody(last.body, last.meta)),
          meta: previewMeta(last.meta),
          mediaKind: previewMediaKind(last.body, last.meta),
          createdAt: last.createdAt.toISOString(),
        }
      : null,
    participants: extras.authors.get(r.id) ?? [],
    working: r.working === true,
    needsYou: r.needs_you === true,
    ...threadWork(r),
    laterAt: extras.later.get(r.id) ?? null,
    suggestedResolved: r.suggested_resolved === true,
    canManage: r.created_by === userId || (r.author_type === "person" && r.author_user_id === userId) || isAdmin,
    following: r.following === true,
    unread: Number(r.unread ?? 0),
    mission:
      r.mission_id && r.mission_status
        ? {
            id: r.mission_id,
            agentId: r.mission_agent_id ?? "",
            status: r.mission_status,
            planDone: Number(r.mission_plan_done ?? 0),
            planTotal: Number(r.mission_plan_total ?? 0),
            waitingYou: Number(r.mission_waiting ?? 0),
          }
        : null,
    task:
      r.task_id && r.task_number != null
        ? {
            id: r.task_id,
            number: Number(r.task_number),
            title: r.task_title ?? "",
            status: (r.task_status ?? "todo") as ThreadTaskSummary["status"],
          }
        : null,
    createdAt: toDate(r.created_at).toISOString(),
  };
}

/**
 * The Threads page and a channel's "Threads (N)" (ADR 0029 §11): tabs
 * `all` (not archived), `working` (an agent run in progress), `closed`,
 * `archived`; filters by channel, agent, "needs you", "mine" and words.
 */
export async function listThreads(
  db: Database,
  actorId: string,
  input: ListThreadsInput,
): Promise<{ threads: ThreadInfo[]; nextCursor: string | null }> {
  const membership = await requirePermission(db, actorId, input.orgId, "read");
  // A channel's list: the same check as reading the channel (403 for non-members).
  if (input.channelId) await requireChannelAccess(db, actorId, input.orgId, input.channelId);
  const isAdmin = can(membership, "manage_channels");
  const { rows, nextCursor } = await queryThreads(db, actorId, input);
  const extras = await threadExtras(db, input.orgId, actorId, rows);
  return { threads: rows.map((r) => toView(r, extras, actorId, isAdmin)), nextCursor };
}

/** One thread as the list shows it (any state), for whoever reads its channel. */
export async function getThread(db: Database, actorId: string, orgId: string, rootId: string): Promise<ThreadInfo> {
  const { channel, membership } = await threadAddress(db, actorId, orgId, rootId);
  const isAdmin = can(membership, "manage_channels");
  const { rows } = await queryThreads(db, actorId, {
    orgId,
    channelId: channel.id,
    rootId,
    anyState: true,
    limit: 1,
  });
  const [found] = rows;
  if (!found) {
    // A plain message without replies nor state: not a thread yet; it shows as an empty one.
    const [root] = await db
      .select()
      .from(messages)
      .where(and(eq(messages.id, rootId), eq(messages.orgId, orgId)));
    if (!root) throw new NotFoundError("Thread not found");
    const r: ThreadSqlRow = {
      id: root.id,
      channel_id: root.channelId,
      channel_name: channel.name,
      channel_kind: channel.kind as schema.ChannelKind,
      created_at: root.createdAt,
      body: root.body,
      root_meta: root.meta,
      author_type: root.authorType,
      author_user_id: root.authorUserId,
      author_agent_id: root.authorAgentId,
      reply_count: 0,
      last_at: root.createdAt,
      title: null,
      state: "open",
      created_by: null,
      closed_by: null,
      closed_at: null,
      archived_by: null,
      archived_at: null,
      context_channel_id: null,
      context_first_message_id: null,
      context_last_message_id: null,
      context_excluded_message_ids: null,
      context_moved: null,
      context_count: null,
      working: false,
      needs_you: false,
      needs_you_since: null,
      work_runs: null,
      following: await followsRoot(db, orgId, actorId, root.id),
      cursor_at: root.createdAt.toISOString(),
    };
    return toView(r, await threadExtras(db, orgId, actorId, [r]), actorId, isAdmin);
  }
  return toView(found, await threadExtras(db, orgId, actorId, rows), actorId, isAdmin);
}

/** What everyone may hear of a thread: nothing only the actor has (following it, its unread for them). */
// The task is the reader's own too: who sees it is checked per person (ADR doug-0018).
const withoutFollowing = ({
  following: _,
  unread: __,
  task: ___,
  ...view
}: ThreadInfo): Omit<ThreadInfo, "following" | "unread" | "task"> => view;

async function followsRoot(db: Database, orgId: string, userId: string, rootId: string) {
  const [row] = rowsOf<{ following: boolean | null }>(
    await db.execute(sql`select ${followsThreadSql(orgId, userId, sql`${rootId}::uuid`)} as following`),
  );
  return row?.following === true;
}

// ── Following ─────────────────────────────────────────────────────────────────

/**
 * Follows (`true`) or mutes (`false`) a thread for the actor, explicitly
 * (whoever reads its channel). Following: notified of its replies, which
 * count as unread in the channel list. Muting wins over having written
 * there; a mention still notifies. The actor's other devices hear
 * `thread.follow` on their own topic.
 */
export async function setThreadFollow(
  deps: ThreadDeps,
  actorId: string,
  orgId: string,
  rootId: string,
  following: boolean,
): Promise<{ threadId: string; channelId: string; following: boolean }> {
  const { root } = await threadAddress(deps.db, actorId, orgId, rootId);
  const now = new Date();
  await deps.db
    .insert(schema.threadFollows)
    .values({ orgId, channelId: root.channelId, rootMessageId: root.id, userId: actorId, following, updatedAt: now })
    .onConflictDoUpdate({
      target: [schema.threadFollows.rootMessageId, schema.threadFollows.userId],
      set: { following, updatedAt: now },
    });
  const result = { threadId: root.id, channelId: root.channelId, following };
  await publishUserEvent(deps.pubsub, orgId, actorId, { type: "thread.follow", ...result });
  return result;
}

// ── Reading ───────────────────────────────────────────────────────────────────

/** The most unread replies counted per thread, and threads counted by `countUnreadThreads` (clients show "99+"). */
export const MAX_THREAD_UNREAD = 100;

/**
 * Reply `ur` of thread `root` that this person hasn't read: not theirs, shown to people, not an agent's silent
 * sticker after its reply (ADR 0091), and landed after their read of the thread, else their joining its channel
 * (`joinedAt`). Reading the channel doesn't count: its main timeline doesn't show replies. Messages moved in from the
 * channel ("Tirar do canal") aren't replies: they were read, or not, in the channel.
 */
function unreadReplySql(
  orgId: string,
  userId: string,
  root: SQL,
  joinedAt: SQL,
  readAt = threadReadAtSql(userId, root),
): SQL {
  return sql`ur.org_id = ${orgId}::uuid and ur.thread_id = ${root} and ur.deleted_at is null
    and (ur.author_user_id is null or ur.author_user_id <> ${userId})
    and ${conversationNewsSql(sql`ur.meta`)} and ur.meta->>'workUpdate' is null
    and ${landedAfterSql({ createdAt: sql`ur.created_at`, id: sql`ur.id` }, sql`greatest(${joinedAt}, ${readAt})`)}
    and not exists (select 1 from ${threads} mt where mt.org_id = ${orgId}::uuid and mt.root_message_id = ${root}
      and ur.id = any(mt.context_moved_message_ids))`;
}

// Avoid planning file and task visibility on every ordinary read. Every path checks the root,
// membership and channel again in the same snapshot as the watermark and notification writes.
const threadMark = (access: (user: SQL) => SQL) =>
  readMark("mark_thread_read", ({ orgId, actorId, id: rootId, at, now }, events) => {
    const user = sql`${actorId}::text`;
    const channelId = sql`(select channel_id::text from mark)`;
    const change = conversationReadSql(orgId, actorId, { channelId, threadId: rootId, closeAnswers: true }, at, now);
    return sql`with target as (
        select id, org_id, kind from ${channels}
        where org_id = ${orgId} and archived_at is null and deleted_at is null
          and id = (select channel_id from ${messages}
            where org_id = ${orgId} and id = ${rootId} and deleted_at is null and thread_id is null)
      ), mark as (
        insert into ${schema.threadReads} as tr (org_id, channel_id, root_message_id, user_id, last_read_at)
        select c.org_id, c.id, ${rootId}::uuid, ${user}, ${at}
        from target c where ${workspaceReaderSql(orgId, actorId)} and (${access(user)})
        on conflict (root_message_id, user_id) do update
          set last_read_at = greatest(tr.last_read_at, excluded.last_read_at)
          where tr.org_id = excluded.org_id and tr.channel_id = excluded.channel_id
        returning channel_id, last_read_at
      ), ${markedInboxSql(channelId, change, events)}
      select target.kind, target.id as channel_id, mark.last_read_at ${markedEventsSql(events)}
      from target left join mark on true`;
  });
const ordinaryMark = threadMark(
  (user) => sql`c.kind in ('channel','dm') and ${memberConversationReaderSql("c", user)}`,
);
const taskMark = threadMark((user) => sql`c.kind = 'task' and ${taskReaderSql(sql`c.id`, user)}`);
const fileMark = threadMark((user) => sql`c.kind = 'file' and ${fileConversationReaderSql(sql`c.id`, user)}`);

/**
 * Marks a thread's replies read up to now for the actor (the thread open at its end). Their other devices hear
 * `thread.read` on their own topic, so its unread clears there too.
 */
export async function markThreadRead(
  deps: ThreadDeps,
  actorId: string,
  orgId: string,
  rootId: string,
  at = new Date(),
): Promise<void> {
  if (!UUID.test(rootId)) throw new NotFoundError("Thread not found");
  orgId = orgId.toLowerCase();
  rootId = rootId.toLowerCase();
  const values = { orgId, actorId, id: rootId, at, now: new Date() };
  const mark = async (execute: typeof ordinaryMark) => {
    type Result = { kind: string; channel_id: string; last_read_at: string | Date | null; notifs?: ReadEvent[] | null };
    return rowsOf<Result>(await execute(deps.db, !!deps.pubsub, values))[0];
  };
  let stored = await mark(ordinaryMark);
  if (stored?.kind === "task") stored = await mark(taskMark);
  else if (stored?.kind === "file") stored = await mark(fileMark);
  if (!stored?.last_read_at) {
    // Preserve the usual not-found and permission errors without ever authorizing a write from cache.
    await threadAddress(deps.db, actorId, orgId, rootId);
    throw new NotFoundError("Thread not found");
  }
  if (stored.notifs) await emitReadWholeConversation(deps, orgId, actorId, stored.channel_id, stored.notifs);
  await publishUserEvent(deps.pubsub, orgId, actorId, {
    type: "thread.read",
    threadId: rootId,
    channelId: stored.channel_id,
    lastReadAt: new Date(stored.last_read_at).toISOString(),
  });
}

export async function markChannelThreadsRead(
  deps: ThreadDeps,
  actorId: string,
  orgId: string,
  channelId: string,
  input: { ids: string[]; through: string },
): Promise<void> {
  orgId = orgId.toLowerCase();
  channelId = channelId.toLowerCase();
  await requirePermission(deps.db, actorId, orgId, "read");
  await requireChannelAccess(deps.db, actorId, orgId, channelId);
  const at = new Date(Math.min(Date.now(), Date.parse(input.through)));
  const ids = [...new Set(input.ids.map((id) => id.toLowerCase()))];
  if (!ids.length) return;
  const change = conversationReadSql(orgId, actorId, { channelId, threadIds: ids, closeAnswers: true }, at, new Date());
  // The list can be stale. Only the roots actually advanced by this mark may clear inbox rows.
  // A thread_reply belongs to its group even when its source points elsewhere.
  const where = sql`(${change.where}) and
    (case when kind = 'thread_reply' then substr(group_key,8) else source->>'threadId' end)
       in (select root_message_id::text from mark)`;
  const [row] = rowsOf<{ ids: string[] | null; notifs?: ReadEvent[] | null }>(
    await deps.db.execute(sql`with mark as (insert into ${schema.threadReads} as tr
        (org_id, channel_id, root_message_id, user_id, last_read_at)
      select c.org_id, c.id, root.id, ${actorId}, ${at.toISOString()}::timestamptz
      from ${channels} c
      join ${messages} root on root.org_id = c.org_id and root.channel_id = c.id
      left join ${channelMembers} cm on cm.org_id = c.org_id and cm.channel_id = c.id and cm.user_id = ${actorId}
      where c.org_id = ${orgId}::uuid and c.id = ${channelId}::uuid and c.archived_at is null
        and c.kind in ('channel', 'dm') and root.thread_id is null and root.deleted_at is null
        and c.deleted_at is null and ${workspaceReaderSql(orgId, actorId)}
        and (cm.id is not null or (c.kind = 'channel' and ${maySql(sql`${orgId}::uuid`, sql`${actorId}::text`, "administrator")}))
        and ${inArray(sql`root.id`, ids)}
        and not exists (select 1 from ${threads} t where t.org_id = c.org_id and t.root_message_id = root.id
          and t.state = 'archived')
        and ${followsThreadSql(orgId, actorId, sql`root.id`)}
        and exists (select 1 from ${messages} ur where ${unreadReplySql(orgId, actorId, sql`root.id`, sql`cm.created_at`)}
          and not ${landedAfterSql({ createdAt: sql`ur.created_at`, id: sql`ur.id` }, at)})
      order by root.id
      on conflict (root_message_id, user_id) do update set last_read_at = excluded.last_read_at
        where tr.org_id = excluded.org_id and tr.channel_id = excluded.channel_id and tr.last_read_at < excluded.last_read_at
      returning root_message_id
    ), ${markedInboxSql(channelId, { ...change, where }, deps.pubsub)}
    select json_agg(root_message_id) as ids ${markedEventsSql(deps.pubsub)} from mark`),
  );
  const threadIds = row?.ids;
  if (!threadIds?.[0]) return;
  if (row?.notifs) await emitReadWholeConversation(deps, orgId, actorId, channelId, row.notifs);
  await publishUserEvent(deps.pubsub, orgId, actorId, {
    type: "thread.read",
    threadId: threadIds[0],
    threadIds,
    channelId,
    lastReadAt: at.toISOString(),
  });
}

/** How many threads I follow have a reply I haven't read (the Threads entry's mark), at most `MAX_THREAD_UNREAD`. */
export async function countUnreadThreads(db: Database, userId: string, orgId: string): Promise<number> {
  await requirePermission(db, userId, orgId, "read");
  // The follow decision belongs to the root. Keep it outside DISTINCT so a thread with thousands of
  // unread replies needs only one lookup of the viewer's participation. Cap only after filtering.
  const [row] = rowsOf<{ n: number | string }>(
    await db.execute(sql`select count(*)::int as n from (
      select 1 from (
        select distinct ur.thread_id from ${channelMembers} cm
        join ${channels} c on c.id = cm.channel_id and c.org_id = ${orgId}::uuid and c.archived_at is null
          and c.kind in ('channel', 'dm')
        join ${messages} ur on ur.channel_id = c.id and ur.thread_id is not null
        left join ${schema.threadReads} tr on tr.root_message_id = ur.thread_id and tr.user_id = ${userId}
        where cm.org_id = ${orgId}::uuid and cm.user_id = ${userId}
          and ${unreadReplySql(orgId, userId, sql`ur.thread_id`, sql`cm.created_at`, sql`tr.last_read_at`)}
        offset 0
      ) roots where ${followsThreadSql(orgId, userId, sql`roots.thread_id`)}
      limit ${MAX_THREAD_UNREAD}
    ) x`),
  );
  return Number(row?.n ?? 0);
}

/**
 * How many threads wait on me (the Threads entry's red count), at most `MAX_THREAD_UNREAD`: in my channels and DMs, not
 * archived, with an agent's open question for me (as "Precisa de você" reads it), an approval I may decide, or a reply
 * that mentions me I haven't read. A mission's thread is left out: the mission list counts what waits there.
 */
export async function countWaitingThreads(db: Database, userId: string, orgId: string): Promise<number> {
  await requirePermission(db, userId, orgId, "read");
  const took = sql`(exists (select 1 from ${messages} pr where pr.org_id = ${orgId}::uuid
      and pr.id = aq.thread_id and pr.author_user_id = ${userId})
    or exists (select 1 from ${messages} pm where pm.org_id = ${orgId}::uuid and pm.thread_id = aq.thread_id
      and pm.author_user_id = ${userId} and pm.deleted_at is null))`;
  const [row] = rowsOf<{ n: number | string }>(
    await db.execute(sql`with visible as (
        select c.id, cm.created_at as joined_at from ${channelMembers} cm
        join ${channels} c on c.id = cm.channel_id and c.org_id = ${orgId}::uuid and c.archived_at is null
          and c.kind in ('channel', 'dm')
        where cm.org_id = ${orgId}::uuid and cm.user_id = ${userId}
      ), waiting as (
        select aq.thread_id as root_id from ${schema.agentQuestions} aq
        where aq.org_id = ${orgId}::uuid and aq.status = 'open' and aq.expires_at > now() and aq.thread_id is not null
          and aq.channel_id in (select id from visible)
          and (aq.requested_for_user_id = ${userId} or (aq.requested_for_user_id is null and ${took}))
        union
        select ${schema.approvals.threadRootId} from ${schema.approvals}
        where ${schema.approvals.orgId} = ${orgId}::uuid and ${schema.approvals.status} = 'pending'
          and ${schema.approvals.threadRootId} is not null and ${decidableBySql(userId)}
        union
        select ur.thread_id from visible v
        join ${messages} ur on ur.channel_id = v.id and ur.thread_id is not null
          and cardinality(ur.mentioned_user_ids)>0 and ${userId} = any(ur.mentioned_user_ids)
          and ${unreadReplySql(orgId, userId, sql`ur.thread_id`, sql`v.joined_at`)}
      )
      select count(*)::int as n from (select w.root_id from waiting w
        join ${messages} root on root.id = w.root_id and root.org_id = ${orgId}::uuid and root.thread_id is null
          and root.deleted_at is null
        join visible v on v.id = root.channel_id
        left join ${threads} t on t.org_id = ${orgId}::uuid and t.root_message_id = root.id
        where coalesce(t.state, 'open') <> 'archived'
          and not exists (select 1 from ${schema.missions} mi where mi.org_id = ${orgId}::uuid
            and mi.thread_root_id = root.id)
        limit ${MAX_THREAD_UNREAD}) x`),
  );
  return Number(row?.n ?? 0);
}

// Nobody joins a task or live file channel. Access follows the item, and mentions
// remain unread independently of the follow choice and of the cap on other replies.
async function unreadConversations(db: Database, userId: string, orgId: string, kind: "task" | "file") {
  await requirePermission(db, userId, orgId, "read");
  const task = kind === "task";
  const item = task ? schema.issues : schema.artifacts;
  const channel = sql`${item}.conversation_channel_id`;
  const root = sql`${item}.conversation_root_id`;
  const visible = task
    ? taskSeenSql("issues", sql`${userId}`)
    : sql`artifacts.deleted_at is null and ${fileSeenSql(sql`${userId}`)}`;
  const unread = unreadReplySql(orgId, userId, root, sql`'-infinity'::timestamptz`, sql`tr.last_read_at`);
  const replies = sql`from ${messages} ur where ur.channel_id = ${channel} and ${unread}`;
  // Count both on one page. Only an overflow needs a separate scan of the partial mention index.
  const rows = rowsOf<{ id: string; following: boolean; n: number; mentions: number }>(
    await db.execute(sql`
      select ${item}.id, ${followsThreadSql(orgId, userId, root)} as following, u.n,
        case when u.n <= ${MAX_THREAD_UNREAD} then u.m else (select count(*)::int from (
          select 1 ${replies} and cardinality(ur.mentioned_user_ids)>0 and ${userId}=any(ur.mentioned_user_ids)
          limit ${MAX_THREAD_UNREAD}) named) end as mentions
      from ${item}
      left join ${schema.threadReads} tr on tr.root_message_id = ${root} and tr.user_id = ${userId}
      join lateral (select count(*)::int as n, count(*) filter (where ${userId}=any(r.mentioned_user_ids))::int as m
        from (select ur.mentioned_user_ids ${replies} limit ${MAX_THREAD_UNREAD + 1}) r) u on u.n>0
      where ${item}.org_id = ${orgId}::uuid and ${channel} is not null and ${root} is not null and ${visible}`),
  );
  return rows.flatMap(({ id, following, n, mentions }) =>
    following || mentions ? [{ id, unread: following ? Math.min(n, MAX_THREAD_UNREAD) : mentions, mentions }] : [],
  );
}

export type UnreadTask = AppApi.UnreadTask;
export type UnreadFile = AppApi.UnreadFile;

export async function unreadTaskConversations(db: Database, userId: string, orgId: string): Promise<UnreadTask[]> {
  return (await unreadConversations(db, userId, orgId, "task")).map(({ id, ...counts }) => ({
    issueId: id,
    ...counts,
  }));
}

export async function unreadFileConversations(db: Database, userId: string, orgId: string): Promise<UnreadFile[]> {
  return (await unreadConversations(db, userId, orgId, "file")).map(({ id, ...counts }) => ({
    artifactId: id,
    ...counts,
  }));
}

// ── Run context ───────────────────────────────────────────────────────────────

/**
 * What the run's context builder needs from a thread's row, in one indexed
 * read by root (no cache: ranges change): its context range, and its mission
 * (ADR 0029: a mission's thread always has a row).
 */
export async function threadRunInfo(db: Database, orgId: string, rootId: string) {
  const [row] = await db
    .select({
      contextChannelId: threads.contextChannelId,
      contextFirstAt: sql<string | null>`${threads.contextFirstAt}::text`,
      contextLastAt: sql<string | null>`${threads.contextLastAt}::text`,
      firstId: threads.contextFirstMessageId,
      lastId: threads.contextLastMessageId,
      moved: threads.contextMoved,
      contextExcludedMessageIds: threads.contextExcludedMessageIds,
      title: threads.title,
      missionId: schema.missions.id,
      missionMachineId: schema.missions.machineId,
    })
    .from(threads)
    .leftJoin(
      schema.missions,
      and(eq(schema.missions.orgId, threads.orgId), eq(schema.missions.threadRootId, threads.rootMessageId)),
    )
    .where(and(eq(threads.orgId, orgId), eq(threads.rootMessageId, rootId)));
  const range =
    row?.contextChannelId && row.contextFirstAt && row.contextLastAt && row.firstId && row.lastId
      ? {
          channelId: row.contextChannelId,
          firstId: row.firstId,
          lastId: row.lastId,
          moved: row.moved,
          firstAt: row.contextFirstAt,
          lastAt: row.contextLastAt,
          excluded: row.contextExcludedMessageIds,
          title: row.title,
        }
      : null;
  return { range, missionId: row?.missionId ?? null, missionMachineId: row?.missionMachineId ?? null };
}

export type RunRange = NonNullable<Awaited<ReturnType<typeof threadRunInfo>>["range"]>;

/** Moved rows already arrive with the replies. Keep the saved microseconds and ids across history pages. */
export function referencedRangeSql(range: RunRange, rootId: string) {
  if (range.moved) return sql`false`;
  return and(
    eq(messages.channelId, range.channelId),
    mainTimelineSql(),
    sql`${messages.meta}->'threadStart' is null`,
    sql`${messagePosition} between (${range.firstAt}::timestamptz, ${range.firstId}::uuid)
      and (${range.lastAt}::timestamptz, ${range.lastId}::uuid)`,
    ne(messages.id, rootId),
    range.excluded.length ? notInArray(messages.id, range.excluded) : undefined,
  );
}
