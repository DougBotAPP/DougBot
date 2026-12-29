import type { PubSub } from "@dougbot/adapters";
import {
  and,
  type Database,
  desc,
  type Executor,
  eq,
  inArray,
  isNotNull,
  isNull,
  or,
  rowsOf,
  type SQL,
  schema,
  sql,
  textArray,
} from "@dougbot/db";
import { resolveChannelAgentAsks } from "./admin-asks";
import { managesAgent, REACH_COLUMNS } from "./audience";
import { caches, cachesEnabled } from "./cache";
import {
  getChannelCached,
  getChannelDirectory,
  getChannelOverridesCached,
  getOrgChannelOverridesCached,
  overridesForMember,
} from "./channel-cache";
import { endOfCategory, requireCategoryInOrg } from "./channel-categories";
import { demoteChannelAgentPolicies } from "./channel-policies";
import { lastMessageSql, unreadCountSql } from "./conversation-list";
import { ConflictError, ForbiddenError, isUniqueViolation, NotFoundError, ValidationError } from "./errors";
import { publishChannelEvent, publishChannelsChanged, publishOrgEvent, publishUserEvent } from "./events";
import { groupBy } from "./groups";
import { agentMachines } from "./machine-channels";
import {
  type PreviewMediaKind,
  type PreviewMeta,
  previewMediaKind,
  previewMeta,
  readableBody,
} from "./message-preview";
import { clearChannelNotifications, notificationSnippet } from "./notifications";
import {
  can,
  getMembership,
  lockOrgMembers,
  MEMBER_ROLE_IDS,
  type Membership,
  requireActiveMembership,
  requirePermission,
} from "./organizations";
import {
  channelMaySql,
  channelOverridesSql,
  channelPermissions,
  maySql,
  memberKeysSql,
  memberRankSql,
  parseOverrides,
  resolvePermissions,
} from "./permissions";
import { ROUTINE_ROOM_PREFIX } from "./routine-brief";
import { accountInUse, readRefusal, STANDING_COLUMNS, workspaceReaderSql } from "./standing";
import {
  adminChannelSql,
  channelReaderSql,
  channelReadersSql,
  fileConversationReaderSql,
  memberConversationReaderSql,
  taskReaderSql,
} from "./task-access";

const { channels, channelMembers, agents, organizationMembers, organizations, users } = schema;

export type Channel = typeof channels.$inferSelect;

export const CHANNEL_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,79}$/;
/** A display name's length: free text, shown instead of the name. */
export const CHANNEL_DISPLAY_NAME_MAX = 80;

/** The most departments or roles a channel is limited to (ADR 0125), as for an agent's audience. */
export const CHANNEL_ROLES_MAX = 100;

/**
 * A private channel limited to departments or roles (ADR 0125) that `userId` may see and join: they hold one of its
 * roles now. Membership checks stay the only way in to its messages; this only lists it and lets them join.
 */
export function channelAudienceSql(alias: string, userId: SQL): SQL {
  const c = sql.raw(alias);
  return sql`(${c}.visibility = 'private' and cardinality(${c}.audience_role_ids) > 0 and exists (
    select 1 from organization_member_roles cmr where cmr.org_id = ${c}.org_id and cmr.user_id = ${userId}
      and cmr.role_id = any(${c}.audience_role_ids)))`;
}

/**
 * The roles a private channel is limited to (ADR 0125), checked: each a custom role of the workspace (not
 * `everyone`, which is "Público"). A public channel takes none.
 */
export async function channelRoleIds(
  db: Executor,
  orgId: string,
  visibility: "public" | "private",
  roleIds: readonly string[] | undefined,
): Promise<string[]> {
  const wanted = [...new Set(roleIds ?? [])];
  if (wanted.length === 0) return [];
  if (visibility === "public") throw new ValidationError("Only a private channel is limited to roles");
  if (wanted.length > CHANNEL_ROLES_MAX) throw new ValidationError(`At most ${CHANNEL_ROLES_MAX} roles`);
  const known = await db
    .select({ id: schema.orgRoles.id })
    .from(schema.orgRoles)
    .where(
      and(eq(schema.orgRoles.orgId, orgId), eq(schema.orgRoles.kind, "custom"), inArray(schema.orgRoles.id, wanted)),
    );
  if (known.length !== wanted.length) throw new ValidationError("Every role must be one of the workspace's");
  return wanted;
}

/** A person taken out of a channel: who, from where. */
export interface ChannelLeaver {
  channelId: string;
  userId: string;
}

/**
 * Takes people out of channels limited to roles they no longer hold (ADR 0125), in the caller's transaction:
 * `people` lost `roleIds` (taken from them, or deleted), or `channel` stopped taking `roleIds`. Only a channel still
 * limited to roles, and only someone who holds none of its roles now; its creator stays. Someone added by name who
 * never held a dropped role stays too.
 */
export async function dropRoleLeavers(
  tx: Executor,
  orgId: string,
  lost: { people: readonly string[]; roleIds: readonly string[] } | { channelId: string; roleIds: readonly string[] },
): Promise<ChannelLeaver[]> {
  if (lost.roleIds.length === 0) return [];
  const roles = sql`${textArray([...lost.roleIds])}::uuid[]`;
  const which =
    "people" in lost
      ? lost.people.length === 0
        ? undefined
        : sql`cm.user_id = any(${textArray([...lost.people])}) and c.audience_role_ids && ${roles}`
      : sql`c.id = ${lost.channelId}::uuid and exists (select 1 from organization_member_roles held
            where held.org_id = c.org_id and held.user_id = cm.user_id and held.role_id = any(${roles}))`;
  if (!which) return [];
  const rows = rowsOf<{ channel_id: string; user_id: string }>(
    await tx.execute(sql`delete from ${channelMembers} cm using ${channels} c
      where cm.channel_id = c.id and cm.org_id = c.org_id and c.org_id = ${orgId}::uuid and c.kind = 'channel'
        and c.visibility = 'private' and cardinality(c.audience_role_ids) > 0 and cm.user_id is not null
        and ${which}
        and c.created_by_user_id is distinct from cm.user_id
        and not exists (select 1 from organization_member_roles still where still.org_id = c.org_id
          and still.user_id = cm.user_id and still.role_id = any(c.audience_role_ids))
      returning cm.channel_id, cm.user_id`),
  );
  return rows.map((r) => ({ channelId: r.channel_id, userId: r.user_id }));
}

/**
 * Tells everyone that people left channels (after the transaction that took them out): their live subscriptions end
 * first, then their sidebars and the channels hear it. Their notifications from those channels go with them.
 */
