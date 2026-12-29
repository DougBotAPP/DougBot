import type { PubSub } from "@dougbot/adapters";
import {
  and,
  type Database,
  type Executor,
  eq,
  inArray,
  isNull,
  ne,
  or,
  rowsOf,
  type SQL,
  schema,
  sql,
  type Transaction,
} from "@dougbot/db";
import type { Agent } from "./agents";
import { canTalkTo, managesAgent, speakerOf, talkError } from "./audience";
import { blockedBetween } from "./block-checks";
import { caches, cachesEnabled } from "./cache";
import { getChannelCached, getChannelMembersCached } from "./channel-cache";
import { sha256 } from "./crypto";
import { ForbiddenError, NotFoundError, ValidationError } from "./errors";
import { publishChannelEvent, publishUserEvent } from "./events";
import { followedThreadsSql } from "./follows";
import { landedAfterSql, PLACE_KEPT_MS } from "./message-place";
import {
  type PreviewMediaKind,
  type PreviewMeta,
  previewMediaKind,
  previewMeta,
  readableBody,
} from "./message-preview";
import { quietNoticeSql, silentAutoWorkSql } from "./notices";
import { emitReadWholeConversation, type NotificationView, readWholeConversationSql } from "./notifications";
import { getMembership, requirePermission } from "./organizations";
import { mainTimelineSql } from "./run-scope";
import { accountInUse, closedRefusal } from "./standing";

const { channels, channelMembers, channelReads, messages, agents, users, organizationMembers } = schema;

export type DmTarget = { userId: string } | { agentId: string };

/**
 * Where a person talks to an agent (docs/adr/doug-0078-browser-extension.md, addendum 2026-12-18): the browser
 * extension's side panel keeps a conversation of its own with each agent, its sessions and history apart from the one
 * the apps open. Its DM key carries `CHROME_DM_PART`; the apps never list it, the panel lists only it. The web, the
 * desktop app and the phone open the same conversation: the desktop's own one is gone
 * (docs/adr/doug-0056-conversation-sessions.md, addendum 2026-12-21 (2)).
 */
export const DM_SURFACES = ["chrome"] as const;
export type DmSurface = (typeof DM_SURFACES)[number];
const TAB_PART = "|x:tab:";
/** How many of an agent's tabs the list of DMs carries, the latest opened: the rest are in the agent's own directory. */
const LISTED_TABS = 20;
const agentKey = (userId: string, agentId: string, surface?: DmSurface) =>
  keyOf([`u:${userId}`, `a:${agentId}`, ...(surface ? [`x:${surface}`] : [])]);
export const CHROME_DM_PART = "x:chrome";

/** True for the key of a person's conversation with an agent in the browser extension. */
export const isChromeDmKey = (dmKey: string | null | undefined) => (dmKey ?? "").split("|").includes(CHROME_DM_PART);

const keyOf = (participants: string[]) => [...new Set(participants)].sort().join("|");

/** The people a DM's key names (`u:` participants), none in a DM between agents. */
export const dmPeople = (dmKey: string | null) =>
  (dmKey ?? "").split("|").flatMap((p) => (p.startsWith("u:") ? [p.slice(2)] : []));

/** Of these people, the ones who are members of the workspace and not blocked. */
async function presentPeople(db: Executor, orgId: string, userIds: string[]) {
  if (userIds.length === 0) return [];
  const rows = await db
    .select({ userId: organizationMembers.userId })
    .from(organizationMembers)
    .innerJoin(users, eq(users.id, organizationMembers.userId))
    .where(and(eq(organizationMembers.orgId, orgId), inArray(organizationMembers.userId, userIds), accountInUse));
  return rows.map((r) => r.userId);
}

async function readmit(db: Executor, orgId: string, channelId: string, userIds: string[]) {
  if (userIds.length === 0) return;
  const back = await db
    .insert(channelMembers)
    .values(userIds.map((userId) => ({ orgId, channelId, userId })))
    .onConflictDoNothing()
    .returning({ id: channelMembers.id });
  if (back.length) caches.channelMembers.delete(`${orgId}:${channelId}`);
}

// Same key as older servers. Check duplicates in the *next* statement, after the lock holder commits.
const noteLock = (id: string | typeof channels.id, sender: string) =>
  sql`pg_advisory_xact_lock(hashtext('note:' || ${id}::text || ':' || ${sender}::text))`;

async function findDm(db: Executor, orgId: string, dmKey: string, noteFrom?: string) {
  const [dm] = await db
    .select({
      channel: channels,
      ...(noteFrom
        ? { lock: sql`case when ${channels.archivedAt} is null then ${noteLock(channels.id, noteFrom)} end` }
        : {}),
    })
    .from(channels)
    .where(and(eq(channels.orgId, orgId), eq(channels.dmKey, dmKey)));
  return dm?.channel;
}

