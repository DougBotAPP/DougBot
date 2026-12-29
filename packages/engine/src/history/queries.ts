import type { BlobStoreResolver } from "@dougbot/adapters";
import {
  and,
  type Database,
  desc,
  type Executor,
  eq,
  gte,
  inArray,
  isNull,
  lt,
  lte,
  ne,
  notInArray,
  or,
  rowsOf,
  type SQL,
  schema,
  sql,
} from "@dougbot/db";
import { type BlockSpec, blockSpecText, parseBlockSpec } from "@dougbot/ui/blocks/spec";
import { type AgentsDmReads, agentsDmReads, readerOf } from "../agents-dm-reads";
import { runAuthorityForHeader, UUID } from "../authority";
import { blockShows } from "../block-state";
import { inSessionSql, type SessionWindow, sessionWindowAt } from "../conversation-sessions";
import { isAgentOnlyDm } from "../dms";
import { messageDatesPartitionBounds, messageIdPartitionBounds } from "../message-partition";
import { quietNoticeSql } from "../notices";
import { getMembership } from "../organizations";
import { isRoutineRoomKey, routineRoomKey } from "../routine-brief";
import { mainTimelineSql } from "../run-scope";
import { replyThreadOf } from "../runs";
import { readRefusal } from "../standing";
import { channelReaderSql } from "../task-access";
import { rangeStillVisible, threadRunInfo } from "../threads";
import { visualPageText } from "./visual-page-text";

/**
 * Strict conversation-bound history scope and keyset queries (docs/adr/doug-0092-history-recall-and-session-handoff.md).
 * Every read is anchored to the calling run (`ctx.orgId`, `ctx.agentId`, `ctx.channelId`, `ctx.runId`), checks both
 * the agent's membership and the person behind the run (`channelReaderSql`, never letting an administrator read another
 * person's DM), isolates exchanges in agents-only DMs (`agentsDmReads`), enforces the active "Nova sessão" window
 * (`sessionWindowAt`, `inSessionSql`), resolves anchor timestamps in the database for partition pruning on `messages`,
 * and re-verifies returned rows after reading to prevent TOCTOU leaks across concurrent resets, deletes or edits.
 */

const {
  agentRuns,
  agents,
  artifacts,
  artifactVersions,
  blobs,
  blockStates,
  channelMembers,
  channels,
  messages,
  users,
} = schema;

export const HISTORY_UNAVAILABLE_MESSAGE = "History is unavailable in this conversation.";

export class HistoryReferenceUnavailable extends Error {
  constructor() {
    super("History reference is unavailable. Read recent history again.");
  }
}

export interface ConversationScopeInput {
  orgId: string;
  agentId: string;
  channelId: string;
  threadRootId?: string | null;
  runId: string;
}

export interface ConversationScope {
  orgId: string;
  agentId: string;
  runId: string;
  runCreatedAt: Date;
  channelId: string;
  channelKind: schema.ChannelKind;
  /** Already checked when resolving access to this conversation. */
  routineRoom: boolean;
  /** Null for a flat channel/DM conversation; the thread root message id when the run is inside a thread. */
  threadRootId: string | null;
  kind: "thread" | "channel";
  /** The active `conversation_sessions.id` for this run, or null when no "Nova sessão" boundary precedes it. */
  resetSessionId: string | null;
  sessionWindow: SessionWindow | null;
  /** True when `resetSessionId !== null` and the conversation has at least one message before the boundary. */
  hasEarlierChat: boolean;
  /** Context range when a thread was created from a range of messages and the range is still visible. */
  range: {
    channelId: string;
    firstAt: Date;
    lastAt: Date;
    excluded: string[];
  } | null;
  dmReads: AgentsDmReads | null;
}

export interface HistoryAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
}