export async function announceChannelLeavers(
  deps: { db: Database; pubsub?: PubSub },
  orgId: string,
  leavers: ChannelLeaver[],
) {
  const { pubsub } = deps;
  if (!leavers.length) return;
  for (const channelId of new Set(leavers.map((l) => l.channelId)))
    caches.channelMembers.delete(`${orgId}:${channelId}`);
  // End the subscriptions before any released question is sent back to its room.
  for (const { channelId, userId } of leavers)
    await publishOrgEvent(pubsub, { type: "membership.revoked", orgId, userId, channelId });
  // Loaded here: questions build on this module.
  const { releaseQuestionsOf } = await import("./questions");
  await clearChannelNotifications(deps, orgId, leavers);
  await releaseQuestionsOf(deps, orgId, leavers);
  for (const { channelId, userId } of leavers) {
    const removed = {
      type: "channel.member_removed" as const,
      channelId,
      member: { type: "person" as const, id: userId },
    };
    await publishUserEvent(pubsub, orgId, userId, removed);
    await publishChannelEvent(pubsub, removed);
  }
  await publishChannelsChanged(pubsub, orgId);
}

export async function createChannel(
  db: Database,
  actorId: string,
  orgId: string,
  input: {
    name: string;
    topic?: string;
    visibility?: "public" | "private";
    /** Private only: people holding one of these roles also see it and may join (ADR 0125). */
    audienceRoleIds?: string[];
    categoryId?: string | null;
  },
  options: { pubsub?: PubSub } = {},
): Promise<Channel> {
  await requirePermission(db, actorId, orgId, "create_channels");
  // Whoever may create a channel may put it in an existing category (arranging categories is for admins).
  const categoryId = input.categoryId ?? null;
  if (categoryId) await requireCategoryInOrg(db, orgId, categoryId);
  const name = input.name.trim().toLowerCase();
  if (name.startsWith("dm-")) throw new ValidationError("Channel names can't start with dm-");
  if (!CHANNEL_NAME_PATTERN.test(name)) {
    throw new ValidationError("channel name: lower-case letters, digits, - or _ (max 80)");
  }
  const visibility = input.visibility ?? "public";
  const audienceRoleIds = await channelRoleIds(db, orgId, visibility, input.audienceRoleIds);
  try {
    const made = await db.transaction(async (tx) => {
      const [channel] = await tx
        .insert(channels)
        .values({
          orgId,
          name,
          topic: input.topic ?? "",
          visibility,
          audienceRoleIds,
          createdByUserId: actorId,
          categoryId,
          position: await endOfCategory(tx, orgId, categoryId),
        })
        .returning();
      if (!channel) throw new Error("channel insert returned nothing");
      await tx.insert(channelMembers).values({ orgId, channelId: channel.id, userId: actorId });
      return channel;
    });
    await publishChannelsChanged(options.pubsub, orgId);
    return made;
  } catch (error) {
    if (isUniqueViolation(error)) throw new ConflictError(`#${name} already exists`);
    throw error;
  }
}

export { MAX_CHANNEL_UNREAD } from "./conversation-list";
/** Length of a channel's last-message preview (plain text). */
export const CHANNEL_PREVIEW_LENGTH = 140;

export interface ChannelLastMessage {
  id: string;
  authorType: "person" | "agent" | "app";
  authorId: string | null;
  /** Null when the author was deleted. */
  authorName: string | null;
  /** Plain text, at most `CHANNEL_PREVIEW_LENGTH` chars. */
  preview: string;
  /** What the app needs to show a server-written body in the reader's language; null for a plain message. */
  meta: PreviewMeta | null;
  /** A GIF or a sticker sent with no text (ADR 0091): the app says which where `preview` is empty; else null. */
  mediaKind: PreviewMediaKind | null;
  createdAt: Date;
}

export interface ChannelListItem {
  id: string;
  orgId: string;
  name: string;
  /** What everyone sees instead of `name` (free text); null: the name. */
  displayName: string | null;
  /** The channel's photo (`/api/app/channel-icons/…`); null: the `#`. */
  icon: string | null;
  topic: string;
  visibility: "public" | "private";
  /** Private and limited to these roles (ADR 0125); empty otherwise. */
  audienceRoleIds: string[];
  /** Channel lead override (docs/adr/doug-0097-channel-lead-and-context.md). */
  leadMode: "inherit" | "agent" | "none";
  leadAgentId: string | null;
  /** Isolated channel memory (docs/adr/doug-0097-channel-lead-and-context.md §4). */
  isolated: boolean;
  /** Channel browser rule (docs/adr/doug-0097-channel-lead-and-context.md §5). */
  browserMode: "members" | "agent" | "none";
  browserAgentId: string | null;
  createdByUserId: string | null;
  createdAt: Date;
  /** Its sidebar category; null: on top, with none. */
  categoryId: string | null;
  /** Order inside its category. */
  position: number;
  /** Agents asked in its main timeline answer in the thread under that message (ADR 0214). */
  replyInThreads: boolean;
  isMember: boolean;
  /** Listed only because I'm an administrator (ADR 0151): the apps keep it off the sidebar until opened or joined. */
  seenAsAdmin: boolean;
  /**
   * Messages since I last read it (from when I joined, if never), not mine;
   * a thread reply counts only in a thread I follow. At most
   * `MAX_CHANNEL_UNREAD`; 0 when I'm not a member.
   */
  unreadCount: number;
  /** Of those, the ones that mention me (the sidebar's number, even while muted). */
  mentionCount: number;
  /** Where the unread starts: when I last read it (or joined); null when I'm not a member. */
  lastReadAt: Date | null;
  /** I muted it: it never looks unread to me. */
  muted: boolean;
  /**
   * What I may do here, with its exceptions (ADR 0134): send messages (`post`), wake its agents (`talk_to_agents`)
   * and manage it (`managesChannel`).
   */
  can: { post: boolean; callAgents: boolean; manage: boolean };
  /**
   * The latest top-level message, skipping a routine's call (hidden in the chat, only the agent's answer
   * shows); null when I'm not a member (I can't read it) or it's empty.
   */
  lastMessage: ChannelLastMessage | null;
}

interface ChannelListRow {
  id: string;
  org_id: string;
  name: string;
  display_name: string | null;
  icon: string | null;
  topic: string;
  visibility: "public" | "private";
  audience_role_ids: string[] | string;
  lead_mode: "inherit" | "agent" | "none" | null;
  lead_agent_id: string | null;
  isolated: boolean | null;
  browser_mode: "members" | "agent" | "none" | null;
  browser_agent_id: string | null;
  created_by_user_id: string | null;
  created_at: Date | string;
  category_id: string | null;
  position: number | string;
  reply_in_threads: boolean | string;
  is_member: boolean;
  seen_as_admin: boolean;
  unread_count: number | string | null;
  mention_count: number | string | null;
  last_read_at: Date | string | null;
  muted: boolean | null;
  last_id: string | null;
  last_body: string | null;
  last_meta: Record<string, unknown> | null;
  last_at: Date | string | null;
  last_author_type: "person" | "agent" | "app" | null;
  last_user_id: string | null;
  last_agent_id: string | null;
  last_author_name: string | null;
  can_post: boolean;
  can_call: boolean;
  can_manage: boolean;
}