/** All three ways to open a DM use the same creation and restoration rules. */
async function ensureDm(
  db: Executor,
  orgId: string,
  dmKey: string,
  participants: [DmTarget, DmTarget],
  found: typeof channels.$inferSelect | undefined,
  createdByUserId?: string,
) {
  if (found && !found.archivedAt) {
    // Bring back the people who rejoined the workspace. An active DM needs no write to the channel.
    const people = dmPeople(dmKey);
    if (people.length) await readmit(db, orgId, found.id, await presentPeople(db, orgId, people));
    return { channel: found, created: false };
  }
  return db.transaction(async (tx) => {
    // A delayed job can outlive its agent. Hold the participants until commit so eraseAgent
    // either archives this DM afterwards or wins first and prevents creation/reopening.
    const ids = participants.flatMap((p) => ("agentId" in p ? [p.agentId] : []));
    if (ids.length) {
      const active = await tx
        .select({ id: agents.id })
        .from(agents)
        .where(
          and(eq(agents.orgId, orgId), inArray(agents.id, ids), isNull(agents.archivedAt), isNull(agents.deletedAt)),
        )
        .orderBy(agents.id)
        .for("share");
      if (active.length !== ids.length) throw new NotFoundError("Agent not found");
    }
    if (found) {
      const [channel] = await tx
        .update(channels)
        .set({ archivedAt: null })
        .where(and(eq(channels.orgId, orgId), eq(channels.id, found.id), isNull(channels.deletedAt)))
        .returning();
      if (!channel) throw new NotFoundError("Channel not found");
      await readmit(tx, orgId, found.id, await presentPeople(tx, orgId, dmPeople(dmKey)));
      caches.channels.delete(`${orgId}:${found.id}`);
      return { channel, created: false };
    }
    const [channel] = await tx
      .insert(channels)
      .values({
        orgId,
        name: `dm-${sha256(`${orgId}|${dmKey}`).slice(0, 20)}`,
        visibility: "private",
        kind: "dm",
        dmKey,
        createdByUserId,
      })
      .onConflictDoNothing()
      .returning();
    if (!channel) {
      const raced = await findDm(tx, orgId, dmKey);
      if (!raced) throw new Error("could not open the conversation");
      return { channel: raced, created: false };
    }
    await tx.insert(channelMembers).values(
      participants.map((p) => ({
        orgId,
        channelId: channel.id,
        ...("userId" in p ? { userId: p.userId } : { agentId: p.agentId }),
      })),
    );
    return { channel, created: true };
  });
}

/**
 * A person opens a DM the other one started: until now their list left it out (`listDms`), from here on it holds it.
 * The read sits where the DM began, so it marks nothing read. True when it joined their list just now.
 */
async function openedByTheOther(
  db: Executor,
  orgId: string,
  dm: { id: string; createdAt: Date; createdByUserId: string | null },
  userId: string,
) {
  if (dm.createdByUserId === userId) return false;
  const seen = await db
    .insert(channelReads)
    .values({ orgId, channelId: dm.id, userId, lastReadAt: dm.createdAt })
    .onConflictDoNothing()
    .returning({ userId: channelReads.userId });
  return seen.length > 0;
}

/**
 * Someone joining the workspace again goes back into their old DMs whose other people are all still in it, so a
 * colleague writing in the old DM from the sidebar reaches them without anyone opening it anew.
 */
export async function restoreDms(db: Executor, orgId: string, userId: string) {
  const dms = await db
    .select({ id: channels.id, dmKey: channels.dmKey })
    .from(channels)
    .where(and(eq(channels.orgId, orgId), eq(channels.kind, "dm"), sql`${channels.dmKey} like ${`%u:${userId}%`}`));
  for (const dm of dms) {
    const named = dmPeople(dm.dmKey);
    if (!named.includes(userId)) continue;
    const present = await presentPeople(db, orgId, named);
    if (present.length === named.length) await readmit(db, orgId, dm.id, named);
  }
}

/**
 * Opens a direct conversation with a person or an agent (creates it the
 * first time). A DM is a private channel of kind `dm` with exactly its
 * participants; nobody else can join or read it. In a DM with an agent, the
 * agent answers every message from the person (no router).
 */
export async function openDm(
  db: Database,
  actorId: string,
  orgId: string,
  target: DmTarget,
  options: { pubsub?: PubSub; surface?: DmSurface; tabId?: string } = {},
) {
  const membership = await requirePermission(db, actorId, orgId, "post");
  let other: string;
  let blockedAgent: Agent | null = null;
  if ("userId" in target) {
    if (target.userId === actorId) throw new ValidationError("Pick someone else");
    if (!(await getMembership(db, target.userId, orgId)))
      throw new NotFoundError("That person is not in this organization");
    other = `u:${target.userId}`;
  } else {
    const [agent] = await db
      .select()
      .from(agents)
      .where(and(eq(agents.id, target.agentId), eq(agents.orgId, orgId), isNull(agents.archivedAt)));
    if (!agent) throw new NotFoundError("Agent not found");
    // Only someone whose roles talk to no agent is kept out, and who manages the agent opens it anyway.
    if (!canTalkTo(agent, actorId, speakerOf(membership)) && !managesAgent(agent, actorId, membership))
      blockedAgent = agent;
    other = `a:${target.agentId}`;
  }
  // A tab gets a durable channel so posting, steering, streaming and CLI resume all use the same address.
  const dmKey =
    "agentId" in target
      ? agentKey(actorId, target.agentId, options.surface) + (options.tabId ? TAB_PART + options.tabId : "")
      : keyOf([`u:${actorId}`, other]);
  const found = await findDm(db, orgId, dmKey);
  // Being deleted, the workspace opens the DMs it has as they are, bringing nobody back, and starts none (ADR 0088 §7).
  const closed = closedRefusal(membership.standing);
  if (closed) {
    if (!found) throw closed;
    return found;
  }
  // Nor is one with someone who blocked them or whom they blocked (docs/adr/doug-0120-report-and-block.md); an old one stays readable.
  if (!found && "userId" in target && (await blockedBetween(db, orgId, actorId, target.userId)))
    throw new ForbiddenError("You can't message this person", "block.dm");
  // A new DM with an agent this person can't talk to isn't started (unless they manage agents); an old one stays readable.
  if (!found && blockedAgent) throw talkError(blockedAgent);
  const { channel, created } = await ensureDm(db, orgId, dmKey, [{ userId: actorId }, target], found, actorId);
  if (created && "agentId" in target) caches.scopes.deletePrefix(`${orgId}:${target.agentId}:visible`);
  // In my list on my other devices, before anyone writes in it. Never the other's: it reaches them with its first
  // message (`channel.activity`), an unused DM being noise there.
  if (created || found?.archivedAt || ("userId" in target && (await openedByTheOther(db, orgId, channel, actorId))))
    await publishUserEvent(options.pubsub, orgId, actorId, { type: "channels.changed" });
  return channel;
}