export interface HistoryMessageRow {
  /** Internal provenance for rendering consecutive messages in a session handoff. */
  origin?: schema.MessageOrigin;
  channelId?: string;
  threadId?: string | null;
  id: string;
  createdAt: Date;
  /** PostgreSQL orders ties within the millisecond before it compares UUIDs. */
  micros?: number;
  editedAt: Date | null;
  authorType: "person" | "agent" | "app";
  authorUserId: string | null;
  authorAgentId: string | null;
  /** `"assistant"` for the calling agent's own messages; `"user"` for people and other agents. */
  author: "user" | "assistant";
  /** Display name or handle of the sender (`"Ana"`, `"Ada (@ada)"`). */
  authorName: string;
  /** When an agent sent the message to other agents (`mentionedAgentIds`), their ids. */
  sentTo?: string[];
  /** When the message answers a choice card or block, who answered it. */
  answeredBy?: { id: string; name: string };
  body: string;
  agentRunId: string | null;
  meta: Record<string, unknown>;
  attachments: HistoryAttachment[];
  /** A linked page's title, or null if the scoped lookup found none. */
  blockTitle?: string | null;
}

export interface HistorySelection {
  /** Messages already delivered in the current request, outside a replacement handoff. */
  excludeIds?: string[];
  messageId?: string;
  before?: string;
  author?: "user" | "assistant";
  /** Search returns page hints, never attachment details or file bytes. */
  search?: { after: string | null };
  limit: number;
}

/** Resolves and validates the calling run's conversation scope. Fails closed on any mismatch or missing access. */
export async function resolveConversationScope(db: Executor, ctx: ConversationScopeInput): Promise<ConversationScope> {
  if (!UUID.test(ctx.orgId) || !UUID.test(ctx.agentId) || !UUID.test(ctx.channelId) || !UUID.test(ctx.runId)) {
    throw new Error(HISTORY_UNAVAILABLE_MESSAGE);
  }

  const [run] = await db
    .select({
      id: agentRuns.id,
      orgId: agentRuns.orgId,
      agentId: agentRuns.agentId,
      channelId: agentRuns.channelId,
      threadRootId: agentRuns.threadRootId,
      triggerMessageId: agentRuns.triggerMessageId,
      replyInThread: agentRuns.replyInThread,
      background: agentRuns.background,
      createdAt: agentRuns.createdAt,
      channel: { kind: channels.kind, visibility: channels.visibility, dmKey: channels.dmKey },
      agentMember: sql<boolean>`exists (select 1 from ${channelMembers}
        where ${channelMembers.orgId} = ${agentRuns.orgId} and ${channelMembers.channelId} = ${agentRuns.channelId}
        and ${channelMembers.agentId} = ${agentRuns.agentId})`,
    })
    .from(agentRuns)
    .innerJoin(channels, and(eq(channels.orgId, agentRuns.orgId), eq(channels.id, agentRuns.channelId)))
    .where(
      and(
        isNull(channels.deletedAt),
        isNull(channels.archivedAt),
        eq(agentRuns.id, ctx.runId),
        eq(agentRuns.orgId, ctx.orgId),
        eq(agentRuns.agentId, ctx.agentId),
        eq(agentRuns.channelId, ctx.channelId),
      ),
    );
  if (!run) throw new Error(HISTORY_UNAVAILABLE_MESSAGE);

  // If the caller supplied threadRootId, it must match the run's threadRootId (or channelId for flat runs).
  if (ctx.threadRootId && ctx.threadRootId !== run.threadRootId && ctx.threadRootId !== run.channelId) {
    throw new Error(HISTORY_UNAVAILABLE_MESSAGE);
  }

  // Check channel state and access in the same snapshot as the run that anchors the read.
  const channel = run.channel;

  // Routine room key must belong to this agent (`routineRoomKey`: `routine|a:<agent>|r:<routine>`; the check read
  // `a:<agent>` before 2026-12-06, so no routine room's history or handoff was ever read).
  const routineRoom = isRoutineRoomKey(channel.dmKey);
  if (routineRoom && !channel.dmKey?.startsWith(routineRoomKey(ctx.agentId, ""))) {
    throw new Error(HISTORY_UNAVAILABLE_MESSAGE);
  }

  // Verify the agent can access this channel: a public channel, or an explicit channel_members row.
  const isPublicChannel = channel.kind === "channel" && channel.visibility === "public" && !routineRoom;
  if (!isPublicChannel && run.agentMember !== true && String(run.agentMember) !== "t")
    throw new Error(HISTORY_UNAVAILABLE_MESSAGE);

  const authority = await runAuthorityForHeader(db, run);
  const agentsDm = isAgentOnlyDm(channel) && !routineRoom;

  if (!agentsDm && !routineRoom && authority.kind === "person") {
    const membership = await getMembership(db as Database, authority.personId, ctx.orgId);
    if (!membership || readRefusal(membership.standing)) {
      throw new Error(HISTORY_UNAVAILABLE_MESSAGE);
    }
    if (!isPublicChannel) {
      const [reads] = rowsOf<{ ok: boolean }>(
        await db.execute(
          sql`select ${channelReaderSql(sql`${ctx.channelId}::uuid`, sql`${authority.personId}::text`)} as ok`,
        ),
      );
      if (reads?.ok !== true && String(reads?.ok) !== "t") {
        throw new Error(HISTORY_UNAVAILABLE_MESSAGE);
      }
    }
  }

  const dmReads = agentsDm ? await agentsDmReads(db, ctx.orgId, ctx.channelId, async () => readerOf(authority)) : null;

  const sessionWindow = await sessionWindowAt(db, ctx.orgId, ctx.channelId, run.createdAt, run.id, { fresh: true });

  const threadRootId = replyThreadOf(run);
  const kind: "thread" | "channel" = threadRootId ? "thread" : "channel";

  let range: ConversationScope["range"] = null;
  if (threadRootId) {
    const info = await threadRunInfo(db as Database, ctx.orgId, threadRootId).catch(() => null);
    const rawRange = info?.range ?? null;
    if (rawRange) {
      const visible =
        rawRange.channelId === ctx.channelId ||
        (await rangeStillVisible(db as Database, ctx.orgId, ctx.channelId, rawRange.channelId).catch(() => false));
      if (visible) {
        range = {
          channelId: rawRange.channelId,
          firstAt: rawRange.firstAt,
          lastAt: rawRange.lastAt,
          excluded: rawRange.excluded,
        };
      }
    }
  }

  let hasEarlierChat = false;
  if (sessionWindow) {
    const [earlier] = await db
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.orgId, ctx.orgId),
          eq(messages.channelId, ctx.channelId),
          isNull(messages.deletedAt),
          threadRootId ? or(eq(messages.id, threadRootId), eq(messages.threadId, threadRootId)) : mainTimelineSql(),
          lt(messages.createdAt, sql`${sessionWindow.fromIso ?? sessionWindow.from.toISOString()}::timestamptz`),
          sql`not (${inSessionSql(sessionWindow, run.id)})`,
        ),
      )
      .limit(1);
    hasEarlierChat = Boolean(earlier);
  }

  return {
    orgId: ctx.orgId,
    agentId: ctx.agentId,
    runId: run.id,
    runCreatedAt: run.createdAt,
    channelId: ctx.channelId,
    channelKind: channel.kind as schema.ChannelKind,
    routineRoom,
    threadRootId,
    kind,
    resetSessionId: sessionWindow?.sessionId ?? null,
    sessionWindow,
    hasEarlierChat,
    range,
    dmReads,
  };
}