const asDate = (v: Date | string) => (v instanceof Date ? v : new Date(v));
/** A uuid[] from a raw query: an array, or its text form (`{a,b}`) on some drivers. */
const uuidArray = (v: string[] | string | null) =>
  Array.isArray(v) ? v : v && v !== "{}" ? v.slice(1, -1).split(",") : [];

// The sidebar and the directory must agree about membership, role audiences and ordering.
async function channelListScope(db: Database, userId: string, orgId: string, archived = false) {
  const membership = await requirePermission(db, userId, orgId, "read");
  const isAdmin = can(membership, "administrator");
  const audienceMatchSql = sql`(c.visibility = 'private' and c.audience_role_ids && ${textArray(membership.roleIds)}::uuid[])`;
  const from = sql`from ${channels} c
      left join ${channelMembers} cm on cm.org_id = c.org_id and cm.channel_id = c.id and cm.user_id = ${userId}`;
  const visible = sql`where c.org_id = ${orgId}::uuid and c.archived_at ${archived ? sql`is not null` : sql`is null`} and c.deleted_at is null and c.kind = 'channel'
        and (c.visibility = 'public' or cm.id is not null or ${audienceMatchSql} or ${isAdmin})`;
  const order = sql`order by c.position asc, c.name asc`;
  return { membership, isAdmin, audienceMatchSql, from, visible, order };
}

type ChannelSummary = Pick<ChannelListItem, "id" | "name" | "topic" | "visibility" | "categoryId" | "isMember">;

/** Directory consumers need no message bodies, unread counts or per-channel permissions. */
export async function listChannelSummaries(
  db: Database,
  userId: string,
  orgId: string,
  options: { limit?: number; name?: string; archived?: boolean } = {},
) {
  const { from, visible, order } = await channelListScope(db, userId, orgId, options.archived);
  return rowsOf<ChannelSummary>(
    await db.execute(sql`
    select c.id, c.name, c.topic, c.visibility, c.category_id as "categoryId", (cm.id is not null) as "isMember"
    ${from} ${visible} ${options.name === undefined ? sql`` : sql`and c.name = ${options.name}`}
    ${order} ${options.limit === undefined ? sql`` : sql`limit ${options.limit}`}`),
  );
}

/**
 * Channels the user can see: every public channel, private ones they
 * belong to and those limited to a role they hold (ADR 0125), and for an administrator all of them (ADR 0151), in sidebar order (then by name), with their unread count and last message, in one
 * query (a lateral read per channel on `(channel_id, created_at)`).
 */
export async function listChannels(db: Database, userId: string, orgId: string): Promise<ChannelListItem[]> {
  const { membership, isAdmin, audienceMatchSql, from, visible, order } = await channelListScope(db, userId, orgId);
  const canManageWorkspace = can(membership, "manage_channels");
  const roleIdSet = new Set(membership.roleIds);
  const [rows, overridesByChannel] = await Promise.all([
    db
      .execute(sql`select c.id, c.org_id, c.name, c.display_name, c.icon, c.topic, c.visibility, c.audience_role_ids,
        c.lead_mode, c.lead_agent_id, c.isolated, c.browser_mode, c.browser_agent_id,
        c.created_by_user_id, c.created_at,
        c.category_id, c.position, c.reply_in_threads,
        (cm.id is not null) as is_member,
        (cm.id is null and c.visibility <> 'public' and not ${audienceMatchSql}) as seen_as_admin,
        ${unreadCountSql(orgId, userId, "channel")} as unread_count,
        ${unreadCountSql(orgId, userId, "mentions")} as mention_count,
        coalesce(cr.muted, false) as muted, coalesce(cr.last_read_at, cm.created_at) as last_read_at,
        lm.id as last_id, lm.body as last_body, lm.meta as last_meta, lm.created_at as last_at, lm.author_type as last_author_type,
        lm.author_user_id as last_user_id, lm.author_agent_id as last_agent_id,
        coalesce(lu.name, la.name, lm.meta -> 'app' ->> 'name') as last_author_name
      ${from}
      left join ${schema.channelReads} cr on cr.channel_id = c.id and cr.user_id = ${userId}
      left join lateral (${lastMessageSql(sql`${orgId}::uuid`, sql`c.id`, "channel")}) lm on true
      left join ${schema.users} lu on lu.id = lm.author_user_id
      left join ${agents} la on la.id = lm.author_agent_id
      ${visible} ${order}`)
      .then((res) => rowsOf<ChannelListRow>(res)),
    isAdmin ? Promise.resolve(new Map()) : getOrgChannelOverridesCached(db, orgId),
  ]);
  return rows.map((r) => {
    const stored = r.last_meta;
    const lastMeta: Record<string, unknown> | null = typeof stored === "string" ? JSON.parse(stored) : stored;
    const isMember = r.is_member === true;
    const effective = isAdmin
      ? membership.permissions
      : channelPermissions(membership.permissions, overridesForMember(overridesByChannel.get(r.id), userId, roleIdSet));
    return {
      id: r.id,
      orgId: r.org_id,
      name: r.name,
      displayName: r.display_name,
      icon: r.icon,
      topic: r.topic,
      visibility: r.visibility,
      audienceRoleIds: uuidArray(r.audience_role_ids),
      leadMode: r.lead_mode === "agent" || r.lead_mode === "none" ? r.lead_mode : "inherit",
      leadAgentId: r.lead_agent_id ?? null,
      isolated: r.isolated === true,
      browserMode: r.browser_mode === "agent" || r.browser_mode === "none" ? r.browser_mode : "members",
      browserAgentId: r.browser_agent_id ?? null,
      createdByUserId: r.created_by_user_id,
      createdAt: asDate(r.created_at),
      categoryId: r.category_id,
      position: Number(r.position),
      replyInThreads: r.reply_in_threads === true || r.reply_in_threads === "t",
      isMember,
      seenAsAdmin: r.seen_as_admin === true,
      unreadCount: Number(r.unread_count ?? 0),
      mentionCount: Number(r.mention_count ?? 0),
      lastReadAt: r.last_read_at ? asDate(r.last_read_at) : null,
      muted: r.muted === true,
      can: {
        post: effective.has("post"),
        callAgents: effective.has("talk_to_agents"),
        manage:
          canManageWorkspace || (isMember && (r.created_by_user_id === userId || effective.has("manage_channels"))),
      },
      lastMessage:
        r.last_id && r.last_at && r.last_author_type
          ? {
              id: r.last_id,
              authorType: r.last_author_type,
              authorId: r.last_author_type === "person" ? r.last_user_id : r.last_agent_id,
              authorName: r.last_author_name,
              preview: notificationSnippet(readableBody(r.last_body ?? "", lastMeta), CHANNEL_PREVIEW_LENGTH),
              meta: previewMeta(lastMeta),
              mediaKind: previewMediaKind(r.last_body, lastMeta),
              createdAt: asDate(r.last_at),
            }
          : null,
    };
  });
}