/**
 * The DM between a person and an agent, opened by the agent (`send_dm`): created the first time with
 * both as members, the same conversation the person opens with `openDm`. Who may talk to the agent
 * isn't checked: the agent may write to anyone in the organization; the person's replies only get an
 * answer when they may talk to it.
 */
export async function openPersonAgentDm(db: Executor, orgId: string, userId: string, agentId: string) {
  const dmKey = personAgentDmKey(userId, agentId);
  const { channel, created } = await ensureDm(
    db,
    orgId,
    dmKey,
    [{ userId }, { agentId }],
    await findDm(db, orgId, dmKey),
  );
  if (created) caches.scopes.deletePrefix(`${orgId}:${agentId}:visible`);
  return channel;
}

/** The DM key of a conversation between two people. */
export const peopleDmKey = (a: string, b: string) => keyOf([`u:${a}`, `u:${b}`]);

/** The DM key of a conversation between a person and an agent. */
export const personAgentDmKey = (userId: string, agentId: string) => keyOf([`u:${userId}`, `a:${agentId}`]);

/** The same sorted pair when the agent id comes from a query. */
export const personAgentDmKeySql = (userId: string, agentId: SQL) => sql`'a:' || ${agentId}::text || ${`|u:${userId}`}`;

export const isPersonAgentDmKey = (dmKey: string | null | undefined, userId: string, agentId: string) => {
  const base = dmKey?.split(TAB_PART)[0];
  return (
    base === personAgentDmKey(userId, agentId) ||
    DM_SURFACES.some((surface) => base === agentKey(userId, agentId, surface))
  );
};

/** The tab directory never changes which tab is in front. Include the original DM for its first title. */
export async function dmTabs(db: Database, userId: string, orgId: string, agentId: string, surface?: DmSurface) {
  await requirePermission(db, userId, orgId, "read");
  const base = agentKey(userId, agentId, surface);
  const rows = await db.execute(sql`
    select c.id, c.created_at as "startedAt", n.title as name, left(m.body, 80) as title, m.id is not null as used,
      (select max(l.created_at) from messages l where l.org_id=c.org_id and l.channel_id=c.id and l.deleted_at is null) as "lastAt"
    from channels c join channel_members cm on cm.org_id=c.org_id and cm.channel_id=c.id and cm.user_id=${userId}
    left join conversation_session_names n on n.org_id=c.org_id and n.channel_id=c.id and n.tab='first'
    left join lateral (select id, body from messages where org_id=c.org_id and channel_id=c.id
      and ${mainTimelineSql()} and deleted_at is null and author_type='person' order by created_at,id limit 1) m on true
    where c.org_id=${orgId}::uuid and c.kind='dm' and c.archived_at is null
      and (c.dm_key=${base} or starts_with(c.dm_key,${base + TAB_PART}))
    order by c.created_at desc`);
  return rowsOf<{
    id: string;
    startedAt: Date | string;
    name: string | null;
    title: string | null;
    used: boolean;
    lastAt: Date | string | null;
  }>(rows).map((row) => ({
    ...row,
    startedAt: new Date(row.startedAt).toISOString(),
    lastAt: row.lastAt ? new Date(row.lastAt).toISOString() : null,
  }));
}

/** The DM key of a conversation between two agents (`ask_agent`, ADR 0034): no person in it. */
export const agentDmKey = (a: string, b: string) => keyOf([`a:${a}`, `a:${b}`]);

/** A DM between agents only: no person reads it, so nobody there can answer a question. */
export const isAgentOnlyDm = (channel: { kind: string; dmKey: string | null }) =>
  channel.kind === "dm" && channel.dmKey !== null && !channel.dmKey.includes("u:");

/**
 * Opens the private conversation between two agents (creates it the first
 * time): a `dm` channel with both agents as its only members. Where one
 * agent consults another; no person is a member.
 */
export async function openAgentDm(db: Executor, orgId: string, a: string, b: string) {
  return (await agentConversation(db, orgId, a, b)).channel;
}

/** A DM created in this transaction is invisible to competitors and cannot have any earlier notes. */
export const openNoteDm = (tx: Transaction, orgId: string, a: string, b: string) =>
  agentConversation(tx, orgId, a, b, true);

async function agentConversation(tx: Executor, orgId: string, a: string, b: string, note = false) {
  const key = agentDmKey(a, b);
  const found = await findDm(tx, orgId, key, note ? a : undefined);
  const dm = await ensureDm(tx, orgId, key, [{ agentId: a }, { agentId: b }], found);
  // A concurrent creator won, or we restored a DM. Lock after restoring, in the same order as older servers.
  if (note && !dm.created && (!found || found.archivedAt)) await tx.execute(sql`select ${noteLock(dm.channel.id, a)}`);
  return dm;
}