/** Builds the SQL predicate for messages visible in `scope`. */
export function allowedMessagesSql(scope: ConversationScope): SQL {
  const base = and(
    eq(messages.orgId, scope.orgId),
    isNull(messages.deletedAt),
    sql`not ${quietNoticeSql(sql`${messages.meta}`)}`,
    sql`coalesce(${messages.meta}->>'ack', '') <> 'true'`,
    sql`(${messages.meta}->'notice' is null or ${messages.authorAgentId} = ${scope.agentId}::uuid)`,
    scope.sessionWindow ? inSessionSql(scope.sessionWindow, scope.runId) : undefined,
  ) as SQL;

  if (scope.kind === "channel" || !scope.threadRootId) {
    return and(base, eq(messages.channelId, scope.channelId), mainTimelineSql()) as SQL;
  }

  const inThread = and(
    eq(messages.channelId, scope.channelId),
    or(eq(messages.id, scope.threadRootId), eq(messages.threadId, scope.threadRootId)),
  ) as SQL;

  if (!scope.range) {
    return and(base, inThread) as SQL;
  }

  const inRange = and(
    eq(messages.channelId, scope.range.channelId),
    mainTimelineSql(),
    gte(messages.createdAt, scope.range.firstAt),
    lte(messages.createdAt, scope.range.lastAt),
    ne(messages.id, scope.threadRootId),
    scope.range.excluded.length > 0 ? notInArray(messages.id, scope.range.excluded) : undefined,
  ) as SQL;

  return and(base, or(inThread, inRange)) as SQL;
}

