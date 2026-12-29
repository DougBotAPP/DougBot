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
 * Set-based equivalent of `followsThreadSql` for one person in an organization: returns `(channel_id, root_id)` pairs
 * for threads explicitly followed or implicitly followed by authoring the root (not a routine's) or a live reply,
 * excluding threads explicitly unfollowed (`following = false`). Uses `thread_follows_org_user_root_idx` and the
 * partial `messages_author_user_id_index` once per query instead of correlated subplans per message row.
 */
export function followedThreadsSql(orgId: string, userId: string, options?: { channelIds?: SQL }): SQL {
  const tfScope = options?.channelIds ? sql`and tf.channel_id = any(${options.channelIds})` : sql``;
  const msgScope = options?.channelIds ? sql`and m.channel_id = any(${options.channelIds})` : sql``;
  return sql`select fc.channel_id, fc.root_id
    from (
      select tf.channel_id, tf.root_message_id as root_id
      from ${threadFollows} tf
      where tf.org_id = ${orgId}::uuid and tf.user_id = ${userId} and tf.following = true ${tfScope}
      union
      select m.channel_id, case when m.thread_id is null then m.id else m.thread_id end as root_id
      from ${messages} m
      where m.org_id = ${orgId}::uuid and m.author_user_id = ${userId} ${msgScope}
        and ((m.thread_id is null and m.meta->'routine' is null)
          or (m.thread_id is not null and m.deleted_at is null))
    ) fc
    where not exists (
      select 1 from ${threadFollows} uf
      where uf.org_id = ${orgId}::uuid and uf.user_id = ${userId}
        and uf.root_message_id = fc.root_id and uf.following = false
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
  const named =
    mentioned.length > 0
      ? sql`cm.user_id in (${sql.join(
          mentioned.map((id) => sql`${id}`),
          sql`, `,
        )}) or `
      : sql``;
  const inThread = threadId
    ? sql`and (${named}${followsThreadSql(sql`cm.org_id`, sql`cm.user_id`, sql`${threadId}::uuid`)})`
    : sql``;
  const rows = rowsOf<{ org_id: string; user_id: string; dm: boolean }>(
    await db.execute(sql`select cm.org_id, cm.user_id, (c.kind = 'dm') as dm from ${schema.channelMembers} cm
      join ${schema.channels} c on c.org_id = cm.org_id and c.id = cm.channel_id
      where cm.channel_id = ${channelId}::uuid and cm.user_id is not null ${inThread}`),
  );
  return { orgId: rows[0]?.org_id ?? null, dm: rows[0]?.dm === true, userIds: new Set(rows.map((r) => r.user_id)) };
}