export interface DmSummary {
  channelId: string;
  with: { type: "person" | "agent"; id: string; name: string; handle: string | null };
  lastMessage: {
    id: string;
    body: string;
    /** What the app needs to show a server-written body in the reader's language; null for a plain message. */
    meta: PreviewMeta | null;
    /** A GIF or a sticker sent with no text (ADR 0091): the app says which where `body` is empty; else null. */
    mediaKind: PreviewMediaKind | null;
    createdAt: Date;
    authorType: string;
  } | null;
  unread: number;
  /** Where the unread starts: when I last read it; null when I never did. */
  lastReadAt: Date | null;
  /** False until I first open it (no read of mine yet): the right hand waves on that first visit (ADR 0137 §6). */
  everRead: boolean;
  /** When the DM began: where it sorts until its first message. */
  openedAt: Date;
  /**
   * The other conversations open with this agent ("+", `openDm`'s `tabId`), latest activity first: conversations of
   * their own that stay out of the list, so an app that shows one row per agent knows about them. Absent for a person
   * and in the extension's list.
   */
  tabs?: DmTabSummary[];
}

export type DmTabSummary = Omit<DmSummary, "with" | "tabs">;

/** How far back "the agents I talk to most" looks: long enough to be a habit, short enough to follow a new one. */
export const MOST_TALKED_DAYS = 30;

/**
 * The agents this person writes to, in two orders: `talked`, first the most; `recent`, first the last one. Read from
 * their own messages of the last `MOST_TALKED_DAYS` days, in the agent's DM (its threads too) or naming it anywhere else
 * in the workspace. Not what agents wrote back, nor a routine's brief posted in the person's name. An agent they never
 * wrote to isn't in it.
 */
export async function mostTalkedAgents(db: Database, actorId: string, orgId: string, now = new Date()) {
  await requirePermission(db, actorId, orgId, "read");
  const since = new Date(now.getTime() - MOST_TALKED_DAYS * 86_400_000).toISOString();
  const rows = rowsOf<{ id: string; place: number }>(
    await db.execute(sql`with mine as (
        select m.id, m.channel_id, m.created_at, m.mentioned_agent_ids
        from ${messages} m
        where m.author_user_id = ${actorId} and m.org_id = ${orgId}::uuid and m.deleted_at is null
          and m.created_at >= ${since}::timestamptz and m.meta->'routine' is null
      ), talked as (
        select mine.id, mine.created_at, cm.agent_id
        from mine
        join ${channels} c on c.id = mine.channel_id and c.kind = 'dm'
        join ${channelMembers} cm on cm.channel_id = c.id and cm.agent_id is not null
        union
        select mine.id, mine.created_at, named.agent_id
        from mine cross join lateral unnest(mine.mentioned_agent_ids) as named(agent_id)
      )
      select agent_id as id, (row_number() over (order by max(created_at) desc, agent_id))::int as place from talked
      group by agent_id
      order by count(*) desc, max(created_at) desc, agent_id`),
  );
  return {
    talked: rows.map((r) => r.id),
    recent: [...rows].sort((a, b) => a.place - b.place).map((r) => r.id),
  };
}

/** Shared by the DM list and Doug Central. The caller has already checked membership. */
export const lastDmMessageSql = (orgId: SQL, channelId: SQL) => sql`
    select m.channel_id, m.id, m.body, m.meta, m.created_at, m.author_type, m.author_agent_id
    from ${messages} m
    where m.org_id = ${orgId} and m.channel_id = ${channelId} and m.deleted_at is null
      and not (m.author_type = 'person' and m.meta->'routine' is not null)
      and not ${quietNoticeSql(sql`m.meta`)}
      and m.meta->>'mediaAfter' is null
      and not ${silentAutoWorkSql(sql`m.meta`)}
    order by m.created_at desc, m.id desc
    limit 1`;

/**
 * My direct conversations, newest activity first (one with no message yet sorts by when it began, so a new one is on
 * top), with unread counts. An empty DM the other person opened isn't one yet: it shows with its first message, or
 * once I open it myself. A DM with an agent always shows. `only`: that one DM, as the list has it (`POST /dms`).
 */