function extractMetaAttachments(meta: Record<string, unknown> | null | undefined): HistoryAttachment[] {
  const out: HistoryAttachment[] = [];
  const seen = new Set<string>();
  const add = (id: unknown, name: unknown, mimeType: unknown, size: unknown) => {
    if (typeof id !== "string" || !id || seen.has(id)) return;
    seen.add(id);
    out.push({
      id,
      name: typeof name === "string" && name.trim() ? name.trim() : "file",
      mimeType: typeof mimeType === "string" && mimeType.trim() ? mimeType.trim() : "application/octet-stream",
      size: typeof size === "number" && Number.isFinite(size) ? size : 0,
    });
  };
  if (Array.isArray(meta?.attachments)) {
    for (const item of meta.attachments as Record<string, unknown>[]) {
      if (item && typeof item === "object") {
        add(item.id, item.name ?? item.title, item.mimeType ?? item.contentType, item.size);
      }
    }
  }
  if (Array.isArray(meta?.artifacts)) {
    for (const item of meta.artifacts as (Record<string, unknown> | string)[]) {
      if (typeof item === "string") add(item, "file", "application/octet-stream", 0);
      else if (item && typeof item === "object") {
        add(item.id, item.title ?? item.name, item.mimeType ?? item.contentType, item.size);
      }
    }
  }
  return out;
}

function linkedArtifactIdsOf(meta: Record<string, unknown> | null | undefined): { id: string; version?: number }[] {
  const out: { id: string; version?: number }[] = [];
  const seen = new Set<string>();
  const push = (id: unknown, version?: unknown) => {
    if (typeof id !== "string" || !UUID.test(id) || seen.has(id)) return;
    seen.add(id);
    out.push({
      id,
      ...(typeof version === "number" && Number.isSafeInteger(version) ? { version } : {}),
    });
  };
  if (Array.isArray(meta?.artifacts)) {
    for (const f of meta.artifacts as (Record<string, unknown> | string)[]) {
      if (typeof f === "string") push(f);
      else if (f && typeof f === "object") push(f.id, f.version);
    }
  }
  if (Array.isArray(meta?.artifactIds)) {
    for (const id of meta.artifactIds) push(id);
  }
  const block = meta?.block;
  if (typeof block === "string") push(block);
  else if (block && typeof block === "object")
    push((block as { id?: unknown }).id, (block as { version?: unknown }).version);
  return out;
}

/**
 * Reads messages in `scope`, newest first, with database-anchored keyset pagination (`before` or `messageId`).
 * Throws `HistoryReferenceUnavailable` when `messageId` or `before` is not found within `scope`.
 */
export async function readConversationHistory(
  db: Executor,
  scope: ConversationScope,
  selection: HistorySelection,
): Promise<{ resetSessionId: string | null; messages: HistoryMessageRow[] }> {
  const page = await readHistoryPage(db, scope, selection);
  return { resetSessionId: scope.resetSessionId, messages: page.messages };
}

type PageKey = { id: string; at: string };

/** Only an internal continuation may reuse a key. An external cursor always resolves
 * its id in a new scoped read, including the reader check for an agents' DM. */
export async function* handoffPages(db: Executor, scope: ConversationScope, excludeIds?: string[]) {
  let key: PageKey | undefined;
  do {
    const page = await readHistoryPage(db, scope, { excludeIds, limit: 20 }, key);
    if (!page.messages.length) return;
    yield page.messages;
    key = page.next;
  } while (key);
}

