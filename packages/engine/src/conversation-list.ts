import { type SQL, schema, sql } from "@dougbot/db";
import { followsThreadSql, threadReadAtSql } from "./follows";
import { landedAfterSql } from "./message-place";
import { quietNoticeSql, silentAutoWorkSql } from "./notices";

/** The most unread messages counted per channel (clients show "99+"). */
export const MAX_CHANNEL_UNREAD = 100;

export const conversationNewsSql = (meta: SQL) => sql`not ${quietNoticeSql(meta)}
  and ${meta}->>'mediaAfter' is null and not ${silentAutoWorkSql(meta)}`;

/** DMs include replies. A channel shows only top-level posts, and only to members. */
export function lastMessageSql(orgId: SQL, channelId: SQL, kind: "channel" | "dm") {
  return sql`
    select m.channel_id, m.id, m.body, m.meta, m.created_at, m.author_type, m.author_user_id, m.author_agent_id
    from ${schema.messages} m
    where m.org_id = ${orgId} and m.channel_id = ${channelId} and m.deleted_at is null
      ${kind === "channel" ? sql`and cm.id is not null and m.thread_id is null` : sql``}
      and not (m.author_type = 'person' and m.meta->'routine' is not null)
      and ${conversationNewsSql(sql`m.meta`)}
    order by m.created_at desc, m.id desc
    limit 1`;
}

/**
 * OFFSET 0 keeps the lateral lookup separate so PostgreSQL can memoize it by
 * thread_id. A long thread otherwise scans the viewer's posts for every reply.
 */
function threadViewerSql(orgId: string, userId: string, root: SQL, mentionsOnly = false) {
  return sql`lateral (
    select ${mentionsOnly ? sql`true` : followsThreadSql(orgId, userId, root)} as following,
           ${threadReadAtSql(userId, root)} as seen
    where ${root} is not null offset 0
  )`;
}

/**
 * Both lists use c for the conversation, cm for the viewer and cr for their read.
 * Mentions have their own cap and partial index, and bypass the follow check.
 */
export function unreadCountSql(orgId: string, userId: string, kind: "channel" | "mentions" | "dm") {
  const u = { createdAt: sql`u.created_at`, id: sql`u.id` };
  const root = sql`u.thread_id`;
  const named = sql`${userId} = any(u.mentioned_user_ids)`;
  const since =
    kind === "dm" ? sql`coalesce(cr.last_read_at,'epoch'::timestamptz)` : sql`coalesce(cr.last_read_at,cm.created_at)`;
  return sql`(select count(*)::int from (
    select 1 from ${schema.messages} u
    left join ${threadViewerSql(orgId, userId, root, kind === "mentions")} t on true
    where cm.id is not null and u.org_id = ${orgId}::uuid and u.channel_id = c.id and u.deleted_at is null
      and ${landedAfterSql(u, since)}
      and (u.author_user_id is null or u.author_user_id <> ${userId})
      and ${conversationNewsSql(sql`u.meta`)}
      ${kind === "mentions" ? sql`and cardinality(u.mentioned_user_ids) > 0 and ${named}` : sql`and (u.thread_id is null or t.following or ${named})`}
      and (u.thread_id is null or ${landedAfterSql(u, sql`t.seen`)})
    limit ${MAX_CHANNEL_UNREAD}
  ) unread)`;
}