export async function listDms(
  db: Database,
  actorId: string,
  orgId: string,
  only?: string,
  surface?: DmSurface,
): Promise<DmSummary[]> {
  await requirePermission(db, actorId, orgId, "read");
  // The browser extension lists its own conversations with agents and every DM with a person; the apps never list the
  // extension's (addendum 2026-12-18 of doug-0078).
  const key = sql`coalesce(${channels.dmKey}, '')`;
  const here = surface
    ? sql`(${key} like ${`%|x:${surface}`} or ${key} not like '%a:%')`
    : sql`(${key} not like '%|x:%' or ${channels.id} in (
        select t.id from (
          select c.id, row_number() over (partition by split_part(c.dm_key, ${TAB_PART}, 1) order by c.created_at desc, c.id) as n
          from channels c join channel_members cm on cm.channel_id = c.id and cm.user_id = ${actorId}
          where c.org_id = ${orgId}::uuid and c.kind = 'dm' and c.archived_at is null
            and c.dm_key like ${`%${TAB_PART}%`} and c.dm_key not like ${`%|${CHROME_DM_PART}|%`}
        ) t where t.n <= ${LISTED_TABS}))`;
  const mine = await db
    .select({
      id: channels.id,
      dmKey: channels.dmKey,
      createdAt: channels.createdAt,
      createdByUserId: channels.createdByUserId,
    })
    .from(channels)
    .innerJoin(channelMembers, and(eq(channelMembers.channelId, channels.id), eq(channelMembers.userId, actorId)))
    .where(
      and(
        eq(channels.orgId, orgId),
        eq(channels.kind, "dm"),
        isNull(channels.archivedAt),
        // One DM with an agent brings its tabs along, as the list does.
        only
          ? or(
              eq(channels.id, only),
              sql`(starts_with(${key}, (select o.dm_key from channels o where o.id = ${only}::uuid) || ${TAB_PART}) and ${here})`,
            )
          : here,
      ),
    );
  if (mine.length === 0) return [];
  const ids = mine.map((c) => c.id);
  const idArray = sql`${`{${ids.join(",")}}`}::uuid[]`;
  const [others, reads, last, unreadRows] = await Promise.all([
    db
      .select({
        channelId: channelMembers.channelId,
        userId: channelMembers.userId,
        agentId: channelMembers.agentId,
        userName: users.name,
        agentName: agents.name,
        agentHandle: agents.handle,
      })
      .from(channelMembers)
      .leftJoin(users, eq(users.id, channelMembers.userId))
      .leftJoin(agents, eq(agents.id, channelMembers.agentId))
      .where(
        and(
          sql`${channelMembers.channelId} = any(${idArray})`,
          sql`(${channelMembers.userId} is null or ${channelMembers.userId} <> ${actorId})`,
        ),
      ),
    db
      .select()
      .from(channelReads)
      .where(and(sql`${channelReads.channelId} = any(${idArray})`, eq(channelReads.userId, actorId))),
    // Lateral `ORDER BY created_at DESC, id DESC LIMIT 1` per DM: probes the `(org_id, channel_id, created_at DESC, id DESC)`
    // index once per DM instead of scanning and sorting every message across every partition with `DISTINCT ON`.
    db
      .execute(sql`select lm.channel_id as "channelId", lm.id, lm.body, lm.meta, lm.created_at as "createdAt", lm.author_type as "authorType"
        from unnest(${idArray}) as d(cid)
        join lateral (
          ${lastDmMessageSql(sql`${orgId}::uuid`, sql`d.cid`)}
        ) lm on true`)
      .then((res) =>
        rowsOf<{
          channelId: string;
          id: string;
          body: string;
          meta: unknown;
          createdAt: Date | string;
          authorType: "person" | "agent" | "system";
        }>(res),
      ),
    // Per-DM unread count capped at 100 (matching `listChannels`) with one followed-threads CTE and disjoint index scans.
    db
      .execute(sql`with followed as materialized (
          select f.channel_id, f.root_id, coalesce(tr.last_read_at, '-infinity'::timestamptz) as thread_read_at
          from (${followedThreadsSql(orgId, actorId, { channelIds: idArray })}) f
          left join ${schema.threadReads} tr on tr.org_id = ${orgId}::uuid and tr.user_id = ${actorId}
            and tr.root_message_id = f.root_id
        )
        select d.cid as "channelId",
          case when hr.ok is not null then (select count(*)::int from (
            (select 1 from ${messages} u
              where u.org_id = ${orgId}::uuid and u.channel_id = d.cid and u.thread_id is null
                and u.deleted_at is null and (u.author_user_id is null or u.author_user_id <> ${actorId})
                and not ${quietNoticeSql(sql`u.meta`)} and u.meta->>'mediaAfter' is null
                and not ${silentAutoWorkSql(sql`u.meta`)}
                and ${landedAfterSql({ createdAt: sql`u.created_at`, id: sql`u.id` }, sql`coalesce(cr.last_read_at, 'epoch'::timestamptz)`)}
              limit 100)
            union all
            (select 1 from followed f
              join ${messages} u on u.org_id = ${orgId}::uuid and u.channel_id = f.channel_id
                and u.thread_id = f.root_id and u.thread_id is not null
              where ht.ok is not null and f.channel_id = d.cid
                and u.deleted_at is null and (u.author_user_id is null or u.author_user_id <> ${actorId})
                and not ${quietNoticeSql(sql`u.meta`)} and u.meta->>'mediaAfter' is null
                and not ${silentAutoWorkSql(sql`u.meta`)}
                and ${landedAfterSql({ createdAt: sql`u.created_at`, id: sql`u.id` }, sql`greatest(coalesce(cr.last_read_at, 'epoch'::timestamptz), f.thread_read_at)`)}
              limit 100)
            union all
            (select 1 from ${messages} u
              left join ${schema.threadReads} tr on tr.org_id = ${orgId}::uuid and tr.user_id = ${actorId}
                and tr.root_message_id = u.thread_id
              where ht.ok is not null and u.org_id = ${orgId}::uuid and u.channel_id = d.cid and u.thread_id is not null
                and cardinality(u.mentioned_user_ids) > 0 and ${actorId} = any(u.mentioned_user_ids)
                and u.deleted_at is null and (u.author_user_id is null or u.author_user_id <> ${actorId})
                and not ${quietNoticeSql(sql`u.meta`)} and u.meta->>'mediaAfter' is null
                and not ${silentAutoWorkSql(sql`u.meta`)}
                and u.created_at > coalesce(cr.last_read_at, 'epoch'::timestamptz) - ${PLACE_KEPT_MS / 1000}::int * interval '1 second'
                and ${landedAfterSql({ createdAt: sql`u.created_at`, id: sql`u.id` }, sql`greatest(coalesce(cr.last_read_at, 'epoch'::timestamptz), coalesce(tr.last_read_at, '-infinity'::timestamptz))`)}
                and not exists (select 1 from followed f where f.channel_id = d.cid and f.root_id = u.thread_id)
              limit 100)
            limit 100
          ) x) else 0 end as n
        from unnest(${idArray}) as d(cid)
        left join ${channelReads} cr on cr.channel_id = d.cid and cr.user_id = ${actorId}
        left join lateral (
          select 1 as ok from ${messages} any_u
          where any_u.org_id = ${orgId}::uuid and any_u.channel_id = d.cid and any_u.deleted_at is null
            and any_u.created_at > coalesce(cr.last_read_at, 'epoch'::timestamptz) - ${PLACE_KEPT_MS / 1000}::int * interval '1 second'
          limit 1
        ) hr on true
        left join lateral (
          select 1 as ok from ${messages} any_t
          where hr.ok is not null and any_t.channel_id = d.cid and any_t.thread_id is not null
          limit 1
        ) ht on true`)
      .then((res) => rowsOf<{ channelId: string; n: number }>(res)),
  ]);
  const readAt = new Map(reads.map((r) => [r.channelId, r.lastReadAt]));
  const unread = new Map(unreadRows.map((r) => [r.channelId, r.n]));
  const lastBy = new Map(last.map((m) => [m.channelId, m]));
  const otherBy = new Map(others.map((o) => [o.channelId, o]));
  const rows = mine
    .flatMap((c) => {
      const o = otherBy.get(c.id);
      if (!o) return [];
      const m = lastBy.get(c.id);
      if (!m && o.userId && c.createdByUserId !== actorId && !readAt.has(c.id)) return [];
      const lastMeta =
        typeof m?.meta === "string"
          ? (JSON.parse(m.meta) as Record<string, unknown>)
          : (m?.meta as Record<string, unknown> | null);
      const lastCreatedAt = m ? (m.createdAt instanceof Date ? m.createdAt : new Date(m.createdAt)) : null;
      return [
        {
          channelId: c.id,
          with: o.agentId
            ? { type: "agent" as const, id: o.agentId, name: o.agentName ?? "", handle: o.agentHandle }
            : { type: "person" as const, id: o.userId ?? "", name: o.userName ?? "", handle: null },
          lastMessage:
            m && lastCreatedAt
              ? {
                  id: m.id,
                  body: readableBody(m.body, lastMeta).slice(0, 200),
                  meta: previewMeta(lastMeta),
                  mediaKind: previewMediaKind(m.body, lastMeta),
                  createdAt: lastCreatedAt,
                  authorType: m.authorType,
                }
              : null,
          unread: unread.get(c.id) ?? 0,
          lastReadAt: readAt.get(c.id) ?? null,
          everRead: readAt.has(c.id),
          openedAt: c.createdAt,
          dmKey: c.dmKey ?? "",
          sortAt: lastCreatedAt ?? c.createdAt,
        },
      ];
    })
    .sort((a, b) => b.sortAt.getTime() - a.sortAt.getTime());
  const plain = ({ sortAt: _s, dmKey: _k, ...dm }: (typeof rows)[number]): DmSummary => dm;
  if (surface) return rows.map(plain);
  const asked = only ? rows.find((row) => row.channelId === only) : undefined;
  if (only && (!asked || asked.dmKey.includes(TAB_PART))) return asked ? [plain(asked)] : [];
  const tabsOf = new Map<string, DmTabSummary[]>();
  for (const row of rows) {
    const [base = "", tab] = row.dmKey.split(TAB_PART);
    if (tab === undefined) continue;
    const { with: _w, ...rest } = plain(row);
    tabsOf.set(base, [...(tabsOf.get(base) ?? []), rest]);
  }
  return rows
    .filter((row) => (only ? row === asked : !row.dmKey.includes(TAB_PART)))
    .map((row) => (row.with.type === "agent" ? { ...plain(row), tabs: tabsOf.get(row.dmKey) ?? [] } : plain(row)));
}