async function readHistoryPage(db: Executor, scope: ConversationScope, selection: HistorySelection, cursor?: PageKey) {
  const allowed = allowedMessagesSql(scope);
  const anchorId = selection.messageId ?? selection.before;
  const singleMessage = selection.messageId !== undefined;
  // A JS Date drops microseconds. Preserve Postgres's exact key through the anchor and every internal
  // page, including a batch in an agent-only DM whose rows all turn out to belong to someone else.
  const storedTime = sql<string>`${messages.createdAt}::text`;
  let next: PageKey | undefined;
  if (anchorId !== undefined) {
    if (!UUID.test(anchorId)) throw new HistoryReferenceUnavailable();
    // A direct read can check the id in its one scoped query. Check an agent-only DM's reader up front too.
    if (!singleMessage || scope.dmReads) {
      const anchorBound = messageIdPartitionBounds(anchorId);
      [cursor] = await db
        .select({ id: messages.id, at: storedTime })
        .from(messages)
        .where(and(allowed, eq(messages.id, anchorId), anchorBound))
        .limit(1);
      if (!cursor && anchorBound) {
        [cursor] = await db
          .select({ id: messages.id, at: storedTime })
          .from(messages)
          .where(and(allowed, eq(messages.id, anchorId)))
          .limit(1);
      }
      if (!cursor || (scope.dmReads && !(await scope.dmReads.ofMessages([cursor.id]))))
        throw new HistoryReferenceUnavailable();
    }
  }

  const authorFilter =
    selection.author === "assistant"
      ? and(eq(messages.authorType, "agent"), eq(messages.authorAgentId, scope.agentId))
      : selection.author === "user"
        ? or(
            ne(messages.authorType, "agent"),
            isNull(messages.authorAgentId),
            ne(messages.authorAgentId, scope.agentId),
          )
        : undefined;

  const targetCount = Math.max(1, selection.limit);
  const batchSize = scope.dmReads ? Math.max(targetCount * 3, 20) : targetCount;

  // Include author names with the scoped page. Both joins use unique ids, so the page
  // boundaries and the DM checks still refer to exactly one row per message.
  const collected: { row: typeof messages.$inferSelect; at: string }[] = [];
  const userNameMap = new Map<string, string>();
  const agentNameMap = new Map<string, string>();
  while (collected.length < targetCount) {
    const singleBound =
      selection.messageId !== undefined && !cursor ? messageIdPartitionBounds(selection.messageId) : undefined;
    const keyset =
      selection.messageId !== undefined
        ? cursor
          ? and(eq(messages.id, selection.messageId), sql`${messages.createdAt} = ${cursor.at}::timestamptz`)
          : eq(messages.id, selection.messageId)
        : cursor
          ? sql`${messages.createdAt} <= ${cursor.at}::timestamptz and
              (${messages.createdAt}, ${messages.id}) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`
          : undefined;
    const loadBatch = (bound: SQL | undefined) =>
      db
        .select({ row: messages, at: storedTime, userName: users.name, agentName: agents.name, handle: agents.handle })
        .from(messages)
        .leftJoin(users, eq(users.id, messages.authorUserId))
        .leftJoin(agents, and(eq(agents.orgId, messages.orgId), eq(agents.id, messages.authorAgentId)))
        .where(
          and(
            allowed,
            authorFilter,
            selection.search?.after ? gte(messages.createdAt, sql`${selection.search.after}::timestamptz`) : undefined,
            keyset,
            bound,
            selection.excludeIds?.length ? notInArray(messages.id, selection.excludeIds) : undefined,
          ),
        )
        .orderBy(desc(messages.createdAt), desc(messages.id))
        .limit(singleMessage ? 1 : batchSize);
    let rows = await loadBatch(singleBound);
    if (singleBound && rows.length === 0) rows = await loadBatch(undefined);

    const readers = scope.dmReads;
    const checks = readers ? await Promise.all(rows.map(({ row }) => readers.ofMessages([row.id]))) : null;
    for (const [i, { row, at, userName, agentName, handle }] of rows.entries()) {
      if (checks && checks[i] !== true) continue;
      if (row.authorUserId && userName != null) userNameMap.set(row.authorUserId, userName);
      if (row.authorAgentId && agentName != null) agentNameMap.set(row.authorAgentId, `${agentName} (@${handle})`);
      collected.push({ row, at });
      if (collected.length >= targetCount) {
        // A DM scan may return more than one visible page. Resume at the last
        // delivered row, never the end of the oversampled batch.
        if (i + 1 < rows.length || rows.length === batchSize) next = { id: row.id, at };
        break;
      }
    }
    const last = rows.at(-1);
    if (singleMessage || !last || rows.length < batchSize) break;
    cursor = { at: last.at, id: last.row.id };
  }

  if (singleMessage && collected.length === 0) {
    throw new HistoryReferenceUnavailable();
  }

  // Keep the version named in each message. An absent version means "current", a
  // missing explicit version must never substitute some other file's name or size.
  const refs = collected.map(({ row }) => linkedArtifactIdsOf(row.meta));
  const linkKey = (ref: { id: string; version?: number }) => `${ref.id.toLowerCase()}:${ref.version ?? ""}`;
  const requested = new Map(refs.flat().map((ref) => [linkKey(ref), ref]));
  const artifactsByVersion = new Map<
    string,
    {
      title: string;
      kind: string;
      fileName: string | null;
      contentType: string | null;
      size: number | null;
    }
  >();
  const pages = new Map<string, string>();
  if (requested.size > 0 && selection.search) {
    const rows = await db
      .select({ id: artifacts.id, title: artifacts.title })
      .from(artifacts)
      .where(
        and(
          eq(artifacts.orgId, scope.orgId),
          isNull(artifacts.deletedAt),
          inArray(artifacts.kind, ["block", "html"]),
          inArray(artifacts.id, [...new Set([...requested.values()].map((a) => a.id))]),
        ),
      );
    for (const row of rows) pages.set(row.id, row.title);
  } else if (requested.size > 0) {
    const rows = await db
      .select({
        id: artifacts.id,
        title: artifacts.title,
        kind: artifacts.kind,
        requested: sql<string | null>`ref.version::text`,
        fileName: artifactVersions.fileName,
        contentType: artifactVersions.contentType,
        size: artifactVersions.size,
      })
      .from(artifacts)
      .innerJoin(
        sql`jsonb_to_recordset(${JSON.stringify([...requested.values()])}::jsonb) as ref(id uuid, version bigint)`,
        sql`ref.id = ${artifacts.id}`,
      )
      .leftJoin(
        artifactVersions,
        and(
          eq(artifactVersions.orgId, artifacts.orgId),
          eq(artifactVersions.artifactId, artifacts.id),
          sql`${artifactVersions.version} = coalesce(ref.version, ${artifacts.currentVersion})`,
        ),
      )
      .where(and(eq(artifacts.orgId, scope.orgId), isNull(artifacts.deletedAt)));
    for (const row of rows) {
      artifactsByVersion.set(`${row.id}:${row.requested ?? ""}`, row);
      if (row.kind === "block" || row.kind === "html") pages.set(row.id, row.title);
    }
  }

  const mapped: HistoryMessageRow[] = collected.map(({ row: m, at }, index) => {
    const isOwnAgent = m.authorType === "agent" && m.authorAgentId === scope.agentId;
    const author: "user" | "assistant" = isOwnAgent ? "assistant" : "user";
    const authorName =
      m.authorType === "person"
        ? m.authorUserId
          ? (userNameMap.get(m.authorUserId) ?? "user")
          : "user"
        : m.authorType === "app"
          ? (((m.meta?.app as { name?: unknown } | undefined)?.name as string | undefined) ?? "app")
          : m.authorAgentId
            ? (agentNameMap.get(m.authorAgentId) ?? "agent")
            : "agent";

    const attachments = selection.search ? [] : extractMetaAttachments(m.meta);
    let blockTitle: string | null = null;
    for (const ref of refs[index] ?? []) {
      blockTitle ??= pages.get(ref.id.toLowerCase()) ?? null;
      const art = artifactsByVersion.get(linkKey(ref));
      if (!art) continue;
      const existing = attachments.find((a) => a.id === ref.id);
      if (existing) {
        if (existing.name === "file") existing.name = art.fileName ?? art.title;
        if (existing.mimeType === "application/octet-stream" && art.contentType) existing.mimeType = art.contentType;
        if (existing.size === 0 && art.size) existing.size = art.size;
      } else {
        attachments.push({
          id: ref.id,
          name: art.fileName ?? art.title,
          mimeType:
            art.contentType ??
            (art.kind === "block" || art.kind === "html"
              ? "text/html"
              : art.kind === "file"
                ? "application/octet-stream"
                : "application/json"),
          size: art.size ?? 0,
        });
      }
    }

    const choiceReply = m.meta?.choiceReply as { id?: unknown; title?: unknown } | undefined;
    const blockReply = m.meta?.blockReply as { id?: unknown; title?: unknown } | undefined;
    const answeredBy =
      (choiceReply || blockReply) && m.authorUserId
        ? { id: m.authorUserId, name: userNameMap.get(m.authorUserId) ?? authorName }
        : undefined;

    const sentTo =
      m.authorType === "agent" && Array.isArray(m.mentionedAgentIds) && m.mentionedAgentIds.length > 0
        ? m.mentionedAgentIds
        : undefined;

    return {
      id: m.id,
      origin: m.origin,
      channelId: m.channelId,
      threadId: m.threadId,
      createdAt: m.createdAt,
      micros: Number((/\.\d{3}(\d{1,3})/.exec(at)?.[1] ?? "").padEnd(3, "0")),
      editedAt: m.editedAt,
      authorType: m.authorType,
      authorUserId: m.authorUserId,
      authorAgentId: m.authorAgentId,
      author,
      authorName,
      ...(sentTo ? { sentTo } : {}),
      ...(answeredBy ? { answeredBy } : {}),
      body: m.body,
      agentRunId: m.agentRunId,
      meta: (m.meta && typeof m.meta === "object" ? m.meta : {}) as Record<string, unknown>,
      attachments,
      blockTitle,
    };
  });

  return { messages: mapped, next };
}