/** A `#channel` link's card: what the channel is, how many are in it, and whether I am. */
export interface ChannelCard {
  id: string;
  name: string;
  /** What everyone sees instead of `name`; null: the name. */
  displayName: string | null;
  /** The channel's photo; null: the `#`. */
  icon: string | null;
  topic: string;
  visibility: "public" | "private";
  /** Private and limited to these roles (ADR 0125): I hold one, or I'm in it. */
  audienceRoleIds: string[];
  isMember: boolean;
  archived: boolean;
  /** People in it. */
  people: number;
  /** Agents in it (not archived). */
  agents: number;
}

/**
 * The card of a channel I can see: public, private and mine, limited to a role I hold, or any for an administrator; archived ones too. Any other id (a private
 * channel I'm not in, a DM, another organization's) is "not found", so a link tells nothing about it.
 */
export async function channelCard(
  db: Database,
  userId: string,
  orgId: string,
  channelId: string,
): Promise<ChannelCard> {
  const membership = await requirePermission(db, userId, orgId, "read");
  const isAdmin = can(membership, "administrator");
  const [row] = rowsOf<{
    id: string;
    name: string;
    display_name: string | null;
    icon: string | null;
    topic: string;
    visibility: "public" | "private";
    audience_role_ids: string[] | string;
    archived: boolean;
    is_member: boolean;
    by_role: boolean;
    people: number | string;
    agents: number | string;
  }>(
    await db.execute(sql`select c.id, c.name, c.display_name, c.icon, c.topic, c.visibility, c.audience_role_ids,
        (c.archived_at is not null) as archived, ${channelAudienceSql("c", sql`${userId}`)} as by_role,
        exists (select 1 from ${channelMembers} m where m.channel_id = c.id and m.user_id = ${userId}) as is_member,
        (select count(*) from ${channelMembers} m where m.channel_id = c.id and m.user_id is not null) as people,
        (select count(*) from ${channelMembers} m join ${agents} a on a.id = m.agent_id
          where m.channel_id = c.id and a.archived_at is null) as agents
      from ${channels} c
      where c.id = ${channelId}::uuid and c.org_id = ${orgId}::uuid and c.kind = 'channel'`),
  );
  if (!row || (row.visibility === "private" && row.is_member !== true && row.by_role !== true && !isAdmin))
    throw new NotFoundError("Channel not found");
  return {
    id: row.id,
    name: row.name,
    displayName: row.display_name,
    icon: row.icon,
    topic: row.topic,
    visibility: row.visibility,
    audienceRoleIds: uuidArray(row.audience_role_ids),
    isMember: row.is_member === true,
    archived: row.archived === true,
    people: Number(row.people),
    agents: Number(row.agents),
  };
}

export async function isChannelMember(db: Executor, orgId: string, channelId: string, userId: string) {
  const [row] = await db
    .select({ id: channelMembers.id })
    .from(channelMembers)
    .where(
      and(eq(channelMembers.orgId, orgId), eq(channelMembers.channelId, channelId), eq(channelMembers.userId, userId)),
    );
  return row !== undefined;
}

/**
 * Every person who reads `hereId` also reads `thereId` (`channelReaderSql`, so an administrator outside a channel
 * counts): what `thereId` says may be repeated in `hereId`.
 */
export async function peopleAllIn(db: Executor, orgId: string, hereId: string, thereId: string) {
  const [row] = rowsOf<{ ok: boolean }>(
    await db.execute(sql`select not exists (
        select 1 from ${channelReadersSql(sql`${orgId}::uuid`, sql`${hereId}::uuid`)} h
        where not ${channelReaderSql(sql`${thereId}::uuid`, sql`h.user_id`)}
      ) as ok`),
  );
  return row?.ok === true;
}

const amongChannels = (ids: readonly string[]) => inArray(channels.id, [...new Set(ids)]);
const publicChannel = () => and(eq(channels.kind, "channel"), eq(channels.visibility, "public"));
const livePlace = () =>
  sql`${channels.deletedAt} is null and not starts_with(coalesce(${channels.dmKey}, ''), ${ROUTINE_ROOM_PREFIX})`;

export async function visiblePlaces(db: Database, orgId: string, userId: string, ids: string[], sharedIn?: string) {
  if (!ids.length) return new Map<string, string>();
  const scope = sql`${amongChannels(ids)} ${sharedIn ? sql`and (${publicChannel()} or ${channels.id} = ${sharedIn}::uuid)` : sql``}`;
  const rows = await db
    .select({ id: channels.id, name: channels.name, kind: channels.kind })
    .from(channels)
    .where(inArray(channels.id, readableChannelsQuery(db, orgId, userId, scope, true)));
  return new Map(rows.map((r) => [r.id, r.kind === "channel" ? r.name : ""]));
}

/** Of `channelIds`, what a person reads and public channels they may join at will. */
export async function readsOrMayJoin(db: Database, orgId: string, userId: string, channelIds: readonly string[]) {
  return channelIdsFor(db, orgId, userId, channelIds, true);
}

/** Which of `channelIds` are public channels, which anyone in the workspace may join and read. */
export async function publicChannelIds(
  db: Database,
  orgId: string,
  channelIds: readonly string[],
  includeArchived = false,
) {
  if (!channelIds.length) return new Set<string>();
  const open = await db
    .select({ id: channels.id })
    .from(channels)
    .where(
      and(
        eq(channels.orgId, orgId),
        amongChannels(channelIds),
        publicChannel(),
        includeArchived ? undefined : isNull(channels.archivedAt),
      ),
    );
  return new Set(open.map((c) => c.id));
}

/**
 * What the right hand reads for a person in their DM with it (ADR 0137 §13): `readsOrMayJoin` over the workspace, never
 * a routine's room, which is its own runs' (`agentSearchChannels`).
 */
export async function personReach(db: Database, orgId: string, userId: string, ids?: readonly string[]) {
  if (ids?.length === 0) return [];
  const scope = ids ? sql`${livePlace()} and ${amongChannels(ids)}` : livePlace();
  const rows = await readableChannelsQuery(db, orgId, userId, scope, true);
  return rows.map((c) => c.id);
}

/**
 * Which of `channelIds` a person reads, by the rule of `requireChannelAccess`: a member, an administrator in a channel,
 * a task's reader, or a live file's reader in its conversation; archived channels left out. For screens that quote a
 * conversation outside it (run history).
 */
export async function readableChannelIds(
  db: Executor,
  orgId: string,
  userId: string,
  channelIds: readonly string[],
): Promise<Set<string>> {
  return channelIdsFor(db, orgId, userId, channelIds, false);
}