/**
 * Marks a channel (or DM) read up to now for me. In a DM between people the other one hears it
 * (`channel.read`): their app says "Visto" under the last message I read. An agent's answers there
 * (`agent_reply`) and what the right hand wrote there by itself are seen, so they leave the inbox and never push
 * (ADR 0071); what else was said to me there is read (`readWholeConversation`).
 */
export async function markChannelRead(
  db: Database,
  actorId: string,
  orgId: string,
  channelId: string,
  at = new Date(),
  pubsub?: PubSub,
) {
  const now = new Date();
  const iso = at.toISOString();
  const {
    where: notifWhere,
    doneAtExpr,
    readAtExpr,
    visibleSql,
  } = readWholeConversationSql(orgId, actorId, channelId, at, now);
  const mapNotifRow = (n: {
    id: string;
    kind: NotificationView["kind"];
    waiting: boolean;
    actors: NotificationView["actors"];
    count: number;
    source: NotificationView["source"];
    latest: NotificationView["latest"];
    read_at: Date | string | null;
    done_at: Date | string | null;
    snoozed_until: Date | string | null;
    created_at: Date | string;
    updated_at: Date | string;
  }): NotificationView => ({
    id: n.id,
    kind: n.kind,
    waiting: n.waiting,
    actors: n.actors,
    count: n.count,
    source: n.source,
    latest: n.latest,
    readAt: n.read_at ? new Date(n.read_at).toISOString() : null,
    doneAt: n.done_at ? new Date(n.done_at).toISOString() : null,
    snoozedUntil: n.snoozed_until ? new Date(n.snoozed_until).toISOString() : null,
    createdAt: new Date(n.created_at).toISOString(),
    updatedAt: new Date(n.updated_at).toISOString(),
  });
  const read = { type: "channel.read" as const, channelId, userId: actorId, lastReadAt: iso };

  if (cachesEnabled() && !("rollback" in db)) {
    const [channel, members] = await Promise.all([
      getChannelCached(db, orgId, channelId),
      getChannelMembersCached(db, orgId, channelId),
    ]);
    if (!channel || !members.some((m) => m.userId === actorId)) throw new NotFoundError("Channel not found");
    const isDm = channel.kind === "dm";
    const key = `${orgId}:${channelId}`;
    const cachedReads = isDm ? caches.channelReads.get(key) : undefined;
    // Fast path: membership and (for DMs) existing reads are already in RAM — run the lean upsert, notification update,
    // and (only when any notification changed) post-update inbox counts in one statement.
    if (!isDm || cachedReads !== undefined) {
      const [row] = rowsOf<{
        notifs: Parameters<typeof mapNotifRow>[0][];
        counts: { unread: number; waiting: number } | null;
      }>(
        await db.execute(sql`with mark as (
            insert into ${channelReads} (org_id, channel_id, user_id, last_read_at)
            values (${orgId}::uuid, ${channelId}::uuid, ${actorId}, ${iso}::timestamptz)
            on conflict (channel_id, user_id) do update set last_read_at = excluded.last_read_at
          ), notif as (
            update ${schema.notifications}
            set done_at = ${doneAtExpr}, read_at = ${readAtExpr}
            where ${notifWhere}
            returning id, kind, waiting, actors, count, source, latest, read_at, done_at, snoozed_until, created_at, updated_at
          )
          select
            coalesce((select json_agg(n) from notif n), '[]'::json) as notifs,
            case when exists (select 1 from notif) then (
              select json_build_object(
                'unread', (count(*) filter (where c.read_at is null))::int,
                'waiting', (count(*) filter (where c.waiting))::int
              )
              from (
                select read_at, waiting from ${schema.notifications}
                where ${visibleSql} and id not in (select id from notif)
                union all
                select read_at, waiting from notif
                where done_at is null and (snoozed_until is null or snoozed_until <= ${now.toISOString()}::timestamptz)
              ) c
            ) else null end as counts`),
      );
      if (isDm && cachedReads) {
        const next = new Map(cachedReads);
        next.set(actorId, iso);
        caches.channelReads.updateAndNotify(key, next);
      }
      const notifs = (row?.notifs ?? []).map(mapNotifRow);
      // Deliver `channel.read` to peers and other devices immediately alongside notification count updates.
      await Promise.all([
        isDm ? publishChannelEvent(pubsub, read) : Promise.resolve(),
        publishUserEvent(pubsub, orgId, actorId, read),
        notifs.length > 0
          ? emitReadWholeConversation({ db, pubsub }, orgId, actorId, channelId, notifs, row?.counts)
          : Promise.resolve(),
      ]);
      return;
    }
    // Cold DM cache (first read of this DM): hydrate `channel_reads`, notifications, and counts in one statement.
    const [row] = rowsOf<{
      notifs: Parameters<typeof mapNotifRow>[0][];
      reads: { userId: string; lastReadAt: string }[];
      counts: { unread: number; waiting: number } | null;
    }>(
      await db.execute(sql`with mark as (
          insert into ${channelReads} (org_id, channel_id, user_id, last_read_at)
          values (${orgId}::uuid, ${channelId}::uuid, ${actorId}, ${iso}::timestamptz)
          on conflict (channel_id, user_id) do update set last_read_at = excluded.last_read_at
          returning user_id, last_read_at
        ), notif as (
          update ${schema.notifications}
          set done_at = ${doneAtExpr}, read_at = ${readAtExpr}
          where ${notifWhere}
          returning id, kind, waiting, actors, count, source, latest, read_at, done_at, snoozed_until, created_at, updated_at
        )
        select
          coalesce((select json_agg(n) from notif n), '[]'::json) as notifs,
          coalesce((
            select json_agg(json_build_object('userId', cr.user_id, 'lastReadAt', cr.last_read_at))
            from ${channelReads} cr
            where cr.org_id = ${orgId}::uuid and cr.channel_id = ${channelId}::uuid
          ), '[]'::json) as reads,
          case when exists (select 1 from notif) then (
            select json_build_object(
              'unread', (count(*) filter (where c.read_at is null))::int,
              'waiting', (count(*) filter (where c.waiting))::int
            )
            from (
              select read_at, waiting from ${schema.notifications}
              where ${visibleSql} and id not in (select id from notif)
              union all
              select read_at, waiting from notif
              where done_at is null and (snoozed_until is null or snoozed_until <= ${now.toISOString()}::timestamptz)
            ) c
          ) else null end as counts`),
    );
    const next = new Map<string, string>();
    for (const r of row?.reads ?? []) next.set(r.userId, new Date(r.lastReadAt).toISOString());
    next.set(actorId, iso);
    caches.channelReads.updateAndNotify(key, next);
    const notifs = (row?.notifs ?? []).map(mapNotifRow);
    await Promise.all([
      publishChannelEvent(pubsub, read),
      publishUserEvent(pubsub, orgId, actorId, read),
      notifs.length > 0
        ? emitReadWholeConversation({ db, pubsub }, orgId, actorId, channelId, notifs, row?.counts)
        : Promise.resolve(),
    ]);
    return;
  }

  // Fallback (caches off or inside a transaction): single atomic statement verifying membership, upserting `channel_reads`,
  // and marking notifications read/done.
  const [row] = rowsOf<{
    kind: string;
    notifs: Parameters<typeof mapNotifRow>[0][];
  }>(
    await db.execute(sql`with member as (
        select ${channels.kind} as kind from ${channelMembers}
        join ${channels} on ${channels.id} = ${channelMembers.channelId}
        where ${channelMembers.orgId} = ${orgId} and ${channelMembers.channelId} = ${channelId}
          and ${channelMembers.userId} = ${actorId}
      ), mark as (
        insert into ${channelReads} (org_id, channel_id, user_id, last_read_at)
        select ${orgId}::uuid, ${channelId}::uuid, ${actorId}, ${iso}::timestamptz from member
        on conflict (channel_id, user_id) do update set last_read_at = excluded.last_read_at
      ), notif as (
        update ${schema.notifications}
        set done_at = ${doneAtExpr}, read_at = ${readAtExpr}
        where exists (select 1 from member) and (${notifWhere})
        returning id, kind, waiting, actors, count, source, latest, read_at, done_at, snoozed_until, created_at, updated_at
      )
      select
        m.kind,
        coalesce((select json_agg(n) from notif n), '[]'::json) as notifs
      from member m`),
  );
  if (!row) throw new NotFoundError("Channel not found");
  const notifs = (row.notifs ?? []).map(mapNotifRow);
  await Promise.all([
    row.kind === "dm" ? publishChannelEvent(pubsub, read) : Promise.resolve(),
    publishUserEvent(pubsub, orgId, actorId, read),
    notifs.length > 0
      ? emitReadWholeConversation({ db, pubsub }, orgId, actorId, channelId, notifs)
      : Promise.resolve(),
  ]);
}