/**
 * Post-read anti-TOCTOU verification: confirms the active `conversation_sessions` boundary has not changed and every
 * returned message still exists within the allowed scope with identical content and edit timestamp.
 */
export async function verifyEntriesUnchanged(
  db: Executor,
  scope: ConversationScope,
  entries: readonly { id: string; body: string; editedAt: Date | null; createdAt?: Date }[],
): Promise<void> {
  const currentWindow = await sessionWindowAt(db, scope.orgId, scope.channelId, scope.runCreatedAt, scope.runId, {
    fresh: true,
  });
  if ((currentWindow?.sessionId ?? null) !== scope.resetSessionId) {
    throw new Error(HISTORY_UNAVAILABLE_MESSAGE);
  }
  if (entries.length === 0) return;

  const allowed = allowedMessagesSql({ ...scope, sessionWindow: currentWindow });
  const ids = entries.map((e) => e.id);
  const entryDates = entries.every((e) => e.createdAt instanceof Date) ? entries.map((e) => e.createdAt as Date) : null;
  const partitionBound = entryDates ? messageDatesPartitionBounds(entryDates) : undefined;
  const rows = await db
    .select({ id: messages.id, body: messages.body, editedAt: messages.editedAt })
    .from(messages)
    .where(and(allowed, inArray(messages.id, ids), partitionBound));

  if (rows.length !== entries.length) {
    throw new Error(HISTORY_UNAVAILABLE_MESSAGE);
  }
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const entry of entries) {
    const current = byId.get(entry.id);
    if (
      !current ||
      current.body !== entry.body ||
      (current.editedAt?.getTime() ?? null) !== (entry.editedAt?.getTime() ?? null)
    ) {
      throw new Error(HISTORY_UNAVAILABLE_MESSAGE);
    }
  }
}