async function channelIdsFor(
  db: Executor,
  orgId: string,
  userId: string,
  ids: readonly string[],
  includePublic: boolean,
) {
  if (!ids.length) return new Set<string>();
  const rows = await readableChannelsQuery(db, orgId, userId, amongChannels(ids), includePublic);
  return new Set(rows.map((r) => r.id));
}

/** The same membership and derived readers for a lookup or a correlated check in a write. */
export function readableChannelsQuery(db: Executor, orgId: string, userId: string, scope: SQL, includePublic = false) {
  return db
    .select({ id: channels.id })
    .from(channels)
    .leftJoin(
      channelMembers,
      and(
        eq(channelMembers.channelId, channels.id),
        eq(channelMembers.orgId, orgId),
        eq(channelMembers.userId, userId),
      ),
    )
    .where(
      and(
        eq(channels.orgId, orgId),
        scope,
        isNull(channels.archivedAt),
        or(
          includePublic ? publicChannel() : undefined,
          isNotNull(channelMembers.id),
          and(eq(channels.kind, "task"), taskReaderSql(sql`${channels.id}`, sql`${userId}::text`)),
          // A live file's conversation: whoever reads the file (ADR 0199).
          and(eq(channels.kind, "file"), fileConversationReaderSql(sql`${channels.id}`, sql`${userId}::text`)),
          adminChannelSql(sql`${orgId}::uuid`, sql`${userId}::text`),
        ),
      ),
    );
}

/**
 * The single authorization check for reading a channel (HTTP and WebSocket):
 * the user belongs to the organization (a blocked account belongs nowhere,
 * as in `getMembership`), the channel belongs to that organization, and the
 * user is a member of the channel or an administrator, who reads every channel
 * without joining it but never someone else's DM (ADR 0151).
 */
export async function requireChannelAccess(db: Database, userId: string, orgId: string, channelId: string) {
  // Fast cached path when per-process caches are enabled (outside transactions): composes already-cached org
  // membership, channel row, channel members, and channel overrides (0 SQL queries on warm hit).
  if (cachesEnabled(db)) {
    const [workspace, channel] = await Promise.all([
      getMembership(db, userId, orgId),
      getChannelCached(db, orgId, channelId),
    ]);
    if (!workspace) throw new ForbiddenError("You are not a member of this organization");
    const closed = readRefusal(workspace.standing);
    if (closed) throw closed;
    if (!channel || channel.archivedAt) throw new NotFoundError("Channel not found");
    const isAdmin = workspace.permissions.has("administrator");
    const reads =
      channel.kind === "task" || channel.kind === "file"
        ? await readsConversation(db, channel.kind, channelId, userId)
        : (channel.kind === "channel" && isAdmin) ||
          (await getChannelDirectory(db, orgId, channelId)).users.has(userId);
    if (!reads) throw new ForbiddenError("Join this channel first");
    if (isAdmin) return { channel, membership: workspace, workspace };
    const overrideRows = await getChannelOverridesCached(db, orgId, channelId);
    const applied = overridesForMember(overrideRows, userId, new Set(workspace.roleIds));
    const membership =
      applied.length === 0
        ? workspace
        : { ...workspace, permissions: channelPermissions(workspace.permissions, applied) };
    return { channel, membership, workspace };
  }
  // One round trip: membership of the org, the channel, and membership of the channel. A task's or a live file's
  // conversation takes a second one (`readsConversation`): their rules in this statement would cost every other
  // channel on each read, set up and never run (some 120 subplans, about twice the time of the rest of it).
  const [row] = await db
    .select({
      role: organizationMembers.role,
      keys: memberKeysSql({ orgId: organizationMembers.orgId, userId: organizationMembers.userId }),
      rank: memberRankSql({ orgId: organizationMembers.orgId, userId: organizationMembers.userId }),
      roleIds: MEMBER_ROLE_IDS,
      orgName: organizations.name,
      standing: STANDING_COLUMNS,
      channel: channels,
      memberId: channelMembers.id,
      overrides: channelOverridesSql(organizationMembers.orgId, sql`${channelId}::uuid`, organizationMembers.userId),
    })
    .from(organizationMembers)
    .innerJoin(organizations, eq(organizations.id, organizationMembers.orgId))
    .innerJoin(users, eq(users.id, organizationMembers.userId))
    .leftJoin(channels, and(eq(channels.id, channelId), eq(channels.orgId, orgId)))
    .leftJoin(
      channelMembers,
      and(eq(channelMembers.channelId, channelId), eq(channelMembers.orgId, orgId), eq(channelMembers.userId, userId)),
    )
    .where(and(eq(organizationMembers.userId, userId), eq(organizationMembers.orgId, orgId), accountInUse));
  if (!row) throw new ForbiddenError("You are not a member of this organization");
  const closed = readRefusal(row.standing);
  if (closed) throw closed;
  const channel = row.channel;
  if (!channel || channel.archivedAt) throw new NotFoundError("Channel not found");
  const permissions = resolvePermissions(row.role === "owner", row.keys);
  // A task's conversation is read by whoever sees the task (ADR 0145), a live file's by whoever reads the file (ADR
  // 0199), always checked again: people are never their members.
  const reads =
    channel.kind === "task" || channel.kind === "file"
      ? await readsConversation(db, channel.kind, channelId, userId)
      : row.memberId || (channel.kind === "channel" && permissions.has("administrator"));
  if (!reads) throw new ForbiddenError("Join this channel first");
  const workspace: Membership = {
    orgId,
    orgName: row.orgName,
    role: row.role,
    permissions,
    rank: row.rank,
    roleIds: row.roleIds,
    standing: row.standing,
  };
  // Their keys in this channel (ADR 0134): what every check after this one reads (`can`, `speakerOf`).
  const membership = {
    ...workspace,
    permissions: channelPermissions(workspace.permissions, parseOverrides(row.overrides)),
  };
  return { channel, membership, workspace };
}

/** Whether `userId` reads the conversation `channelId` of a task or of a live file (`requireChannelAccess`). */
async function readsConversation(db: Executor, kind: "task" | "file", channelId: string, userId: string) {
  const reader =
    kind === "task"
      ? taskReaderSql(sql`${channelId}::uuid`, sql`${userId}::text`)
      : fileConversationReaderSql(sql`${channelId}::uuid`, sql`${userId}::text`);
  const [row] = rowsOf<{ reads: unknown }>(await db.execute(sql`select ${reader} as reads`));
  return row?.reads === true || String(row?.reads) === "t";
}

/** The refusal to post for someone `requireChannelAccess` found can't: `channel.post_denied` when only this channel's exceptions stop them. */
export const postRefusal = (workspace: Membership) =>
  can(workspace, "post")
    ? new ForbiddenError("You can't send messages in this channel", "channel.post_denied")
    : new ForbiddenError();

/**
 * Joins a public channel, or a private one limited to a role the person holds (ADR 0125), or any channel for an
 * administrator (ADR 0151). Other private channels need an invitation from a member.
 */
