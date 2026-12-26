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
import { runAuthorityById, UUID } from "../authority";
import { blockShows } from "../block-state";
import { caches } from "../cache";
import { getChannelCached } from "../channel-cache";
import { inSessionSql, type SessionWindow, sessionWindowAt } from "../conversation-sessions";
import { isAgentOnlyDm } from "../dms";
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

const { agentRuns, agents, artifacts, artifactVersions, blobs, blockStates, channelMembers, messages, users } = schema;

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
  id: string;
  createdAt: Date;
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
}

export interface HistorySelection {
  messageId?: string;
  before?: string;
  author?: "user" | "assistant";
  limit: number;
}

/** Resolves and validates the calling run's conversation scope. Fails closed on any mismatch or missing access. */
export async function resolveConversationScope(db: Executor, ctx: ConversationScopeInput): Promise<ConversationScope> {
  if (!UUID.test(ctx.orgId) || !UUID.test(ctx.agentId) || !UUID.test(ctx.channelId) || !UUID.test(ctx.runId)) {
    throw new Error(HISTORY_UNAVAILABLE_MESSAGE);
  }

  const [[run], cachedChannel, authority] = await Promise.all([
    db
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
      })
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.id, ctx.runId),
          eq(agentRuns.orgId, ctx.orgId),
          eq(agentRuns.agentId, ctx.agentId),
          eq(agentRuns.channelId, ctx.channelId),
        ),
      ),
    getChannelCached(db, ctx.orgId, ctx.channelId),
    runAuthorityById(db, ctx.orgId, ctx.runId),
  ]);
  if (!run) throw new Error(HISTORY_UNAVAILABLE_MESSAGE);

  // If the caller supplied threadRootId, it must match the run's threadRootId (or channelId for flat runs).
  if (ctx.threadRootId && ctx.threadRootId !== run.threadRootId && ctx.threadRootId !== run.channelId) {
    throw new Error(HISTORY_UNAVAILABLE_MESSAGE);
  }

  const channel = cachedChannel && !cachedChannel.deletedAt && !cachedChannel.archivedAt ? cachedChannel : null;
  if (!channel) throw new Error(HISTORY_UNAVAILABLE_MESSAGE);

  // Routine room key must belong to this agent (`routineRoomKey`: `routine|a:<agent>|r:<routine>`; the check read
  // `a:<agent>` before 2026-12-06, so no routine room's history or handoff was ever read).
  const routineRoom = isRoutineRoomKey(channel.dmKey);
  if (routineRoom && !channel.dmKey?.startsWith(routineRoomKey(ctx.agentId, ""))) {
    throw new Error(HISTORY_UNAVAILABLE_MESSAGE);
  }

  // Verify the agent can access this channel: a public channel, or an explicit channel_members row.
  const isPublicChannel = channel.kind === "channel" && channel.visibility === "public" && !routineRoom;
  const agentsDm = isAgentOnlyDm(channel) && !routineRoom;
  const checkPerson = !agentsDm && !routineRoom && authority.kind === "person";
  const threadRootId = replyThreadOf(run);
  const kind: "thread" | "channel" = threadRootId ? "thread" : "channel";

  // Always read the fresh sessionWindow from DB (clearing the cache entry so concurrent resets in tests/other
  // connections are seen immediately).
  caches.sessions.delete(`${ctx.orgId}:${ctx.channelId}`);

  const [agentMemberRows, membership, readsRows, dmReads, sessionWindow, threadInfo] = await Promise.all([
    !isPublicChannel
      ? db
          .select({ id: channelMembers.id })
          .from(channelMembers)
          .where(
            and(
              eq(channelMembers.orgId, ctx.orgId),
              eq(channelMembers.channelId, ctx.channelId),
              eq(channelMembers.agentId, ctx.agentId),
            ),
          )
          .limit(1)
      : Promise.resolve(null),
    checkPerson ? getMembership(db as Database, authority.personId, ctx.orgId) : Promise.resolve(null),
    checkPerson && !isPublicChannel
      ? db
          .execute(sql`select ${channelReaderSql(sql`${ctx.channelId}::uuid`, sql`${authority.personId}::text`)} as ok`)
          .then((res) => rowsOf<{ ok: boolean }>(res))
      : Promise.resolve(null),
    agentsDm ? agentsDmReads(db, ctx.orgId, ctx.channelId, async () => readerOf(authority)) : Promise.resolve(null),
    sessionWindowAt(db, ctx.orgId, ctx.channelId, run.createdAt, run.id),
    threadRootId ? threadRunInfo(db as Database, ctx.orgId, threadRootId).catch(() => null) : Promise.resolve(null),
  ]);

  if (!isPublicChannel && !agentMemberRows?.[0]) {
    throw new Error(HISTORY_UNAVAILABLE_MESSAGE);
  }

  if (checkPerson) {
    if (!membership || readRefusal(membership.standing)) {
      throw new Error(HISTORY_UNAVAILABLE_MESSAGE);
    }
    if (!isPublicChannel) {
      const reads = readsRows?.[0];
      if (reads?.ok !== true && String(reads?.ok) !== "t") {
        throw new Error(HISTORY_UNAVAILABLE_MESSAGE);
      }
    }
  }

  const rawRange = threadInfo?.range ?? null;
  const [rangeVisible, earlierRows] = await Promise.all([
    rawRange
      ? rawRange.channelId === ctx.channelId
        ? Promise.resolve(true)
        : rangeStillVisible(db as Database, ctx.orgId, ctx.channelId, rawRange.channelId).catch(() => false)
      : Promise.resolve(false),
    sessionWindow
      ? db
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
          .limit(1)
      : Promise.resolve([]),
  ]);

  const range: ConversationScope["range"] =
    rawRange && rangeVisible
      ? {
          channelId: rawRange.channelId,
          firstAt: rawRange.firstAt,
          lastAt: rawRange.lastAt,
          excluded: rawRange.excluded,
        }
      : null;
  const hasEarlierChat = Boolean(earlierRows[0]);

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
  const allowed = allowedMessagesSql(scope);
  const anchorId = selection.messageId ?? selection.before;
  const singleMessage = selection.messageId !== undefined;
  // A JS Date drops microseconds. Preserve Postgres's exact key through the anchor and every internal
  // page, including a batch in an agent-only DM whose rows all turn out to belong to someone else.
  const storedTime = sql<string>`${messages.createdAt}::text`;
  let cursor: { id: string; at: string } | undefined;
  if (anchorId !== undefined) {
    if (!UUID.test(anchorId)) throw new HistoryReferenceUnavailable();
    // A direct read can check the id in its one scoped query. Check an agent-only DM's reader up front too.
    if (!singleMessage || scope.dmReads) {
      [cursor] = await db
        .select({ id: messages.id, at: storedTime })
        .from(messages)
        .where(and(allowed, eq(messages.id, anchorId)))
        .limit(1);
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

  const collected: (typeof messages.$inferSelect)[] = [];
  while (collected.length < targetCount) {
    const keyset =
      selection.messageId !== undefined
        ? eq(messages.id, selection.messageId)
        : cursor
          ? sql`${messages.createdAt} <= ${cursor.at}::timestamptz and
              (${messages.createdAt}, ${messages.id}) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`
          : undefined;
    const rows = await db
      .select({ row: messages, at: storedTime })
      .from(messages)
      .where(and(allowed, authorFilter, keyset))
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(singleMessage ? 1 : batchSize);

    const readers = scope.dmReads;
    let checks: boolean[] | null = null;
    if (readers && rows.length > 0) {
      if (rows.length === 1) {
        checks = [await readers.ofMessages([rows[0]!.row.id])];
      } else if (await readers.ofMessages(rows.map(({ row }) => row.id))) {
        checks = rows.map(() => true);
      } else {
        checks = await Promise.all(rows.map(({ row }) => readers.ofMessages([row.id])));
      }
    }
    for (const [i, { row }] of rows.entries()) {
      if (!checks || checks[i] === true) collected.push(row);
      if (collected.length >= targetCount) break;
    }
    const last = rows.at(-1);
    if (singleMessage || !last || rows.length < batchSize) break;
    cursor = { at: last.at, id: last.row.id };
  }

  if (singleMessage && collected.length === 0) {
    throw new HistoryReferenceUnavailable();
  }

  // Batch-load author names and artifact metadata for attachments.
  const linkedByMessage = collected.map((m) => linkedArtifactIdsOf(m.meta));
  const userIds = [...new Set(collected.flatMap((m) => (m.authorUserId ? [m.authorUserId] : [])))];
  const agentIds = [...new Set(collected.flatMap((m) => (m.authorAgentId ? [m.authorAgentId] : [])))];
  const artifactIds = [...new Set(linkedByMessage.flatMap((refs) => refs.map((a) => a.id)))];

  const [userRows, agentRows, artifactRows] = await Promise.all([
    userIds.length > 0
      ? db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, userIds))
      : Promise.resolve([]),
    agentIds.length > 0
      ? db
          .select({ id: agents.id, name: agents.name, handle: agents.handle })
          .from(agents)
          .where(and(eq(agents.orgId, scope.orgId), inArray(agents.id, agentIds)))
      : Promise.resolve([]),
    artifactIds.length > 0
      ? db
          .select({
            id: artifacts.id,
            title: artifacts.title,
            kind: artifacts.kind,
            currentVersion: artifacts.currentVersion,
          })
          .from(artifacts)
          .where(and(eq(artifacts.orgId, scope.orgId), inArray(artifacts.id, artifactIds), isNull(artifacts.deletedAt)))
      : Promise.resolve([]),
  ]);

  const artifactMap = new Map(artifactRows.map((a) => [a.id, a]));
  const versionMap = new Map<string, { contentType: string; size: number; fileName: string | null }>();
  if (artifactRows.length > 0) {
    // Only fetch the exact `(artifact_id, version)` rows needed (each artifact's `currentVersion` plus any
    // explicitly referenced historical version), avoiding loading every past version of long-lived files.
    const neededPairs = new Map<string, { artifactId: string; version: number }>();
    for (const a of artifactRows) {
      neededPairs.set(`${a.id}:${a.currentVersion}`, { artifactId: a.id, version: a.currentVersion });
    }
    for (const refs of linkedByMessage) {
      for (const ref of refs) {
        if (ref.version !== undefined && artifactMap.has(ref.id)) {
          neededPairs.set(`${ref.id}:${ref.version}`, { artifactId: ref.id, version: ref.version });
        }
      }
    }
    const pairList = [...neededPairs.values()];
    const vRows = await db
      .select({
        artifactId: artifactVersions.artifactId,
        version: artifactVersions.version,
        contentType: artifactVersions.contentType,
        size: artifactVersions.size,
        fileName: artifactVersions.fileName,
      })
      .from(artifactVersions)
      .where(
        and(
          eq(artifactVersions.orgId, scope.orgId),
          sql`(${artifactVersions.artifactId}, ${artifactVersions.version}) in (${sql.join(
            pairList.map((p) => sql`(${p.artifactId}::uuid, ${p.version}::int)`),
            sql`, `,
          )})`,
        ),
      );
    for (const v of vRows) {
      versionMap.set(`${v.artifactId}:${v.version}`, v);
      if (!versionMap.has(v.artifactId)) versionMap.set(v.artifactId, v);
    }
  }

  const userNameMap = new Map(userRows.map((u) => [u.id, u.name]));
  const agentNameMap = new Map(agentRows.map((a) => [a.id, `${a.name} (@${a.handle})`]));

  const mapped: HistoryMessageRow[] = collected.map((m, idx) => {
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

    const attachments = extractMetaAttachments(m.meta);
    for (const ref of linkedByMessage[idx] ?? []) {
      const art = artifactMap.get(ref.id);
      if (!art) continue;
      const ver = versionMap.get(`${art.id}:${ref.version ?? art.currentVersion}`) ?? versionMap.get(art.id);
      const existing = attachments.find((a) => a.id === art.id);
      if (existing) {
        if (existing.name === "file" && art.title) existing.name = ver?.fileName ?? art.title;
        if (existing.mimeType === "application/octet-stream" && ver?.contentType) existing.mimeType = ver.contentType;
        if (existing.size === 0 && ver?.size) existing.size = ver.size;
      } else {
        attachments.push({
          id: art.id,
          name: ver?.fileName ?? art.title,
          mimeType:
            ver?.contentType ?? (art.kind === "block" || art.kind === "html" ? "text/html" : "application/json"),
          size: ver?.size ?? 0,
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
      createdAt: m.createdAt,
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
    };
  });

  return {
    resetSessionId: scope.resetSessionId,
    messages: mapped,
  };
}

/**
 * Post-read anti-TOCTOU verification: confirms the active `conversation_sessions` boundary has not changed and every
 * returned message still exists within the allowed scope with identical content and edit timestamp.
 */
export async function verifyEntriesUnchanged(
  db: Executor,
  scope: ConversationScope,
  entries: readonly { id: string; body: string; editedAt: Date | null }[],
): Promise<void> {
  caches.sessions.delete(`${scope.orgId}:${scope.channelId}`);
  const currentWindow = await sessionWindowAt(db, scope.orgId, scope.channelId, scope.runCreatedAt, scope.runId);
  if ((currentWindow?.sessionId ?? null) !== scope.resetSessionId) {
    throw new Error(HISTORY_UNAVAILABLE_MESSAGE);
  }
  if (entries.length === 0) return;

  const allowed = allowedMessagesSql({ ...scope, sessionWindow: currentWindow });
  const ids = entries.map((e) => e.id);
  const rows = await db
    .select({ id: messages.id, body: messages.body, editedAt: messages.editedAt })
    .from(messages)
    .where(and(allowed, inArray(messages.id, ids)));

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
 * Batched list-mode (`includeText = false`) variant of `loadBlockTextForMessage`: inspects inline `meta.block`
 * synchronously and loads all linked block/html artifacts for `rows` in a single `inArray` query.
 */
export async function loadBlockPagesForMessages(
  db: Executor,
  orgId: string,
  rows: readonly Pick<HistoryMessageRow, "id" | "meta">[],
): Promise<Map<string, MessageBlockPage>> {
  const out = new Map<string, MessageBlockPage>();
  const pending: { id: string; refIds: string[] }[] = [];
  const allRefIds = new Set<string>();

  for (const message of rows) {
    const inlineBlock = message.meta?.block as
      | { id?: unknown; title?: unknown; html?: unknown; spec?: unknown }
      | undefined;
    if (inlineBlock && typeof inlineBlock === "object") {
      const title =
        typeof inlineBlock.title === "string" && inlineBlock.title.trim() ? inlineBlock.title.trim() : "Block";
      if (
        (typeof inlineBlock.html === "string" && inlineBlock.html.trim()) ||
        (inlineBlock.spec && typeof inlineBlock.spec === "object")
      ) {
        out.set(message.id, { title, hasPage: true, text: null });
        continue;
      }
    }
    const refs = linkedArtifactIdsOf(message.meta);
    if (refs.length === 0) continue;
    const refIds = refs.map((r) => r.id);
    pending.push({ id: message.id, refIds });
    for (const id of refIds) allRefIds.add(id);
  }

  if (allRefIds.size === 0) return out;

  const artRows = await db
    .select({ id: artifacts.id, title: artifacts.title })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.orgId, orgId),
        inArray(artifacts.id, [...allRefIds]),
        isNull(artifacts.deletedAt),
        inArray(artifacts.kind, ["block", "html"]),
      ),
    );
  const byId = new Map(artRows.map((a) => [a.id, a.title]));
  for (const item of pending) {
    for (const refId of item.refIds) {
      const title = byId.get(refId);
      if (title !== undefined) {
        out.set(item.id, { title, hasPage: true, text: null });
        break;
      }
    }
  }
  return out;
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
  message: Pick<HistoryMessageRow, "id" | "meta">,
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
  const blockArt = rows[0];
  if (!blockArt) return null;

  if (!options.includeText) {
    return { title: blockArt.title, hasPage: true, text: null };
  }

  const ref = refs.find((r) => r.id === blockArt.id);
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

  const fallback = blockArt.excerpt ? visualPageText(blockArt.excerpt) : blockArt.title;
  return { title: blockArt.title, hasPage: true, text: fallback };
}