export interface MessageBlockPage {
  title: string;
  hasPage: true;
  /** Extracted visible text when `includeText` is true (single-message read by `messageId`). */
  text: string | null;
}

async function decodeBlockVersionBytes(
  db: Executor,
  orgId: string,
  version: { storageConfigId: string | null; blobKey: string },
  blobResolver?: BlobStoreResolver,
): Promise<string | null> {
  if (blobResolver) {
    try {
      const store = await blobResolver.forConfig(orgId, version.storageConfigId);
      const obj = await store.get(version.blobKey);
      if (obj) return new TextDecoder("utf-8").decode(obj.body);
    } catch {
      // Fall back to direct blobs table lookup.
    }
  }
  const [blob] = await db
    .select({ content: blobs.content })
    .from(blobs)
    .where(and(eq(blobs.key, version.blobKey), eq(blobs.orgId, orgId)))
    .limit(1);
  if (!blob?.content) return null;
  try {
    return Buffer.from(blob.content, "base64").toString("utf8");
  } catch {
    return null;
  }
}

/**
 * Inspects whether a message carries a live block (`kind = 'block'` or `'html'` or `meta.block`).
 * - In list mode (`includeText = false`), returns `{ title, hasPage: true, text: null }`.
 * - In single-message mode (`includeText = true`), extracts the block's text using `visualPageText(html)` or
 *   `blockSpecText(spec)` (+ `blockShows` when state exists).
 */
