import type { PubSub } from "@dougbot/adapters";
import {
  and,
  type Database,
  desc,
  type Executor,
  eq,
  inArray,
  isNull,
  ne,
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
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "./errors";
import { publishChannelEvent, publishMessageCreated, publishUserEvent } from "./events";
import { pendingReturns } from "./follow-through";
import { followedThreadsSql, followsThreadSql, threadReadAtSql } from "./follows";
import { authorIdOf } from "./integrations/author";
import { landedAfterSql, PLACE_KEPT_MS } from "./message-place";
import {
  type PreviewMediaKind,
  type PreviewMeta,
  previewMediaKind,
  previewMeta,
  readableBody,
} from "./message-preview";
import { type Message, messageView, replyExcerpt } from "./messages";
import { pendingCommandsSql } from "./mission-command-rules";
import { quietNoticeSql, silentAutoWorkSql } from "./notices";
import { readConversationNotifications, resolveNotifications } from "./notifications";
import { can, type Membership, requirePermission } from "./organizations";
import { maySql } from "./permissions";
import { fileConversationReaderSql, taskReaderSql, taskSeenSql } from "./task-access";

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

export type ThreadState = "open" | "closed" | "archived";
export type ThreadChange = AppApi.ThreadChange;
export type ThreadTab = "all" | "working" | "missions" | "closed" | "archived";

/** What a thread's work waits on (`ThreadInfo.wait`). */
export type ThreadWait = "approval" | "input" | "computer" | "queued";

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
type Actor = { type: "person" | "agent" | "app"; id: string | null };

export type ThreadContextView = AppApi.ThreadContext;

export interface ThreadInfo {
  /** The root message id (what replies carry as `threadId`). */
  id: string;
  channelId: string;
  channelName: string;
  channelKind: schema.ChannelKind;
  /** Null: no title of its own (show `rootText`). Written by a person, or by a model (`threads.assess`). */
  title: string | null;
  /** The root message's text, on one line (≤ 200 chars). */
  rootText: string;
  rootAuthor: Actor;
  state: ThreadState;
  /**
   * When "Responder" opened it (its first reply from the thread panel): replies from then on live in
   * the panel and the channel shows one line. Null: the channel shows its replies in the timeline.
   */
  openedByReplyAt: string | null;
  createdBy: string | null;
  closedBy: string | null;
  closedAt: string | null;
  archivedBy: string | null;
  archivedAt: string | null;
  context: ThreadContextView | null;
  replyCount: number;
  lastActivityAt: string;
  /**
   * `meta`: what the app needs to show a server-written body in the reader's language (null: plain). `mediaKind`: what
   * a message with no words of its own was (`previewMediaKind`).
   */
  lastMessage: {
    author: Actor;
    excerpt: string;
    meta: PreviewMeta | null;
    mediaKind: PreviewMediaKind | null;
    createdAt: string;
  } | null;
  /** Distinct authors of the root and the replies: people and agents. */
  participants: Actor[];
  /**
   * An agent run here is queued or running, or one handed work by a run here (`tell_agent`, `ask_agent`, one hop)
   * is: what works for this thread from two agents' DM counts here (ADR 0084 addendum of 2026-11-13).
   */
  working: boolean;
  /** An agent asked something here and the actor took part, or an approval here waits for the actor's decision. */
  needsYou: boolean;
  /**
   * What the work here waits on when nothing of it runs (and nothing waits on the actor): someone's approval, someone's
   * answer, its computer, or a place in line (`queued`). Null: it works, or nothing is on.
   */
  wait: ThreadWait | null;
  /** Since when the chip's state holds: what waits on the actor, the work (since it started or was handed off), the wait. */
  since: string | null;
  /** The agent of the run at it longest (working, else the one waiting): the chip's orbit takes its tones. */
  worker: string | null;
  /**
   * The soonest return still to come here (a `follow_up` an agent set, `pendingReturns`), not yet past its time: the
   * chip's "Retorno às 00:32" when nothing else is on. Null: none.
   */
  laterAt: string | null;
  /**
   * Open, and a cheap model judged its matter done after its last message
   * (`threads.assess`): the app offers to close it. Cleared by a new message,
   * closing or reopening; never closes anything by itself.
   */
  suggestedResolved: boolean;
  /** Whether the actor may close, archive, rename or change the context. */
  canManage: boolean;
  /**
   * The actor follows it: notified of its replies, which count as unread in
   * the channel. By default whoever started it or wrote in it; `PUT`/`DELETE
   * …/threads/{id}/follow` choose explicitly.
   */
  following: boolean;
  /**
   * Replies I haven't read in a thread I follow (0 otherwise), at most `MAX_THREAD_UNREAD`: not mine, after my read
   * of the thread (`markThreadRead`; reading its channel doesn't count, replies aren't shown there).
   */
  unread: number;
  /** The thread's mission (ADR 0029), in short: details at `GET …/threads/{id}/mission`. */
  mission: ThreadMissionSummary | null;
  /** The task this thread is the conversation of (ADR 0145, doug-0018), when the actor sees that task. */
  task: ThreadTaskSummary | null;
  createdAt: string;
}

export interface ThreadTaskSummary {
  id: string;
  number: number;
  title: string;
  status: "todo" | "in_progress" | "in_review" | "done" | "canceled";
}

export interface ThreadMissionSummary {
  id: string;
  /** The mission's agent (the row's avatar). */
  agentId: string;
  status: "proposed" | "active" | "paused" | "done" | "canceled" | "awaiting_close";
  planDone: number;
  planTotal: number;
  /**
   * Plan items waiting for people, pending decisions and pending reviews; command cards and a
   * mission waiting to be concluded (`awaiting_close`, counted once) for whoever answers them.
   */
  waitingYou: number;
}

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
  const ends = await db
    .select()
    .from(messages)
    .where(
      and(eq(messages.orgId, orgId), inArray(messages.id, [...new Set([input.firstMessageId, input.lastMessageId])])),
    );
  const moved = new Set(options.movedIds ?? []);
  const ok = (m: Message | undefined): m is Message =>
    !!m &&
    m.channelId === source.id &&
    !m.deletedAt &&
    m.id !== options.rootId &&
    (m.threadId === null || (m.threadId === options.rootId && moved.has(m.id)));
  let first = ends.find((m) => m.id === input.firstMessageId);
  let last = ends.find((m) => m.id === input.lastMessageId);
  if (!ok(first) || !ok(last)) {
    throw new ValidationError(
      "The range must start and end on messages of the conversation (not replies)",
      "thread.range_invalid",
    );
  }
  if (first.createdAt > last.createdAt || (+first.createdAt === +last.createdAt && first.id > last.id)) {
    [first, last] = [last, first];
  }
  const wanted = [...new Set(input.excludedMessageIds ?? [])].slice(0, MAX_CONTEXT_MESSAGES);
  const inRange = and(
    eq(messages.orgId, orgId),
    eq(messages.channelId, source.id),
    // Bounds read in the database: a JS Date drops the microseconds and would lose the last message.
    sql`${messages.createdAt} >= ${createdAtOf(orgId, first.id)}`,
    sql`${messages.createdAt} <= ${createdAtOf(orgId, last.id)}`,
    isNull(messages.deletedAt),
    options.rootId ? ne(messages.id, options.rootId) : undefined,
    options.movedIds?.length
      ? sql`(${messages.threadId} is null or ${inArray(messages.id, options.movedIds)})`
      : isNull(messages.threadId),
  );
  const [excludedRows, [total]] = await Promise.all([
    wanted.length > 0
      ? db
          .select({ id: messages.id })
          .from(messages)
          .where(and(inRange, inArray(messages.id, wanted)))
      : Promise.resolve([] as { id: string }[]),
    db.select({ n: sql<number>`count(*)::int` }).from(messages).where(inRange),
  ]);
  const excluded = excludedRows.map((r) => r.id);
  const count = Number(total?.n ?? 0) - excluded.length;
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
  // A moved range moves again with its new bounds: none of the new messages may have replies of their own.
  if (range && row?.contextMoved) {
    const nested = rowsOf<{ id: string }>(
      await db.execute(sql`select m.id from ${messages} m
        where m.org_id = ${orgId}::uuid and m.channel_id = ${range.source.id}::uuid
          and m.created_at >= ${createdAtOf(orgId, range.first.id)} and m.created_at <= ${createdAtOf(orgId, range.last.id)}
          and (m.thread_id is null or m.thread_id = ${root.id}::uuid) and m.deleted_at is null and m.id <> ${root.id}::uuid
          and not (m.id = any(${`{${range.excluded.join(",")}}`}::uuid[]))
          and exists (select 1 from ${messages} r where r.org_id = m.org_id and r.thread_id = m.id and r.deleted_at is null)
        limit 20`),
    ).map((r) => r.id);
    if (nested.length > 0) {
      throw new ConflictError("Some of these messages have replies of their own", "thread.range_has_replies", {
        messageIds: nested,
      });
    }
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

/** Moves the range's messages into the thread (`thread_id` = root). Returns their ids. */
async function moveRange(tx: Executor, row: ThreadRow, root: Message): Promise<string[]> {
  if (!row.contextFirstAt || !row.contextLastAt) return [];
  const moved = rowsOf<{ id: string }>(
    await tx.execute(sql`update ${messages} m set thread_id = ${root.id}::uuid
      from ${threads} t
      where t.id = ${row.id}::uuid and m.org_id = t.org_id and m.channel_id = t.context_channel_id
        and m.created_at >= t.context_first_at and m.created_at <= t.context_last_at
        and m.thread_id is null and m.deleted_at is null and m.id <> ${root.id}::uuid
        and not (m.id = any(t.context_excluded_message_ids))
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
  const nested = rowsOf<{ id: string }>(
    await db.execute(sql`select m.id from ${messages} m
      join ${threads} t on t.id = ${row.id}::uuid
      where m.org_id = t.org_id and m.channel_id = t.context_channel_id
        and m.created_at >= t.context_first_at and m.created_at <= t.context_last_at
        and m.thread_id is null and m.deleted_at is null and m.id <> t.root_message_id
        and not (m.id = any(t.context_excluded_message_ids))
        and exists (select 1 from ${messages} r where r.org_id = m.org_id and r.thread_id = m.id
          and r.deleted_at is null)
      limit 20`),
  ).map((r) => r.id);
  if (nested.length > 0) {
    throw new ConflictError("Some of these messages have replies of their own", "thread.range_has_replies", {
      messageIds: nested,
    });
  }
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
  const participatedFor = (alias: "root" | "l") => {
    const row = sql.raw(alias);
    return sql`(${row}.author_user_id = ${userId} or exists (select 1 from ${messages} pm
      where pm.org_id = ${orgId}::uuid and pm.channel_id = ${row}.channel_id and pm.thread_id = ${row}.id
        and pm.thread_id is not null and pm.author_user_id = ${userId} and pm.deleted_at is null))`;
  };
  const workingFor = (rootId: SQL) => sql`exists (select 1 from ${schema.agentRuns} ar where ar.org_id = ${orgId}::uuid
    and ar.thread_root_id = ${rootId} and (ar.status in ('queued', 'running')
      or exists (select 1 from ${schema.agentConsultations} hc
        join ${schema.agentRuns} hr on hr.id = hc.target_run_id and hr.status in ('queued', 'running')
        where hc.org_id = ${orgId}::uuid and hc.asker_run_id = ar.id and hc.status = 'open')))`;
  const needsYouSinceFor = (alias: "root" | "l") => {
    const row = sql.raw(alias);
    const p = participatedFor(alias);
    return sql`(select min(y.at) from (
      select aq.created_at as at from ${schema.agentQuestions} aq where aq.org_id = ${orgId}::uuid
        and aq.channel_id = ${row}.channel_id and aq.thread_id = ${row}.id and aq.status = 'open'
        and aq.expires_at > now()
        and (aq.requested_for_user_id = ${userId} or (aq.requested_for_user_id is null and ${p}))
      union all
      -- Who decides by the one rule of decides(): a role, the agent's owner, the people it names, a cover.
      select ${schema.approvals.createdAt} from ${schema.approvals} where ${schema.approvals.orgId} = ${orgId}::uuid
        and ${schema.approvals.status} = 'pending' and ${schema.approvals.threadRootId} = ${row}.id
        and ${decidableBySql(userId)}
    ) y)`;
  };
  // The agent wrote the root or a reply, or ran in the thread.
  const agentFilter = input.agentId
    ? sql`and (root.author_agent_id = ${input.agentId}::uuid
        or exists (select 1 from ${messages} am where am.org_id = ${orgId}::uuid and am.channel_id = root.channel_id
          and am.thread_id = root.id and am.thread_id is not null and am.author_agent_id = ${input.agentId}::uuid)
        or exists (select 1 from ${schema.agentRuns} ar2 where ar2.org_id = ${orgId}::uuid
          and ar2.thread_root_id = root.id and ar2.agent_id = ${input.agentId}::uuid))`
    : sql``;
  // One channel's list: an administrator reads it without being in it (ADR 0151). The Threads page stays their own.
  const inList = input.channelId
    ? sql`c.id = ${input.channelId}::uuid and (cm.id is not null
        or (c.kind = 'channel' and ${maySql(sql`${orgId}::uuid`, sql`${userId}::text`, "administrator")}))`
    : sql`cm.id is not null`;
  // Selective tabs/filters narrow candidate roots before scanning thread replies. Every seeded path still requires
  // either a live reply or a `threads` row (`r.root_id is not null or t.root_message_id is not null`) to match the
  // unfiltered candidate set.
  const isStateSeed = !input.rootId && !input.anyState && (tab === "closed" || tab === "archived");
  const isMissionSeed = !input.rootId && !input.anyState && tab === "missions";
  const isWorkingSeed = !input.rootId && !input.anyState && tab === "working";
  const isNeedsYouSeed = !input.rootId && !isStateSeed && !isMissionSeed && !isWorkingSeed && Boolean(input.needsYou);
  const isUnreadSeed =
    !input.rootId && !isStateSeed && !isMissionSeed && !isWorkingSeed && !isNeedsYouSeed && Boolean(input.unreadOnly);
  const seedPrefixCte = isUnreadSeed
    ? sql`, followed as materialized (
        select f.channel_id, f.root_id,
          greatest(v.joined_at, coalesce(tr.last_read_at, '-infinity'::timestamptz)) as read_at,
          mt.context_moved_message_ids
        from (${followedThreadsSql(
          orgId,
          userId,
          input.channelId ? { channelIds: sql`array[${input.channelId}::uuid]` } : undefined,
        )}) f
        join visible v on v.id = f.channel_id
        left join ${schema.threadReads} tr on tr.org_id = ${orgId}::uuid and tr.user_id = ${userId}
          and tr.root_message_id = f.root_id
        left join ${threads} mt on mt.org_id = ${orgId}::uuid and mt.root_message_id = f.root_id
      )`
    : sql``;
  const seedSql: SQL | null = isStateSeed
    ? sql`select t.channel_id, t.root_message_id as root_id from ${threads} t
        join visible v on v.id = t.channel_id
        where t.org_id = ${orgId}::uuid and t.state = ${tab}`
    : isMissionSeed
      ? sql`select mi.channel_id, mi.thread_root_id as root_id from ${schema.missions} mi
          join visible v on v.id = mi.channel_id
          where mi.org_id = ${orgId}::uuid`
      : isWorkingSeed
        ? sql`select ar.channel_id, ar.thread_root_id as root_id from ${schema.agentRuns} ar
            join visible v on v.id = ar.channel_id
            where ar.org_id = ${orgId}::uuid and ar.status in ('queued', 'running')
            union
            select ar.channel_id, ar.thread_root_id as root_id from ${schema.agentConsultations} hc
            join ${schema.agentRuns} hr on hr.id = hc.target_run_id and hr.status in ('queued', 'running')
            join ${schema.agentRuns} ar on ar.id = hc.asker_run_id and ar.org_id = ${orgId}::uuid
            join visible v on v.id = ar.channel_id
            where hc.org_id = ${orgId}::uuid and hc.status = 'open'`
        : isNeedsYouSeed
          ? sql`select aq.channel_id, aq.thread_id as root_id from ${schema.agentQuestions} aq
              join visible v on v.id = aq.channel_id
              where aq.org_id = ${orgId}::uuid and aq.status = 'open' and aq.expires_at > now()
                and aq.thread_id is not null
              union
              select ${schema.approvals.channelId}, ${schema.approvals.threadRootId} from ${schema.approvals}
              join visible v on v.id = ${schema.approvals.channelId}
              where ${schema.approvals.orgId} = ${orgId}::uuid and ${schema.approvals.status} = 'pending'
                and ${schema.approvals.threadRootId} is not null and ${decidableBySql(userId)}`
          : isUnreadSeed
            ? sql`select f.channel_id, f.root_id from followed f
                where exists (select 1 from ${messages} ur where ${unreadReplyAtSql(
                  orgId,
                  userId,
                  sql`f.channel_id`,
                  sql`f.root_id`,
                  sql`f.read_at`,
                  sql`f.context_moved_message_ids`,
                )})`
            : null;
  // Inline `followsThreadSql` when the root message row is already in hand (`root` or `l`): skips re-scanning `messages`
  // for `fr.id = root.id` and bounds reply lookup by `(channel_id, thread_id)` to hit the partial thread index.
  const followsLoadedRootSql = (alias: "root" | "l", metaCol: "meta" | "root_meta") => {
    const row = sql.raw(alias);
    const meta = sql.raw(`${alias}.${metaCol}`);
    return sql`coalesce(
      (select tf.following from ${schema.threadFollows} tf
        where tf.org_id = ${orgId}::uuid and tf.root_message_id = ${row}.id and tf.user_id = ${userId}),
      coalesce(${row}.author_user_id = ${userId} and ${meta}->'routine' is null, false)
      or exists (select 1 from ${messages} fp
        where fp.org_id = ${orgId}::uuid and fp.channel_id = ${row}.channel_id
          and fp.thread_id = ${row}.id and fp.thread_id is not null
          and fp.author_user_id = ${userId} and fp.deleted_at is null)
    )`;
  };
  // When `input.unreadOnly` wasn't the seed itself (e.g. combined with `tab=closed`, `needsYou`, or `rootId`), still apply it.
  const needTrInTop = Boolean(input.unreadOnly) && !isUnreadSeed;
  const unreadCheckWhere = needTrInTop
    ? sql`and ${followsLoadedRootSql("root", "meta")} and exists (select 1 from ${messages} ur where ${unreadReplyAtSql(
        orgId,
        userId,
        sql`root.channel_id`,
        sql`root.id`,
        sql`greatest(s.joined_at, coalesce(tr_f.last_read_at, '-infinity'::timestamptz))`,
        sql`s.context_moved_message_ids`,
      )})`
    : sql``;
  const preRootStateFilter = input.anyState
    ? sql`true`
    : tab === "closed"
      ? sql`oc.state = 'closed'`
      : tab === "archived"
        ? sql`oc.state = 'archived'`
        : sql`oc.state <> 'archived'`;
  const postRootStateFilter =
    !input.anyState && tab === "working"
      ? sql`and ${workingFor(sql`root.id`)}`
      : !input.anyState && tab === "missions"
        ? sql`and exists (select 1 from ${schema.missions} mi
            where mi.org_id = ${orgId}::uuid and mi.thread_root_id = root.id)`
        : sql``;
  const pageUnreadReply = unreadReplyAtSql(
    orgId,
    userId,
    sql`l.channel_id`,
    sql`l.id`,
    sql`greatest(l.joined_at, coalesce(tr.last_read_at, '-infinity'::timestamptz))`,
    sql`l.context_moved_message_ids`,
  );
  const candidatesCtes = seedSql
    ? sql`${seedPrefixCte}, seed as materialized (${seedSql}), replies as materialized (
        select m.channel_id, m.thread_id as root_id, count(*)::int as reply_count, max(m.created_at) as last_at
        from seed s
        join ${messages} m on m.org_id = ${orgId}::uuid and m.channel_id = s.channel_id and m.thread_id = s.root_id
          and m.thread_id is not null
        where m.deleted_at is null
          and not ${quietNoticeSql(sql`m.meta`)}
          and m.meta->>'mediaAfter' is null
          and m.meta->>'workUpdate' is null
          and not ${silentAutoWorkSql(sql`m.meta`)}
        group by m.channel_id, m.thread_id
      ), ordered_candidates as (
        select s.channel_id, s.root_id, v.name as channel_name, v.kind as channel_kind, v.joined_at,
          coalesce(r.reply_count, 0) as reply_count,
          coalesce(r.last_at, root0.created_at) as last_at,
          t.title, coalesce(t.state, 'open') as state, t.opened_by_reply_at, t.created_by, t.closed_by, t.closed_at,
          t.archived_by, t.archived_at, t.resolved_suggested_at, t.context_channel_id, t.context_first_message_id,
          t.context_last_message_id, t.context_first_at, t.context_last_at, t.context_excluded_message_ids,
          t.context_moved, t.context_moved_message_ids
        from seed s
        join visible v on v.id = s.channel_id
        left join replies r on r.channel_id = s.channel_id and r.root_id = s.root_id
        left join ${threads} t on t.org_id = ${orgId}::uuid and t.root_message_id = s.root_id
        left join ${messages} root0 on r.last_at is null and root0.org_id = ${orgId}::uuid
          and root0.channel_id = s.channel_id and root0.id = s.root_id
          and root0.thread_id is null and root0.deleted_at is null
        where (r.root_id is not null or t.root_message_id is not null)
          and (r.last_at is not null or root0.id is not null)
      )`
    : sql`, replies as materialized (
        select m.channel_id, m.thread_id as root_id, count(*)::int as reply_count, max(m.created_at) as last_at
        from ${messages} m
        join visible v on v.id = m.channel_id
        where m.org_id = ${orgId}::uuid
          and m.thread_id is not null and m.deleted_at is null
          and not ${quietNoticeSql(sql`m.meta`)}
          -- An agent's sticker or GIF after its own reply (ADR 0091) and legacy background-work progress updates
          -- (ADR 0121 addendum 2026-11-29) aren't thread replies.
          and m.meta->>'mediaAfter' is null
          and m.meta->>'workUpdate' is null
          and not ${silentAutoWorkSql(sql`m.meta`)}
          ${input.rootId ? sql`and m.thread_id = ${input.rootId}::uuid` : sql``}
        group by m.channel_id, m.thread_id
      ), thread_rows as materialized (
        select t.channel_id, t.root_message_id as root_id, t.title, t.state, t.opened_by_reply_at, t.created_by,
          t.closed_by, t.closed_at, t.archived_by, t.archived_at, t.resolved_suggested_at, t.context_channel_id,
          t.context_first_message_id, t.context_last_message_id, t.context_first_at, t.context_last_at,
          t.context_excluded_message_ids, t.context_moved, t.context_moved_message_ids
        from ${threads} t
        join visible v on v.id = t.channel_id
        where t.org_id = ${orgId}::uuid
          ${input.rootId ? sql`and t.root_message_id = ${input.rootId}::uuid` : sql``}
      ), ordered_candidates as (
        select r.channel_id, r.root_id, v.name as channel_name, v.kind as channel_kind, v.joined_at,
          r.reply_count, r.last_at,
          t.title, coalesce(t.state, 'open') as state, t.opened_by_reply_at, t.created_by, t.closed_by, t.closed_at,
          t.archived_by, t.archived_at, t.resolved_suggested_at, t.context_channel_id, t.context_first_message_id,
          t.context_last_message_id, t.context_first_at, t.context_last_at, t.context_excluded_message_ids,
          t.context_moved, t.context_moved_message_ids
        from replies r
        join visible v on v.id = r.channel_id
        left join thread_rows t on t.channel_id = r.channel_id and t.root_id = r.root_id
        union all
        select t.channel_id, t.root_id, v.name as channel_name, v.kind as channel_kind, v.joined_at,
          0 as reply_count, root0.created_at as last_at,
          t.title, t.state, t.opened_by_reply_at, t.created_by, t.closed_by, t.closed_at,
          t.archived_by, t.archived_at, t.resolved_suggested_at, t.context_channel_id, t.context_first_message_id,
          t.context_last_message_id, t.context_first_at, t.context_last_at, t.context_excluded_message_ids,
          t.context_moved, t.context_moved_message_ids
        from thread_rows t
        join visible v on v.id = t.channel_id
        join ${messages} root0 on root0.org_id = ${orgId}::uuid and root0.channel_id = t.channel_id
          and root0.id = t.root_id and root0.thread_id is null and root0.deleted_at is null
        where not exists (select 1 from replies r where r.channel_id = t.channel_id and r.root_id = t.root_id)
      )`;
  const rows = rowsOf<ThreadSqlRow>(
    await db.execute(sql`with visible as materialized (
        select c.id, c.name, c.kind, cm.created_at as joined_at from ${channels} c
        left join ${channelMembers} cm on cm.org_id = c.org_id and cm.channel_id = c.id and cm.user_id = ${userId}
        where c.org_id = ${orgId}::uuid and c.archived_at is null and c.kind in ('channel', 'dm') and ${inList}
      )${candidatesCtes}, top_page as materialized (
        select root.id, root.channel_id, s.channel_name, s.channel_kind, s.joined_at, root.created_at,
          root.body, root.meta as root_meta, root.author_type, root.author_user_id, root.author_agent_id,
          s.reply_count, s.last_at, s.title, s.state, s.opened_by_reply_at, s.created_by, s.closed_by, s.closed_at,
          s.archived_by, s.archived_at, s.resolved_suggested_at, s.context_channel_id, s.context_first_message_id,
          s.context_last_message_id, s.context_first_at, s.context_last_at, s.context_excluded_message_ids,
          s.context_moved, s.context_moved_message_ids
        from (
          select oc.* from ordered_candidates oc
          where ${preRootStateFilter}
            ${cursor ? sql`and (oc.last_at, oc.root_id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)` : sql``}
          order by oc.last_at desc, oc.root_id desc
        ) s
        join lateral (
          select r0.id, r0.channel_id, r0.created_at, r0.body, r0.meta, r0.author_type, r0.author_user_id,
            r0.author_agent_id
          from ${messages} r0
          where r0.org_id = ${orgId}::uuid and r0.channel_id = s.channel_id and r0.id = s.root_id
            and r0.thread_id is null and r0.deleted_at is null
          limit 1
        ) root on true
        ${
          needTrInTop
            ? sql`left join lateral (
                select tr.last_read_at from ${schema.threadReads} tr
                where tr.org_id = ${orgId}::uuid and tr.user_id = ${userId} and tr.root_message_id = root.id
                limit 1
              ) tr_f on true`
            : sql``
        }
        where true
          ${postRootStateFilter}
          ${unreadCheckWhere}
          ${agentFilter}
          ${input.needsYou ? sql`and ${needsYouSinceFor("root")} is not null` : sql``}
          ${input.mine ? sql`and (s.created_by = ${userId} or ${participatedFor("root")})` : sql``}
          ${like ? sql`and (s.title ilike ${like} or root.body ilike ${like})` : sql``}
        order by s.last_at desc, s.root_id desc
        limit ${limit + 1}
      )
      select l.id, l.channel_id, l.channel_name, l.channel_kind, l.joined_at, l.created_at,
        l.body, l.root_meta, l.author_type, l.author_user_id, l.author_agent_id,
        l.reply_count, l.last_at, l.title, l.state, l.opened_by_reply_at, l.created_by, l.closed_by, l.closed_at,
        l.archived_by, l.archived_at, l.context_channel_id, l.context_first_message_id,
        l.context_last_message_id, l.context_excluded_message_ids, l.context_moved,
        case when l.context_first_at is null then null else (
          select count(*)::int from ${messages} cx
          where cx.org_id = ${orgId}::uuid and cx.channel_id = l.context_channel_id
            and cx.created_at >= l.context_first_at and cx.created_at <= l.context_last_at
            and cx.deleted_at is null and cx.id <> l.id
            and (cx.thread_id is null or cx.id = any(l.context_moved_message_ids))
            and not (cx.id = any(l.context_excluded_message_ids))
        ) end as context_count,
        ${workingFor(sql`l.id`)} as working,
        ny.needs_you_since,
        -- The model's "resolved?" holds while no message came after the one it read.
        (l.state = 'open' and l.resolved_suggested_at is not null
          and l.resolved_suggested_at >= l.last_at) as suggested_resolved,
        fl.following,
        mi.id as mission_id, mi.agent_id as mission_agent_id, mi.status as mission_status, mi.plan_done as mission_plan_done,
        mi.plan_total as mission_plan_total,
        case when mi.id is null then null else mi.plan_waiting
          + (select count(*)::int from ${schema.missionDecisions} md where md.mission_id = mi.id and md.status = 'pending')
          + (select count(*)::int from ${schema.missionReviews} mr where mr.mission_id = mi.id and mr.status = 'pending')
          + case when mi.owner_id = ${userId} or exists (select 1 from ${schema.missionParticipants} mpc
              where mpc.mission_id = mi.id and mpc.user_id = ${userId} and mpc.role = 'decide')
            then ${pendingCommandsSql(sql`mi.id`)} + case when mi.status = 'awaiting_close' then 1 else 0 end else 0 end
        end as mission_waiting,
        ti.id as task_id, ti.number as task_number, ti.title as task_title, ti.status as task_status,
        ny.needs_you_since is not null as needs_you,
        ${threadWorkRunsSql(orgId)} as work_runs,
        to_char(l.last_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at,
        case when fl.following then (select count(*)::int from (select 1 from ${messages} ur
          where ${pageUnreadReply} limit ${MAX_THREAD_UNREAD}) x) else 0 end
          as unread
      from top_page l
      left join ${schema.missions} mi on mi.org_id = ${orgId}::uuid and mi.thread_root_id = l.id
      -- The task this thread is the conversation of (ADR doug-0018), for who sees that task.
      left join ${schema.issues} ti on ti.org_id = ${orgId}::uuid
        and (ti.conversation_root_id = l.id or ti.thread_root_id = l.id)
        and ${taskSeenSql("ti", sql`${userId}::text`)}
      left join ${schema.threadReads} tr on tr.org_id = ${orgId}::uuid and tr.user_id = ${userId}
        and tr.root_message_id = l.id
      -- OFFSET 0 prevents Postgres from inlining these correlated lateral projections into multiple SELECT columns.
      cross join lateral (select ${needsYouSinceFor("l")} as needs_you_since offset 0) ny
      cross join lateral (select ${input.unreadOnly ? sql`true` : followsLoadedRootSql("l", "root_meta")} as following offset 0) fl
      order by l.last_at desc, l.id desc`),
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
  if (!UUID.test(rootId)) throw new NotFoundError("Thread not found");
  const { channel, membership } = await requireThread(db, actorId, orgId, rootId);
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
  if (!UUID.test(rootId)) throw new NotFoundError("Thread not found");
  const { root } = await requireThread(deps.db, actorId, orgId, rootId);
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
function unreadReplySql(orgId: string, userId: string, root: SQL, joinedAt: SQL): SQL {
  return sql`ur.org_id = ${orgId}::uuid and ur.thread_id = ${root} and ur.deleted_at is null
    and (ur.author_user_id is null or ur.author_user_id <> ${userId})
    and not ${quietNoticeSql(sql`ur.meta`)} and ur.meta->>'mediaAfter' is null and ur.meta->>'workUpdate' is null
    and not ${silentAutoWorkSql(sql`ur.meta`)}
    and ${landedAfterSql({ createdAt: sql`ur.created_at`, id: sql`ur.id` }, sql`greatest(${joinedAt}, ${threadReadAtSql(userId, root)})`)}
    and not exists (select 1 from ${threads} mt where mt.org_id = ${orgId}::uuid and mt.root_message_id = ${root}
      and ur.id = any(mt.context_moved_message_ids))`;
}

/**
 * Like `unreadReplySql`, when the caller already resolved `channelId`, the single read watermark `readAt`, and
 * `context_moved_message_ids` once per thread: hits `(channel_id, thread_id, created_at)` without repeating
 * `thread_reads` (3× inside `landedAfterSql`) or `threads` per reply row.
 */
function unreadReplyAtSql(orgId: string, userId: string, channelId: SQL, root: SQL, readAt: SQL, movedIds: SQL): SQL {
  return sql`ur.org_id = ${orgId}::uuid and ur.channel_id = ${channelId} and ur.thread_id = ${root}
    and ur.thread_id is not null and ur.deleted_at is null
    and (ur.author_user_id is null or ur.author_user_id <> ${userId})
    and not ${quietNoticeSql(sql`ur.meta`)} and ur.meta->>'mediaAfter' is null and ur.meta->>'workUpdate' is null
    and not ${silentAutoWorkSql(sql`ur.meta`)}
    and ${landedAfterSql({ createdAt: sql`ur.created_at`, id: sql`ur.id` }, readAt)}
    and not coalesce(ur.id = any(${movedIds}), false)`;
}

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
  const { root } = await requireThread(deps.db, actorId, orgId, rootId);
  await deps.db
    .insert(schema.threadReads)
    .values({ orgId, channelId: root.channelId, rootMessageId: root.id, userId: actorId, lastReadAt: at })
    .onConflictDoUpdate({
      target: [schema.threadReads.rootMessageId, schema.threadReads.userId],
      set: { lastReadAt: sql`greatest(${schema.threadReads.lastReadAt}, excluded.last_read_at)` },
    });
  const place = { channelId: root.channelId, threadId: root.id };
  await resolveNotifications(deps, orgId, { place, userIds: [actorId], kind: "agent_reply" });
  await readConversationNotifications(deps, orgId, actorId, place, at);
  await publishUserEvent(deps.pubsub, orgId, actorId, {
    type: "thread.read",
    threadId: root.id,
    channelId: root.channelId,
    lastReadAt: at.toISOString(),
  });
}

export async function markChannelThreadsRead(
  deps: ThreadDeps,
  actorId: string,
  orgId: string,
  channelId: string,
  input: { ids: string[]; through: string },
): Promise<void> {
  await requirePermission(deps.db, actorId, orgId, "read");
  await requireChannelAccess(deps.db, actorId, orgId, channelId);
  const at = new Date(Math.min(Date.now(), Date.parse(input.through)));
  const rows = rowsOf<{ root_message_id: string }>(
    await deps.db.execute(sql`insert into ${schema.threadReads} as tr
        (org_id, channel_id, root_message_id, user_id, last_read_at)
      select c.org_id, c.id, root.id, ${actorId}, ${at.toISOString()}::timestamptz
      from ${channels} c
      join ${messages} root on root.org_id = c.org_id and root.channel_id = c.id
      left join ${channelMembers} cm on cm.org_id = c.org_id and cm.channel_id = c.id and cm.user_id = ${actorId}
      where c.org_id = ${orgId}::uuid and c.id = ${channelId}::uuid and c.archived_at is null
        and c.kind in ('channel', 'dm') and root.thread_id is null and root.deleted_at is null
        and (cm.id is not null or (c.kind = 'channel' and ${maySql(sql`${orgId}::uuid`, sql`${actorId}::text`, "administrator")}))
        and ${inArray(sql`root.id`, input.ids)}
        and not exists (select 1 from ${threads} t where t.org_id = c.org_id and t.root_message_id = root.id
          and t.state = 'archived')
        and ${followsThreadSql(orgId, actorId, sql`root.id`)}
        and exists (select 1 from ${messages} ur where ${unreadReplySql(orgId, actorId, sql`root.id`, sql`cm.created_at`)}
          and not ${landedAfterSql({ createdAt: sql`ur.created_at`, id: sql`ur.id` }, at)})
      order by root.id
      on conflict (root_message_id, user_id) do update set last_read_at = excluded.last_read_at
        where tr.last_read_at < excluded.last_read_at
      returning root_message_id`),
  );
  const first = rows[0];
  if (!first) return;
  const threadIds = rows.map((row) => row.root_message_id);
  const place = { channelId, threadIds };
  await resolveNotifications(deps, orgId, { place, userIds: [actorId], kind: "agent_reply", through: at });
  await readConversationNotifications(deps, orgId, actorId, place, at);
  await publishUserEvent(deps.pubsub, orgId, actorId, {
    type: "thread.read",
    threadId: first.root_message_id,
    threadIds,
    channelId,
    lastReadAt: at.toISOString(),
  });
}

/** How many threads I follow have a reply I haven't read (the Threads entry's mark), at most `MAX_THREAD_UNREAD`. */
export async function countUnreadThreads(db: Database, userId: string, orgId: string): Promise<number> {
  await requirePermission(db, userId, orgId, "read");
  const [row] = rowsOf<{ n: number | string }>(
    await db.execute(sql`with visible as materialized (
        select c.id as channel_id, cm.created_at as joined_at from ${channelMembers} cm
        join ${channels} c on c.id = cm.channel_id and c.org_id = ${orgId}::uuid and c.archived_at is null
          and c.kind in ('channel', 'dm')
        where cm.org_id = ${orgId}::uuid and cm.user_id = ${userId}
      ), followed as materialized (
        select f.channel_id, f.root_id,
          greatest(v.joined_at, coalesce(tr.last_read_at, '-infinity'::timestamptz)) as read_at,
          mt.context_moved_message_ids
        from (${followedThreadsSql(orgId, userId)}) f
        join visible v on v.channel_id = f.channel_id
        left join ${schema.threadReads} tr on tr.org_id = ${orgId}::uuid and tr.user_id = ${userId}
          and tr.root_message_id = f.root_id
        left join ${threads} mt on mt.org_id = ${orgId}::uuid and mt.root_message_id = f.root_id
      )
      select count(*)::int as n from (
        select 1 from followed f
        where exists (
          select 1 from ${messages} ur
          where ${unreadReplyAtSql(orgId, userId, sql`f.channel_id`, sql`f.root_id`, sql`f.read_at`, sql`f.context_moved_message_ids`)}
        )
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
      and pr.channel_id = aq.channel_id and pr.id = aq.thread_id and pr.deleted_at is null
      and pr.author_user_id = ${userId})
    or exists (select 1 from ${messages} pm where pm.org_id = ${orgId}::uuid
      and pm.channel_id = aq.channel_id and pm.thread_id = aq.thread_id and pm.thread_id is not null
      and pm.author_user_id = ${userId} and pm.deleted_at is null))`;
  const [row] = rowsOf<{ n: number | string }>(
    await db.execute(sql`with visible as materialized (
        select c.id, cm.created_at as joined_at from ${channelMembers} cm
        join ${channels} c on c.id = cm.channel_id and c.org_id = ${orgId}::uuid and c.archived_at is null
          and c.kind in ('channel', 'dm')
        where cm.org_id = ${orgId}::uuid and cm.user_id = ${userId}
      ), waiting as (
        select aq.channel_id, aq.thread_id as root_id from ${schema.agentQuestions} aq
        join visible v on v.id = aq.channel_id
        where aq.org_id = ${orgId}::uuid and aq.status = 'open' and aq.expires_at > now() and aq.thread_id is not null
          and (aq.requested_for_user_id = ${userId} or (aq.requested_for_user_id is null and ${took}))
        union
        select ${schema.approvals.channelId}, ${schema.approvals.threadRootId} from ${schema.approvals}
        join visible v on v.id = ${schema.approvals.channelId}
        where ${schema.approvals.orgId} = ${orgId}::uuid and ${schema.approvals.status} = 'pending'
          and ${schema.approvals.threadRootId} is not null and ${decidableBySql(userId)}
        union
        select ur.channel_id, ur.thread_id from visible v
        join ${messages} ur on ur.org_id = ${orgId}::uuid and ur.channel_id = v.id and ur.deleted_at is null
          and cardinality(ur.mentioned_user_ids) > 0 and ${userId} = any(ur.mentioned_user_ids)
          and ur.thread_id is not null
          and (ur.author_user_id is null or ur.author_user_id <> ${userId})
          and not ${quietNoticeSql(sql`ur.meta`)} and ur.meta->>'mediaAfter' is null and ur.meta->>'workUpdate' is null
          and not ${silentAutoWorkSql(sql`ur.meta`)}
          and ur.created_at > v.joined_at - ${PLACE_KEPT_MS / 1000}::int * interval '1 second'
        left join ${schema.threadReads} tr on tr.org_id = ${orgId}::uuid and tr.user_id = ${userId}
          and tr.root_message_id = ur.thread_id
        left join ${threads} mt on mt.org_id = ${orgId}::uuid and mt.root_message_id = ur.thread_id
        where ${landedAfterSql({ createdAt: sql`ur.created_at`, id: sql`ur.id` }, sql`greatest(v.joined_at, coalesce(tr.last_read_at, '-infinity'::timestamptz))`)}
          and not coalesce(ur.id = any(mt.context_moved_message_ids), false)
      )
      select count(*)::int as n from (select w.root_id from waiting w
        join ${messages} root on root.org_id = ${orgId}::uuid and root.channel_id = w.channel_id
          and root.id = w.root_id and root.thread_id is null and root.deleted_at is null
        left join ${threads} t on t.org_id = ${orgId}::uuid and t.root_message_id = root.id
        where coalesce(t.state, 'open') <> 'archived'
          and not exists (select 1 from ${schema.missions} mi where mi.org_id = ${orgId}::uuid
            and mi.thread_root_id = root.id)
        limit ${MAX_THREAD_UNREAD}) x`),
  );
  return Number(row?.n ?? 0);
}

/** A task's conversation with something I haven't read (ADR 0145): replies, and of them the ones that mention me. */
export type UnreadTask = AppApi.UnreadTask;

/**
 * The tasks whose conversation has a reply I haven't read, by the threads' rule (`unreadReplySql`, at most
 * `MAX_THREAD_UNREAD` each), only where I see the task now: people are never members of a task's channel, so there is
 * no joining to count from, and a mention counts until I read it there.
 */
export async function unreadTaskConversations(db: Database, userId: string, orgId: string): Promise<UnreadTask[]> {
  await requirePermission(db, userId, orgId, "read");
  const rows = rowsOf<{ id: string; following: boolean; n: number | string; m: number | string }>(
    await db.execute(sql`select i.id, f.following, u.n, u.m from ${schema.issues} i
        cross join lateral (select ${followsThreadSql(orgId, userId, sql`i.conversation_root_id`)} as following) f
        cross join lateral (select count(*)::int as n,
            count(*) filter (where ${userId} = any(ur.mentioned_user_ids))::int as m
          from (select ur.mentioned_user_ids from ${messages} ur
            where ${unreadReplySql(orgId, userId, sql`i.conversation_root_id`, sql`'-infinity'::timestamptz`)}
            limit ${MAX_THREAD_UNREAD}) ur) u
        where i.org_id = ${orgId}::uuid and i.conversation_channel_id is not null and i.conversation_root_id is not null
          and (u.m > 0 or (f.following and u.n > 0))
          and ${taskReaderSql(sql`i.conversation_channel_id`, sql`${userId}`)}`),
  );
  return rows.map((r) => ({
    issueId: r.id,
    unread: Number(r.following === true ? r.n : r.m),
    mentions: Number(r.m),
  }));
}

/** A live file's conversation with something I haven't read (ADR 0199): replies, and of them those that mention me. */
export type UnreadFile = AppApi.UnreadFile;

/**
 * The live files whose conversation has a reply I haven't read, by the threads' rule (`unreadReplySql`, at most
 * `MAX_THREAD_UNREAD` each), only where I read the file now (`unreadTaskConversations` for files): people are never
 * members of a file's channel, and a mention counts until I read it there.
 */
export async function unreadFileConversations(db: Database, userId: string, orgId: string): Promise<UnreadFile[]> {
  await requirePermission(db, userId, orgId, "read");
  const rows = rowsOf<{ id: string; following: boolean; n: number | string; m: number | string }>(
    await db.execute(sql`select fa.id, f.following, u.n, u.m from ${schema.artifacts} fa
        cross join lateral (select ${followsThreadSql(orgId, userId, sql`fa.conversation_root_id`)} as following) f
        cross join lateral (select count(*)::int as n,
            count(*) filter (where ${userId} = any(ur.mentioned_user_ids))::int as m
          from (select ur.mentioned_user_ids from ${messages} ur
            where ${unreadReplySql(orgId, userId, sql`fa.conversation_root_id`, sql`'-infinity'::timestamptz`)}
            limit ${MAX_THREAD_UNREAD}) ur) u
        where fa.org_id = ${orgId}::uuid and fa.conversation_channel_id is not null
          and fa.conversation_root_id is not null and fa.deleted_at is null
          and (u.m > 0 or (f.following and u.n > 0))
          and ${fileConversationReaderSql(sql`fa.conversation_channel_id`, sql`${userId}`)}`),
  );
  return rows.map((r) => ({
    artifactId: r.id,
    unread: Number(r.following === true ? r.n : r.m),
    mentions: Number(r.m),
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
      contextFirstAt: threads.contextFirstAt,
      contextLastAt: threads.contextLastAt,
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
    row?.contextChannelId && row.contextFirstAt && row.contextLastAt
      ? {
          channelId: row.contextChannelId,
          firstAt: row.contextFirstAt,
          lastAt: row.contextLastAt,
          excluded: row.contextExcludedMessageIds,
          title: row.title,
        }
      : null;
  return { range, missionId: row?.missionId ?? null, missionMachineId: row?.missionMachineId ?? null };
}
