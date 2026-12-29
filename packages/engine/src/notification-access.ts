import { and, eq, ne, or, type SQL, schema, sql, textArray } from "@dougbot/db";
import { decidableBySql } from "./approvals";
import { uuidFromText } from "./authority";
import type { ChannelLeaver } from "./channels";
import { maySql } from "./permissions";
import { accountInUse } from "./standing";
import { fileConversationReaderSql, memberConversationReaderSql } from "./task-access";

const { notifications, organizationMembers } = schema;

/** Match the pairs returned by the membership delete, never the product of the two sets. Scope the caller by org. */
export function leftChannel(pairs: readonly ChannelLeaver[], table: "notifications" | "questions") {
  const questions = table === "questions";
  const user = questions ? schema.agentQuestions.requestedForUserId : notifications.userId;
  const channel = questions ? schema.agentQuestions.channelId : sql`${notifications.source}->>'channelId'`;
  const [one] = pairs;
  if (!one) return sql`false`;
  if (pairs.length === 1) return sql`${user} = ${one.userId} and ${channel} = ${one.channelId}`;
  const ids = textArray(pairs.map((p) => p.channelId));
  const channels = questions ? sql`${ids}::uuid[]` : ids;
  if (pairs.every((p) => p.userId === one.userId))
    return sql`${user} = ${one.userId} and ${channel} = any(${channels})`;
  return sql`(${user}, ${channel}) in (select * from unnest(${textArray(pairs.map((p) => p.userId))}, ${channels}))`;
}

export function activeRecipient() {
  return sql`exists (select 1 from ${schema.users} where ${schema.users.id} = ${organizationMembers.userId} and ${accountInUse})`;
}

/** Restrict organization_members to live readers. Only a DM may address every participant. */
export type ConversationRecipients = { channelId: string } & (
  | { kind: string; among: string[]; publicOwner?: boolean }
  | { kind: "dm"; among: null }
);

// Include only the known kind's rule: planning a file's access check on each ordinary message is expensive.
export function readsConversation(orgId: string, channelId: string, kind: string, publicOwner = false) {
  // Start with the two DM participants even when the workspace has thousands of people.
  if (kind === "dm")
    return sql`${organizationMembers.userId} in (
    select m.user_id from ${schema.channelMembers} m
    join ${schema.channels} c on c.id = m.channel_id and c.org_id = m.org_id
    where m.org_id = ${orgId} and m.channel_id = ${channelId} and c.kind = 'dm' and c.deleted_at is null)`;
  const reader = sql`${organizationMembers.userId}`;
  const extra =
    kind === "channel"
      ? sql`or ${maySql(sql`c.org_id`, reader, "administrator")} ${publicOwner ? sql`or c.visibility = 'public'` : sql``}`
      : kind === "file"
        ? sql`or ${fileConversationReaderSql(sql`c.id`, reader)}`
        : sql``;
  return sql`exists (select 1 from ${schema.channels} c
    where c.org_id = ${organizationMembers.orgId} and c.id = ${channelId}::uuid and c.kind = ${kind} and c.deleted_at is null
      and (exists (select 1 from ${schema.channelMembers} m
        where m.org_id = c.org_id and m.channel_id = c.id and m.user_id = ${reader}) ${extra}))`;
}

// A queued message preview can outlive access to the conversation. Older alerts may have no channel.
export function notificationMember() {
  const ref = sql`${notifications.source}->>'channelId'`;
  const reader = sql`${notifications.userId}`;
  return and(
    eq(organizationMembers.orgId, notifications.orgId),
    eq(organizationMembers.userId, notifications.userId),
    activeRecipient(),
    sql`(${notifications.kind} not in ('mention','dm','thread_reply','agent_reply') or ${ref} is null or exists (
      select 1 from ${schema.channels} target where target.org_id = ${notifications.orgId} and target.deleted_at is null
        and target.id = ${uuidFromText(ref)}
        and ((target.kind = 'channel' and target.visibility = 'public')
          or ${memberConversationReaderSql("target", reader)}
          or (target.kind = 'file' and ${fileConversationReaderSql(sql`target.id`, reader)}))))`,
  );
}

/**
 * An approval stays only while the person may still decide it (`decidableBySql`, the rule `decideApproval` applies).
 * Checked on read, so a role or a key taken away by any path takes the row with it.
 */
export function stillDecides(userId: string | SQL): SQL {
  const ref = sql`${notifications.source}->>'approvalId'`;
  return or(
    ne(notifications.kind, "approval"),
    sql`exists (select 1 from ${schema.approvals} where ${schema.approvals.orgId} = ${notifications.orgId}
      and ${schema.approvals.id} = ${uuidFromText(ref)}
      and ${decidableBySql(userId)})`,
  ) as SQL;
}