export async function loadBlockTextForMessage(
  db: Executor,
  orgId: string,
  message: Pick<HistoryMessageRow, "id" | "meta" | "blockTitle">,
  options: { includeText: boolean; blobs?: BlobStoreResolver } = { includeText: false },
): Promise<MessageBlockPage | null> {
  const inlineBlock = message.meta?.block as
    | { id?: unknown; title?: unknown; html?: unknown; spec?: unknown }
    | undefined;
  if (inlineBlock && typeof inlineBlock === "object") {
    const title =
      typeof inlineBlock.title === "string" && inlineBlock.title.trim() ? inlineBlock.title.trim() : "Block";
    if (typeof inlineBlock.html === "string" && inlineBlock.html.trim()) {
      return {
        title,
        hasPage: true,
        text: options.includeText ? visualPageText(inlineBlock.html) : null,
      };
    }
    if (inlineBlock.spec && typeof inlineBlock.spec === "object") {
      if (!options.includeText) return { title, hasPage: true, text: null };
      try {
        const parsed = parseBlockSpec(inlineBlock.spec);
        return { title, hasPage: true, text: blockSpecText(parsed) };
      } catch {
        return { title, hasPage: true, text: JSON.stringify(inlineBlock.spec) };
      }
    }
  }

  if (!options.includeText && message.blockTitle !== undefined)
    return message.blockTitle === null ? null : { title: message.blockTitle, hasPage: true, text: null };
  const refs = linkedArtifactIdsOf(message.meta);
  if (refs.length === 0) return null;

  const rows = await db
    .select({
      id: artifacts.id,
      title: artifacts.title,
      kind: artifacts.kind,
      excerpt: artifacts.excerpt,
      currentVersion: artifacts.currentVersion,
    })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.orgId, orgId),
        inArray(
          artifacts.id,
          refs.map((r) => r.id),
        ),
        isNull(artifacts.deletedAt),
        inArray(artifacts.kind, ["block", "html"]),
      ),
    );
  const byId = new Map(rows.map((row) => [row.id, row]));
  const blockArt = refs.map((r) => byId.get(r.id.toLowerCase())).find(Boolean);
  if (!blockArt) return null;

  if (!options.includeText) {
    return { title: blockArt.title, hasPage: true, text: null };
  }

  const ref = refs.find((r) => r.id.toLowerCase() === blockArt.id);
  const targetVersion = ref?.version ?? blockArt.currentVersion;
  const [ver] = await db
    .select({
      version: artifactVersions.version,
      storageConfigId: artifactVersions.storageConfigId,
      blobKey: artifactVersions.blobKey,
    })
    .from(artifactVersions)
    .where(
      and(
        eq(artifactVersions.orgId, orgId),
        eq(artifactVersions.artifactId, blockArt.id),
        eq(artifactVersions.version, targetVersion),
      ),
    )
    .limit(1);

  if (ver) {
    const raw = await decodeBlockVersionBytes(db, orgId, ver, options.blobs);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { kind?: unknown; html?: unknown; spec?: unknown };
        if (typeof parsed.html === "string") {
          return { title: blockArt.title, hasPage: true, text: visualPageText(parsed.html) };
        }
        if (parsed.spec && typeof parsed.spec === "object") {
          const spec = parseBlockSpec(parsed.spec as BlockSpec);
          const specText = blockSpecText(spec);
          const [stateRow] = await db
            .select({ state: blockStates.state })
            .from(blockStates)
            .where(
              and(
                eq(blockStates.orgId, orgId),
                eq(blockStates.artifactId, blockArt.id),
                eq(blockStates.version, targetVersion),
              ),
            )
            .limit(1);
          const shows = stateRow ? blockShows(spec, stateRow.state) : {};
          const showsText = Object.keys(shows).length > 0 ? `\n${JSON.stringify(shows)}` : "";
          return { title: blockArt.title, hasPage: true, text: `${specText}${showsText}`.trim() };
        }
      } catch {
        return { title: blockArt.title, hasPage: true, text: visualPageText(raw) };
      }
    }
  }

  // The excerpt belongs to the current revision, never to an unreadable historical one.
  if (targetVersion !== blockArt.currentVersion) return { title: blockArt.title, hasPage: true, text: null };
  const fallback = blockArt.excerpt ? visualPageText(blockArt.excerpt) : blockArt.title;
  return { title: blockArt.title, hasPage: true, text: fallback };
}