/**
 * Mutes (or unmutes) a channel for me: it never looks unread to me, though a mention of me still counts. My other
 * devices hear `channel.muted`. Not a DM: its lists count every unread message, muted or not.
 */
export async function setChannelMuted(
  db: Database,
  actorId: string,
  orgId: string,
  channelId: string,
  muted: boolean,
  pubsub?: PubSub,
) {
  const [member] = await db
    .select({ id: channelMembers.id, joinedAt: channelMembers.createdAt, kind: channels.kind })
    .from(channelMembers)
    .innerJoin(channels, eq(channels.id, channelMembers.channelId))
    .where(
      and(eq(channelMembers.orgId, orgId), eq(channelMembers.channelId, channelId), eq(channelMembers.userId, actorId)),
    );
  if (!member) throw new NotFoundError("Channel not found");
  if (member.kind === "dm") throw new ValidationError("Only a channel can be muted", "channel.mute_dm");
  // Never read yet: the new row reads from my joining (listChannels' fallback), so muting marks nothing read.
  await db
    .insert(channelReads)
    .values({ orgId, channelId, userId: actorId, muted, lastReadAt: member.joinedAt })
    .onConflictDoUpdate({ target: [channelReads.channelId, channelReads.userId], set: { muted } });
  await publishUserEvent(pubsub, orgId, actorId, { type: "channel.muted", channelId, muted });
}

