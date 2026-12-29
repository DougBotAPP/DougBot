import { and, type Database, type Executor, eq, rowsOf, type SQL, schema, sql } from "@dougbot/db";
import { cachesEnabled } from "./cache";
import { getChannelCached, getChannelMembersCached } from "./channel-cache";

const { threadFollows, messages } = schema;

/**
 * Who follows a thread (the inbox and the phone app's "Seguir"). A person's
 * explicit choice (`thread_follows`) wins: following adds them, unfollowing
 * mutes them even where they wrote. Without one, they follow the threads
 * they started (not a routine's root) or wrote in.
 *
 * Following means: notified of replies (`thread_reply`), and replies count
 * as unread in the channel list.
 */
export function followsThreadSql(orgId: string | SQL, userId: string | SQL, root: SQL): SQL {
  return sql`coalesce(
    (select tf.following from ${threadFollows} tf
      where tf.org_id = ${orgId}::uuid and tf.root_message_id = ${root} and tf.user_id = ${userId}),
    exists (select 1 from ${messages} fr where fr.org_id = ${orgId}::uuid and fr.id = ${root}
      and fr.author_user_id = ${userId} and fr.meta->'routine' is null)
    or exists (select 1 from ${messages} fp where fp.org_id = ${orgId}::uuid and fp.thread_id = ${root}
      and fp.author_user_id = ${userId} and fp.deleted_at is null)
  )`;
}

/**
 * These people follow the thread from now on (a card in it waits on them): its replies count as unread for them. A
 * choice already made, following or muted, stays.
 */
export async function followThread(
  db: Executor,
  orgId: string,
  channelId: string,
  rootId: string,
  userIds: readonly string[],
): Promise<void> {
  if (userIds.length === 0) return;
  await db
    .insert(threadFollows)
    .values(
      [...new Set(userIds)].map((userId) => ({ orgId, channelId, rootMessageId: rootId, userId, following: true })),
    )
    .onConflictDoNothing();
}

/** Explicit choices about one thread: who follows it on purpose and who muted it. */
export async function threadFollowChoices(db: Executor, orgId: string, rootId: string) {
  const rows = await db
    .select({ userId: threadFollows.userId, following: threadFollows.following })
    .from(threadFollows)
    .where(and(eq(threadFollows.orgId, orgId), eq(threadFollows.rootMessageId, rootId)));
  return {
    followers: rows.filter((r) => r.following).map((r) => r.userId),
    muted: new Set(rows.filter((r) => !r.following).map((r) => r.userId)),
  };
}

/** When this person last read a thread's replies on their own (`thread_reads`); -infinity if never. */
export function threadReadAtSql(userId: string, root: SQL): SQL {
  return sql`coalesce((select tr.last_read_at from ${schema.threadReads} tr
    where tr.root_message_id = ${root} and tr.user_id = ${userId}), '-infinity'::timestamptz)`;
}

const UUIDV7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UUIDV7_MIN_MS = Date.UTC(2020, 0, 1);
const UUIDV7_MAX_MS = Date.UTC(2100, 0, 1);
/** Backward/forward window around a UUIDv7 timestamp to absorb clock skew while pruning monthly partitions. */
const UUIDV7_BACK_SKEW_MS = 15 * 60_000;
const UUIDV7_FWD_SKEW_MS = 5 * 60_000;

function uuidv7TimestampMs(id: string): number | null {
  if (!UUIDV7_RE.test(id)) return null;
  const ms = Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
  if (!Number.isFinite(ms) || ms < UUIDV7_MIN_MS || ms > UUIDV7_MAX_MS) return null;
  return ms;
}

/**
 * Thread-first uncorrelated CTE for `activityAudience` when `threadId` is set: reads `thread_follows`, the root
 * message, and thread replies once per thread instead of evaluating correlated SubPlans across every member and
 * monthly partition. With `bounds`, prunes `messages` to the root's partition range and reports `root_found` so a
 * backdated root automatically falls back to an unpruned uncorrelated scan.
 */