export async function joinChannel(
  db: Database,
  userId: string,
  orgId: string,
  channelId: string,
  options: { pubsub?: PubSub } = {},
) {
  orgId = orgId.toLowerCase();
  channelId = channelId.toLowerCase();
  // Every admission, including a public join or an administrator's, must see any
  // revocation that committed while waiting for the workspace membership lock.
  await db.transaction(async (tx) => {
    await lockOrgMembers(tx, orgId);
    const user = sql`${userId}::text`;
    const [channel] = rowsOf<{ allowed: boolean }>(
      await tx.execute(sql`
      with target as (
        select c.org_id, c.id, ${workspaceReaderSql(orgId, userId)}
          and c.kind = 'channel' and (c.visibility = 'public'
            or ${channelAudienceSql("c", user)}
            or ${maySql(sql`c.org_id`, user, "administrator")}) as allowed
        from ${channels} c where c.id=${channelId} and c.org_id=${orgId} and c.deleted_at is null
      ), joined as (
        insert into ${channelMembers} (org_id,channel_id,user_id)
        select org_id,id,${user} from target where allowed on conflict do nothing
      ) select allowed from target`),
    );
    if (channel?.allowed) return;
    await requirePermission(tx, userId, orgId, "read");
    if (!channel) throw new NotFoundError("Channel not found");
    throw new ForbiddenError("This channel is private");
  });
  caches.channelMembers.delete(`${orgId}:${channelId}`);
  await publishChannelEvent(options.pubsub, {
    type: "channel.member_added",
    channelId,
    member: { type: "person", id: userId },
  });
  await publishChannelsChanged(options.pubsub, orgId);
}

/**
 * Who manages a channel (its name, members, category, archiving, exceptions): `manage_channels`, or, only while still
 * in it, its creator or someone a channel exception lets manage it (ADR 0134), so nobody taken out of it can put
 * himself back. The apps read it from `ChannelListItem.can.manage`.
 */
export async function managesChannel(
  db: Database,
  membership: Membership,
  actorId: string,
  channel: { id: string; orgId: string; createdByUserId: string | null },
) {
  if (can(membership, "manage_channels")) return true;
  const [row] = rowsOf<{ member: boolean; overrides: Parameters<typeof parseOverrides>[0] }>(
    await db.execute(sql`select exists (select 1 from ${channelMembers} cm where cm.org_id = ${channel.orgId}::uuid
        and cm.channel_id = ${channel.id}::uuid and cm.user_id = ${actorId}) as member,
      ${channelOverridesSql(sql`${channel.orgId}::uuid`, sql`${channel.id}::uuid`, sql`${actorId}::text`)} as overrides`),
  );
  if (row?.member !== true) return false;
  return (
    channel.createdByUserId === actorId ||
    channelPermissions(membership.permissions, parseOverrides(row.overrides)).has("manage_channels")
  );
}

/**
 * Where `actorId` may put an agent of theirs (or one they manage, `managesAgent`) or take it out (ADR 0085 §5): a
 * channel they're in and may post in or created, or any with `manage_channels`. One rule for an agent's page
 * (`setAgentChannels`) and a channel's members; the apps mirror it (`addsAgentsTo` in packages/client).
 */
export const placesAgentsIn = (
  membership: Membership,
  actorId: string,
  channel: { createdByUserId: string | null },
  actorIn: boolean,
) =>
  (actorIn && (can(membership, "post") || channel.createdByUserId === actorId)) || can(membership, "manage_channels");

/**
 * Refuses unless `actorId` may put `agentId` in `channel` or take it out: the agent theirs or one they manage
 * (`managesAgent`: "Editar qualquer agente" where it reaches, ADR 0085 addendum of 2026-11-17), and `placesAgentsIn`.
 */
export async function requirePlacesAgent(
  db: Database,
  membership: Membership,
  actorId: string,
  channel: Channel,
  agentId: string,
) {
  const [agent] = await db
    .select(REACH_COLUMNS)
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.orgId, channel.orgId), isNull(agents.archivedAt)));
  if (!agent) throw new ValidationError("That agent does not exist in this organization");
  if (agent.ownerUserId !== actorId && !managesAgent(agent, actorId, membership)) {
    throw new ForbiddenError("Only an admin or the agent's owner can change where it works");
  }
  if (!placesAgentsIn(membership, actorId, channel, await isChannelMember(db, channel.orgId, channel.id, actorId))) {
    throw new ForbiddenError("An agent joins or leaves only the channels you're in or manage");
  }
}

/**
 * Adds a person or an agent of the same organization to a channel. A person:
 * the channel's creator or `manage_channels`. An agent: `requirePlacesAgent`,
 * as on its page (an agent works only where its owner or an admin allowed it).
 * `autoReply` (agents): the router may pick it here without a mention.
 * Members see `channel.member_added`; an added person also gets it on their
 * own topic so the channel shows up in their sidebar. The router reads
 * members from the database, so it sees the change on the next message.
 */
export async function addChannelMember(
  db: Database,
  actorId: string,
  orgId: string,
  channelId: string,
  member: { userId: string } | { agentId: string; autoReply?: boolean },
  options: { pubsub?: PubSub; keepExisting?: boolean } = {},
) {
  // Admins manage members of any channel, also private ones they're not in.
  const membership = await requireActiveMembership(db, actorId, orgId);
  const [channel] = await db
    .select()
    .from(channels)
    .where(and(eq(channels.id, channelId), eq(channels.orgId, orgId), isNull(channels.archivedAt)));
  if (!channel) throw new NotFoundError("Channel not found");
  if (channel.kind === "dm") throw new ValidationError("A direct conversation keeps its participants");
  // A live file's conversation (ADR 0199 §2): read by whoever reads the file, never by membership (a member would read
  // it after losing the file, in search and notifications), and agents join it only when they may work on the file
  // (`admitFileAgents`).
  if (channel.kind === "file") {
    throw new ValidationError(
      "A file's conversation is everyone who reads the file: share the file instead",
      "channel.file_conversation",
    );
  }
  // A task's conversation the same way (ADR 0145): whoever sees the task reads it; a mention admits agents.
  if (channel.kind === "task") {
    throw new ValidationError(
      "A task's conversation is everyone who sees the task: share the task instead",
      "channel.task_conversation",
    );
  }
  if ("userId" in member) {
    if (!(await managesChannel(db, membership, actorId, channel))) {
      throw new ForbiddenError("Only the channel's creator or an admin can add members", "channel.members_forbidden");
    }
    if (!(await getMembership(db, member.userId, orgId))) {
      throw new ValidationError("That person is not a member of this organization");
    }
    await db.insert(channelMembers).values({ orgId, channelId, userId: member.userId }).onConflictDoNothing();
    caches.channelMembers.delete(`${orgId}:${channelId}`);
    const event = {
      type: "channel.member_added" as const,
      channelId,
      member: { type: "person" as const, id: member.userId },
    };
    await publishChannelEvent(options.pubsub, event);
    await publishUserEvent(options.pubsub, orgId, member.userId, event);
    await publishChannelsChanged(options.pubsub, orgId);
    return;
  }
  // The right hand joins a channel like any agent; out of one, an @mention still reaches it (ADR 0137, addendum
  // 2026-11-15).
  await requirePlacesAgent(db, membership, actorId, channel, member.agentId);
  const autoReply = member.autoReply ?? true;
  const insert = db.insert(channelMembers).values({ orgId, channelId, agentId: member.agentId, autoReply });
  if (options.keepExisting) {
    const added = await insert.onConflictDoNothing().returning({ id: channelMembers.agentId });
    if (!added.length) return;
  } else
    await insert.onConflictDoUpdate({ target: [channelMembers.channelId, channelMembers.agentId], set: { autoReply } });
  caches.channelMembers.delete(`${orgId}:${channelId}`);
  caches.scopes.deletePrefix(`${orgId}:${member.agentId}:visible`);
  await publishChannelEvent(options.pubsub, {
    type: "channel.member_added",
    channelId,
    member: { type: "agent", id: member.agentId, autoReply },
  });
  await publishChannelsChanged(options.pubsub, orgId);
  await resolveChannelAgentAsks({ db, pubsub: options.pubsub }, orgId, channelId, member.agentId);
}