/**
 * Where the other people of my DM stopped reading ("Visto"). Only in a DM: a channel never shows
 * who read what. Empty for a DM with an agent (its receipts say it).
 */
export async function dmReads(
  db: Database,
  actorId: string,
  orgId: string,
  channelId: string,
): Promise<{ userId: string; lastReadAt: string }[]> {
  if (cachesEnabled() && !("rollback" in db)) {
    const [channel, members] = await Promise.all([
      getChannelCached(db, orgId, channelId),
      getChannelMembersCached(db, orgId, channelId),
    ]);
    if (!channel || !members.some((m) => m.userId === actorId)) throw new NotFoundError("Channel not found");
    if (channel.kind !== "dm") return [];
    const byUser = await caches.channelReads.getOrLoad(`${orgId}:${channelId}`, async () => {
      const rows = await db
        .select({ userId: channelReads.userId, lastReadAt: channelReads.lastReadAt })
        .from(channelReads)
        .where(and(eq(channelReads.orgId, orgId), eq(channelReads.channelId, channelId)));
      return new Map(rows.map((r) => [r.userId, r.lastReadAt.toISOString()]));
    });
    const out: { userId: string; lastReadAt: string }[] = [];
    for (const [uid, lastReadAt] of byUser) {
      if (uid !== actorId) out.push({ userId: uid, lastReadAt });
    }
    return out;
  }
  // My membership and, in a DM, the others' reads, in one statement: no member row, not mine; a member row with no
  // read joined, nobody else read it yet (or it isn't a DM).
  const rows = await db
    .select({ userId: channelReads.userId, lastReadAt: channelReads.lastReadAt })
    .from(channelMembers)
    .innerJoin(channels, eq(channels.id, channelMembers.channelId))
    .leftJoin(
      channelReads,
      and(
        eq(channels.kind, "dm"),
        eq(channelReads.orgId, orgId),
        eq(channelReads.channelId, channelMembers.channelId),
        ne(channelReads.userId, actorId),
      ),
    )
    .where(
      and(eq(channelMembers.orgId, orgId), eq(channelMembers.channelId, channelId), eq(channelMembers.userId, actorId)),
    );
  if (rows.length === 0) throw new NotFoundError("Channel not found");
  return rows.flatMap((r) =>
    r.userId !== null && r.lastReadAt !== null ? [{ userId: r.userId, lastReadAt: r.lastReadAt.toISOString() }] : [],
  );
}

/** The agents of a DM other than the author (who answers without a mention). */
export async function dmAgents(db: Database, orgId: string, channelId: string) {
  return db
    .select({ id: agents.id })
    .from(channelMembers)
    .innerJoin(agents, eq(agents.id, channelMembers.agentId))
    .innerJoin(channels, eq(channels.id, channelMembers.channelId))
    .where(
      and(
        eq(channelMembers.orgId, orgId),
        eq(channelMembers.channelId, channelId),
        eq(channels.kind, "dm"),
        isNull(agents.archivedAt),
      ),
    );
}