async function queryThreadAudience(
  db: Executor,
  channelId: string,
  threadId: string,
  mentioned: readonly string[],
  bounds: { from: string; to: string } | null,
) {
  const mentionedUnion =
    mentioned.length > 0
      ? sql`select u.user_id from (values ${sql.join(
          mentioned.map((id) => sql`(${id}::text)`),
          sql`, `,
        )}) as u(user_id) union `
      : sql``;
  const rootBound = bounds
    ? sql`and fr.created_at >= ${bounds.from}::timestamptz and fr.created_at <= ${bounds.to}::timestamptz`
    : sql``;
  const replyBound = bounds ? sql`and fp.created_at >= ${bounds.from}::timestamptz` : sql``;
  return rowsOf<{ org_id: string; dm: boolean; root_found: boolean; user_id: string | null }>(
    await db.execute(sql`with ch as (
        select id, org_id, (kind = 'dm') as dm from ${schema.channels} where id = ${channelId}::uuid
      ),
      root as (
        select fr.author_user_id, (fr.meta->'routine' is null) as followable
        from ${messages} fr
        join ch on fr.org_id = ch.org_id
        where fr.id = ${threadId}::uuid ${rootBound}
      ),
      tf as (
        select tf.user_id, tf.following
        from ${threadFollows} tf
        join ch on tf.org_id = ch.org_id
        where tf.root_message_id = ${threadId}::uuid
      ),
      implicit_followers as (
        select r.author_user_id as user_id from root r
        where r.author_user_id is not null and r.followable
        union
        select fp.author_user_id as user_id
        from ${messages} fp
        join ch on fp.org_id = ch.org_id
        where fp.thread_id = ${threadId}::uuid ${replyBound}
          and fp.author_user_id is not null and fp.deleted_at is null
      ),
      audience as (
        ${mentionedUnion}select user_id from tf where following = true
        union
        select imp.user_id from implicit_followers imp
        where not exists (select 1 from tf where tf.user_id = imp.user_id and tf.following = false)
      ),
      matched as (
        select cm.user_id
        from ch
        join audience a on true
        join ${schema.channelMembers} cm
          on cm.org_id = ch.org_id and cm.channel_id = ch.id and cm.user_id = a.user_id
      )
      select ch.org_id, ch.dm, exists (select 1 from root) as root_found, m.user_id
      from ch
      left join matched m on true`),
  );
}

/**
 * Who hears a new message's `channel.activity` (their unread marks): the people in its channel, and for a thread's
 * reply only those following the thread or mentioned in it (a reply elsewhere never counts for them). `dm`: the
 * lists to read again.
 */
export async function activityAudience(
  db: Executor,
  channelId: string,
  threadId: string | null,
  mentioned: readonly string[] = [],
  orgId?: string,
) {
  if (!threadId && orgId && cachesEnabled() && !("rollback" in db)) {
    const [channel, members] = await Promise.all([
      getChannelCached(db as Database, orgId, channelId),
      getChannelMembersCached(db as Database, orgId, channelId),
    ]);
    if (channel) {
      const userIds = new Set<string>();
      for (const m of members) if (m.userId) userIds.add(m.userId);
      return { orgId: channel.orgId, dm: channel.kind === "dm", userIds };
    }
  }
  if (threadId) {
    const tsMs = uuidv7TimestampMs(threadId);
    const bounds =
      tsMs !== null
        ? {
            from: new Date(tsMs - UUIDV7_BACK_SKEW_MS).toISOString(),
            to: new Date(tsMs + UUIDV7_FWD_SKEW_MS).toISOString(),
          }
        : null;
    let rows = await queryThreadAudience(db, channelId, threadId, mentioned, bounds);
    // Backdated root (or timestamp outside the UUIDv7 window): fall back to an unpruned scan for full parity.
    if (bounds !== null && rows.length > 0 && !rows[0]?.root_found) {
      rows = await queryThreadAudience(db, channelId, threadId, mentioned, null);
    }
    const userIds = new Set<string>();
    for (const row of rows) if (row.user_id) userIds.add(row.user_id);
    if (userIds.size === 0) return { orgId: null, dm: false, userIds };
    return { orgId: rows[0]?.org_id ?? null, dm: rows[0]?.dm === true, userIds };
  }
  const rows = rowsOf<{ org_id: string; user_id: string; dm: boolean }>(
    await db.execute(sql`select cm.org_id, cm.user_id, (c.kind = 'dm') as dm from ${schema.channelMembers} cm
      join ${schema.channels} c on c.org_id = cm.org_id and c.id = cm.channel_id
      where cm.channel_id = ${channelId}::uuid and cm.user_id is not null`),
  );
  return { orgId: rows[0]?.org_id ?? null, dm: rows[0]?.dm === true, userIds: new Set(rows.map((r) => r.user_id)) };
}