/**
 * Turns an agent's auto-reply in one channel on or off (creator, admin or
 * the agent's owner). Off: it answers there only when @mentioned.
 */
export async function setChannelAgentAutoReply(
  db: Database,
  actorId: string,
  orgId: string,
  channelId: string,
  agentId: string,
  autoReply: boolean,
  options: { pubsub?: PubSub } = {},
) {
  const membership = await requireActiveMembership(db, actorId, orgId);
  const [row] = await db
    .select({ createdBy: channels.createdByUserId, ownerUserId: agents.ownerUserId })
    .from(channelMembers)
    .innerJoin(channels, eq(channels.id, channelMembers.channelId))
    .innerJoin(agents, eq(agents.id, channelMembers.agentId))
    .where(
      and(
        eq(channelMembers.orgId, orgId),
        eq(channelMembers.channelId, channelId),
        eq(channelMembers.agentId, agentId),
      ),
    );
  if (!row) throw new NotFoundError("That agent is not in this channel");
  if (
    row.ownerUserId !== actorId &&
    !(await managesChannel(db, membership, actorId, { id: channelId, orgId, createdByUserId: row.createdBy }))
  ) {
    throw new ForbiddenError("Only the channel's creator, an admin or the agent's owner can change this");
  }
  await db
    .update(channelMembers)
    .set({ autoReply })
    .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.agentId, agentId)));
  caches.channelMembers.delete(`${orgId}:${channelId}`);
  await publishChannelEvent(options.pubsub, {
    type: "channel.member_updated",
    channelId,
    member: { type: "agent", id: agentId, autoReply },
  });
  await publishChannelsChanged(options.pubsub, orgId);
}

export async function listChannelMembers(db: Database, actorId: string, orgId: string, channelId: string) {
  await requireChannelAccess(db, actorId, orgId, channelId);
  return (await memberLists(db, orgId, [channelId]))[0]?.members ?? [];
}

/** The channel pickers only read ordinary channels. Being offered a channel to join does not grant its roster. */
export async function listChannelMemberLists(db: Database, actorId: string, orgId: string, ids: string[]) {
  await requireActiveMembership(db, actorId, orgId);
  return memberLists(db, orgId, ids, actorId);
}

// Read the roster and its eligibility in one statement. Keep channels with no active members.
async function memberLists(db: Database, orgId: string, ids: string[], viewer?: string) {
  const columns = { userId: channelMembers.userId, agentId: agents.id };
  // Individual reads already checked access, including special conversations.
  const source =
    viewer === undefined
      ? db.select({ ...columns, channelId: channelMembers.channelId }).from(channelMembers)
      : db
          .select({ ...columns, channelId: channels.id })
          .from(channels)
          .leftJoin(channelMembers, and(eq(channelMembers.orgId, orgId), eq(channelMembers.channelId, channels.id)));
  const rows = await source
    .leftJoin(agents, and(eq(agents.id, channelMembers.agentId), eq(agents.orgId, orgId), isNull(agents.archivedAt)))
    .where(
      viewer === undefined
        ? and(eq(channelMembers.orgId, orgId), inArray(channelMembers.channelId, ids))
        : and(
            eq(channels.orgId, orgId),
            amongChannels(ids),
            eq(channels.kind, "channel"),
            isNull(channels.archivedAt),
            memberConversationReaderSql("channels", sql`${viewer}::text`),
          ),
    )
    .orderBy(channelMembers.createdAt, channelMembers.id);
  const machineOf = await agentMachines(
    db,
    orgId,
    rows.flatMap((r) => r.agentId ?? []),
  );
  const member = (r: (typeof rows)[number]) => {
    if (r.userId) return { type: "person" as const, id: r.userId };
    const m = r.agentId ? machineOf.get(r.agentId) : undefined;
    return {
      type: "agent" as const,
      id: r.agentId ?? "",
      machine: m ? { id: m.id, name: m.name, os: m.os, online: m.online, linked: m.linked } : null,
    };
  };
  return Array.from(
    groupBy(rows, (r) => r.channelId),
    ([channelId, list]) => ({
      channelId,
      members: list.filter((r) => r.userId || r.agentId).map(member),
    }),
  );
}

/** Whether any active agent, or a particular one, belongs to this conversation. */
async function hasAgent(db: Executor, orgId: string, channelId: string, match?: SQL) {
  const [row] = await db
    .select({ id: agents.id })
    .from(channelMembers)
    .innerJoin(agents, eq(agents.id, channelMembers.agentId))
    .where(
      and(
        eq(channelMembers.orgId, orgId),
        eq(channelMembers.channelId, channelId),
        match,
        eq(agents.orgId, orgId),
        isNull(agents.archivedAt),
        isNull(agents.deletedAt),
      ),
    )
    .limit(1);
  return Boolean(row);
}

export const channelHasAgent = (db: Executor, orgId: string, channelId: string) => hasAgent(db, orgId, channelId);
export const channelIncludesAgent = (db: Executor, orgId: string, channelId: string, agentId: string) =>
  hasAgent(db, orgId, channelId, eq(channelMembers.agentId, agentId));

/**
 * Removes a person or an agent from a channel. Allowed for yourself (leave),
 * the channel's creator, and admins; an agent also for whoever may put it
 * there (`requirePlacesAgent`). Publishes `membership.revoked` so open
 * WebSocket subscriptions of that person end immediately.
 */
export async function removeChannelMember(
  db: Database,
  actorId: string,
  orgId: string,
  channelId: string,
  member: { userId: string } | { agentId: string },
  options: { pubsub?: PubSub } = {},
) {
  const membership = await requireActiveMembership(db, actorId, orgId);
  const [channel] = await db
    .select()
    .from(channels)
    .where(and(eq(channels.id, channelId), eq(channels.orgId, orgId)));
  if (!channel) throw new NotFoundError("Channel not found");
  const self = "userId" in member && member.userId === actorId;
  if (self && channel.kind !== "channel") throw new ValidationError("Only a channel can be left", "channel.leave_kind");
  // Every person joins #general with the workspace: it is how they all hear the same thing.
  if (self && channel.name === "general")
    throw new ValidationError("Everyone stays in #general", "channel.general_stays");
  if (!self && !(await managesChannel(db, membership, actorId, channel))) {
    if ("userId" in member)
      throw new ForbiddenError(
        "Only the channel's creator or an admin can remove members",
        "channel.members_forbidden",
      );
    await requirePlacesAgent(db, membership, actorId, channel, member.agentId);
  }
  const gone = await db
    .delete(channelMembers)
    .where(
      and(
        eq(channelMembers.orgId, orgId),
        eq(channelMembers.channelId, channelId),
        "userId" in member ? eq(channelMembers.userId, member.userId) : eq(channelMembers.agentId, member.agentId),
      ),
    )
    .returning({ channelId: channelMembers.channelId });
  caches.channelMembers.delete(`${orgId}:${channelId}`);
  // The last person out of a private channel: nobody could reach it again, so it closes (its messages are kept).
  if (self && gone.length > 0 && channel.visibility === "private" && !channel.archivedAt) {
    const [stays] = await db
      .select({ userId: channelMembers.userId })
      .from(channelMembers)
      .where(and(eq(channelMembers.channelId, channelId), isNotNull(channelMembers.userId)))
      .limit(1);
    if (!stays) await closeChannel(db, orgId, channelId, options);
  }
  if ("userId" in member) {
    await announceChannelLeavers({ db, pubsub: options.pubsub }, orgId, [{ channelId, userId: member.userId }]);
    return;
  }
  caches.scopes.deletePrefix(`${orgId}:${member.agentId}:visible`);
  // Fail-closed: if the removed agent was this channel's browser or lead agent, demote atomically (doug-0097 §2, §4).
  if (gone.length > 0) await demoteChannelAgentPolicies(db, orgId, member.agentId, channelId);
  await publishChannelEvent(options.pubsub, {
    type: "channel.member_removed",
    channelId,
    member: { type: "agent", id: member.agentId },
  });
  await publishChannelsChanged(options.pubsub, orgId);
}

// DMs, tasks and file conversations have their own lifecycles. A pending purge is permanent.
const restorableChannel = (orgId: string) => and(eq(channels.orgId, orgId), eq(channels.kind, "channel"), livePlace());

/** The channel, when `actorId` may archive it or bring it back: its creator or an admin. */
async function archivableChannel(db: Database, actorId: string, orgId: string, channelId: string) {
  const membership = await requireActiveMembership(db, actorId, orgId);
  const [channel] = await db
    .select()
    .from(channels)
    .where(and(eq(channels.id, channelId), restorableChannel(orgId)));
  if (!channel) throw new NotFoundError("Channel not found");
  if (!(await managesChannel(db, membership, actorId, channel))) {
    throw new ForbiddenError("Only the channel's creator or an admin can archive it");
  }
  return channel;
}

/** Archives a channel (creator or admin). Live subscriptions to it end at once. `general` can't be archived. */
export async function archiveChannel(
  db: Database,
  actorId: string,
  orgId: string,
  channelId: string,
  options: { pubsub?: PubSub } = {},
) {
  const channel = await archivableChannel(db, actorId, orgId, channelId);
  if (channel.name === "general") throw new ValidationError("#general can't be archived");
  await closeChannel(db, orgId, channelId, options);
}

/** Takes a channel off everyone's list, at once for who has it open. */
async function closeChannel(db: Database, orgId: string, channelId: string, options: { pubsub?: PubSub }) {
  await db.update(channels).set({ archivedAt: new Date() }).where(eq(channels.id, channelId));
  caches.channels.delete(`${orgId}:${channelId}`);
  await publishOrgEvent(options.pubsub, { type: "channel.archived", orgId, channelId });
  await publishChannelsChanged(options.pubsub, orgId);
}

/**
 * The archived channels a person may bring back (`unarchiveChannel`: their creator or who manages channels), the
 * latest first: the way back once the archive's Desfazer is gone. A deleted one is being purged and never shows.
 */
export async function listArchivedChannels(db: Database, actorId: string, orgId: string) {
  const membership = await requireActiveMembership(db, actorId, orgId);
  // Apply the same rule as managesChannel before limiting the list. Newer channels that the
  // member cannot restore must not displace their own.
  const theirs = can(membership, "manage_channels")
    ? undefined
    : and(
        sql`exists (select 1 from ${channelMembers} cm where cm.org_id = ${orgId}::uuid and cm.channel_id = ${channels.id}
          and cm.user_id = ${actorId})`,
        // A non-creator without the workspace key needs an explicit grant. Check precedence
        // only for channels with a grant, not every channel the person has ever joined.
        or(
          eq(channels.createdByUserId, actorId),
          sql`case when ${channels.id} in (
          select channel_id from ${schema.channelPermissionOverrides}
          where org_id = ${orgId}::uuid and 'manage_channels' = any(allow)
        ) then ${channelMaySql(orgId, channels.id, actorId, "manage_channels")} else false end`,
        ),
      );
  const rows = await db
    .select({
      id: channels.id,
      name: channels.name,
      topic: channels.topic,
      visibility: channels.visibility,
      archivedAt: channels.archivedAt,
    })
    .from(channels)
    .where(and(restorableChannel(orgId), isNotNull(channels.archivedAt), theirs))
    .orderBy(desc(channels.archivedAt), desc(channels.id))
    .limit(200);
  return rows.flatMap((c) => (c.archivedAt ? [{ ...c, archivedAt: c.archivedAt.toISOString() }] : []));
}

/** Brings an archived channel back as it was (creator or admin): "Refazer" after an agent's channel was undone. */
export async function unarchiveChannel(
  db: Database,
  actorId: string,
  orgId: string,
  channelId: string,
  options: { pubsub?: PubSub } = {},
) {
  await archivableChannel(db, actorId, orgId, channelId);
  const [back] = await db
    .update(channels)
    .set({ archivedAt: null })
    .where(and(eq(channels.id, channelId), restorableChannel(orgId)))
    .returning({ id: channels.id });
  if (!back) throw new NotFoundError("Channel not found");
  caches.channels.delete(`${orgId}:${channelId}`);
  await publishChannelsChanged(options.pubsub, orgId);
}
