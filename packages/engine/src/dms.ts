import type { PubSub } from "@dougbot/adapters";
import {
  and,
  type Database,
  type Executor,
  eq,
  inArray,
  isNull,
  LEGACY_DM_KEY,
  or,
  rowsOf,
  type SQL,
  schema,
  sql,
  type Transaction,
} from "@dougbot/db";
import { cutWhole } from "@dougbot/ui/clip";
import type { Agent } from "./agents";
import { canTalkTo, managesAgent, speakerOf, talkError } from "./audience";
import { UUID } from "./authority";
import { blockedBetween } from "./block-checks";
import { caches, cachesEnabled } from "./cache";
import { lastMessageSql, unreadCountSql } from "./conversation-list";
import { sha256 } from "./crypto";
import { ForbiddenError, NotFoundError, ValidationError } from "./errors";
import { publishChannelEvent, publishUserEvent } from "./events";
import { addToGroup } from "./groups";
import {
  type PreviewMediaKind,
  type PreviewMeta,
  previewMediaKind,
  previewMeta,
  readableBody,
} from "./message-preview";
import {
  emitReadWholeConversation,
  markedEventsSql,
  markedInboxSql,
  type ReadEvent,
  readWholeConversationSql,
} from "./notifications";
import { getMembership, requirePermission } from "./organizations";
import { readMark } from "./read-mark";
import { mainTimelineSql } from "./run-scope";
import { accountInUse, closedRefusal, workspaceReaderSql } from "./standing";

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
// User IDs are opaque and case-sensitive. Only the two UUIDs in this address
// have alternate spellings. Older servers could store the original spelling.
const agentKey = (userId: string, agentId: string, surface?: DmSurface, tabId?: string) =>
  `a:${agentId}|u:${userId}${surface ? `|x:${surface}` : ""}${tabId ? TAB_PART + tabId : ""}`;
export const CHROME_DM_PART = "x:chrome";

/** True for the key of a person's conversation with an agent in the browser extension. */
export const isChromeDmKey = (dmKey: string | null | undefined) => (dmKey ?? "").split("|").includes(CHROME_DM_PART);

const keyOf = (participants: string[]) => [...new Set(participants)].sort().join("|");

/** The people a DM's key names (`u:` participants), none in a DM between agents. */
export const dmPeople = (dmKey: string | null) =>
  (dmKey ?? "").split("|").flatMap((p) => (p.startsWith("u:") ? [p.slice(2)] : []));

// Opening one DM readmits whoever is still here. Rejoining a workspace requires
// every named person to be present. Count distinct ids so a repeated token fails closed.
async function readmit(db: Executor, orgId: string, scope: { channelId: string } | { userId: string }) {
  const rejoining = "userId" in scope;
  const target = rejoining
    ? sql`${`u:${scope.userId}`} = any(string_to_array(c.dm_key,'|'))`
    : sql`c.id = ${scope.channelId}::uuid`;
  const added = rowsOf<{ channel_id: string }>(
    await db.execute(sql`
      insert into ${channelMembers} (org_id,channel_id,user_id)
      select c.org_id, c.id, unnest(array_remove(array_agg(users.id),null))
      from ${channels} c cross join lateral unnest(string_to_array(c.dm_key,'|')) as tokens(part)
      left join ${organizationMembers} m on m.org_id=c.org_id and m.user_id=substr(part,3)
      left join ${users} on users.id=m.user_id and ${accountInUse}
      where c.org_id=${orgId}::uuid and c.kind='dm' and c.deleted_at is null and ${target} and starts_with(part,'u:')
      group by c.id
      ${rejoining ? sql`having count(distinct users.id)=count(*)` : sql``}
      on conflict do nothing returning channel_id`),
  );
  for (const id of new Set(added.map((r) => r.channel_id))) caches.channelMembers.delete(`${orgId}:${id}`);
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

// Only the leading agent UUID is case insensitive. The same expression groups
// tabs in both directories without folding the user ID or the surface.
const foldAgent = (key: SQL) =>
  sql`(case when starts_with(${key},'a:') then lower(left(${key},38)) || substr(${key},39) else ${key} end)`;

// Prefer the exact historical address if two conversations already exist.
async function findPersonDm(db: Executor, orgId: string, key: string, original?: string, tabId?: string) {
  if (!original) return findDm(db, orgId, key);
  const folded = foldAgent(sql`${channels.dmKey}`);
  const legacy = tabId && UUID.test(tabId) ? sql`left(${folded},-36) || lower(right(${folded},36))` : folded;
  const rows = await db
    .select()
    .from(channels)
    .where(
      and(
        eq(channels.orgId, orgId),
        or(inArray(channels.dmKey, [original, key]), and(sql.raw(LEGACY_DM_KEY), sql`${legacy} = ${key}`)),
      ),
    )
    .orderBy(channels.createdAt, channels.id);
  return rows.find((row) => row.dmKey === original) ?? rows.find((row) => row.dmKey === key) ?? rows[0];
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
    if (found.deletedAt) throw new NotFoundError("Channel not found");
    if (dmPeople(dmKey).length) await readmit(db, orgId, { channelId: found.id });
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
      if (dmPeople(dmKey).length) await readmit(tx, orgId, { channelId: found.id });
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
  if (seen.length) caches.channelReads.delete(`${orgId}:${dm.id}`);
  return seen.length > 0;
}

/**
 * Someone joining the workspace again goes back into their old DMs whose other people are all still in it, so a
 * colleague writing in the old DM from the sidebar reaches them without anyone opening it anew.
 */
export function restoreDms(db: Executor, orgId: string, userId: string) {
  return readmit(db, orgId, { userId });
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
  orgId = orgId.toLowerCase();
  const membership = await requirePermission(db, actorId, orgId, "post");
  let dmKey: string;
  let original: string | undefined;
  let blockedAgent: Agent | null = null;
  if ("userId" in target) {
    if (target.userId === actorId) throw new ValidationError("Pick someone else");
    if (!(await getMembership(db, target.userId, orgId)))
      throw new NotFoundError("That person is not in this organization");
    dmKey = peopleDmKey(actorId, target.userId);
  } else {
    const [agent] = await db
      .select()
      .from(agents)
      .where(and(eq(agents.id, target.agentId), eq(agents.orgId, orgId), isNull(agents.archivedAt)));
    if (!agent) throw new NotFoundError("Agent not found");
    // Only someone whose roles talk to no agent is kept out, and who manages the agent opens it anyway.
    if (!canTalkTo(agent, actorId, speakerOf(membership)) && !managesAgent(agent, actorId, membership))
      blockedAgent = agent;
    original = agentKey(actorId, target.agentId, options.surface, options.tabId);
    target = { agentId: agent.id };
    dmKey = agentKey(
      actorId,
      agent.id,
      options.surface,
      options.tabId && UUID.test(options.tabId) ? options.tabId.toLowerCase() : options.tabId,
    );
  }
  const found = await findPersonDm(db, orgId, dmKey, original, options.tabId);
  // Being deleted, the workspace opens the DMs it has as they are, bringing nobody back, and starts none (ADR 0088 §7).
  const closed = closedRefusal(membership.standing);
  if (closed) {
    if (found?.deletedAt) throw new NotFoundError("Channel not found");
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
  orgId = orgId.toLowerCase();
  const original = agentKey(userId, agentId);
  agentId = agentId.toLowerCase();
  const dmKey = agentKey(userId, agentId);
  const { channel, created } = await ensureDm(
    db,
    orgId,
    dmKey,
    [{ userId }, { agentId }],
    await findPersonDm(db, orgId, dmKey, original),
  );
  if (created) caches.scopes.deletePrefix(`${orgId}:${agentId}:visible`);
  return channel;
}

/** The DM key of a conversation between two people. */
export const peopleDmKey = (a: string, b: string) => keyOf([`u:${a}`, `u:${b}`]);

/** The DM key of a conversation between a person and an agent. */
export const personAgentDmKey = (userId: string, agentId: string) => agentKey(userId, agentId.toLowerCase());

/** The same sorted pair when the agent id comes from a query. */
export const personAgentDmKeySql = (userId: string, agentId: SQL) => sql`'a:' || ${agentId}::text || ${`|u:${userId}`}`;

export const isPersonAgentDmKey = (dmKey: string | null | undefined, userId: string, agentId: string) => {
  const base = dmKey?.split(TAB_PART)[0]?.replace(/^a:[^|]+/, (id) => id.toLowerCase());
  agentId = agentId.toLowerCase();
  return (
    base === agentKey(userId, agentId) || DM_SURFACES.some((surface) => base === agentKey(userId, agentId, surface))
  );
};

/** The tab directory never changes which tab is in front. Include the original DM for its first title. */
export async function dmTabs(db: Database, userId: string, orgId: string, agentId: string, surface?: DmSurface) {
  await requirePermission(db, userId, orgId, "read");
  const base = agentKey(userId, agentId.toLowerCase(), surface);
  const key = foldAgent(sql`c.dm_key`);
  const rows = await db.execute(sql`
    select c.id, c.created_at as "startedAt", n.title as name, left(m.body, 80) as title, m.id is not null as used,
      (select max(l.created_at) from messages l where l.org_id=c.org_id and l.channel_id=c.id and l.deleted_at is null) as "lastAt"
    from channels c join channel_members cm on cm.org_id=c.org_id and cm.channel_id=c.id and cm.user_id=${userId}
    left join conversation_session_names n on n.org_id=c.org_id and n.channel_id=c.id and n.tab='first'
    left join lateral (select id, body from messages where org_id=c.org_id and channel_id=c.id
      and ${mainTimelineSql()} and deleted_at is null and author_type='person' order by created_at,id limit 1) m on true
    where c.org_id=${orgId}::uuid and c.kind='dm' and c.archived_at is null and c.deleted_at is null
      and (${key}=${base} or starts_with(${key},${base + TAB_PART}))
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

export async function cachedChannelKind(db: Executor, orgId: string, channelId: string) {
  if (cachesEnabled(db)) {
    const cached = caches.channels.get(`${orgId}:${channelId}`) as
      | { kind: "channel" | "dm" | "file"; dmKey: string | null }
      | null
      | undefined;
    if (cached !== undefined) return cached;
  }
  const [channel] = await db
    .select({ kind: channels.kind, dmKey: channels.dmKey })
    .from(channels)
    .where(and(eq(channels.orgId, orgId), eq(channels.id, channelId)));
  return channel ?? null;
}

/** isAgentOnlyDm for SQL columns or expressions. */
export function agentsOnlySql(kind: SQL, dmKey: SQL) {
  return sql<boolean>`(${kind} = 'dm' and ${dmKey} is not null and ${dmKey} not like '%u:%')`;
}

export function agentsOnlyIn(alias: string) {
  return agentsOnlySql(sql.raw(`${alias}.kind`), sql.raw(`${alias}.dm_key`));
}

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
export const lastDmMessageSql = (orgId: SQL, channelId: SQL) => lastMessageSql(orgId, channelId, "dm");

type DmListRow = {
  id: string;
  key: string;
  opened: Date | string;
  seen: Date | string | null;
  user_id: string | null;
  agent_id: string | null;
  name: string | null;
  handle: string | null;
  last_id: string | null;
  body: string | null;
  meta: Record<string, unknown> | string | null;
  posted: Date | string | null;
  author_type: string | null;
  unread: number;
};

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
  const key = sql`coalesce(c.dm_key, '')`;
  const here = surface
    ? sql`(${key} like ${`%|x:${surface}`} or ${key} not like '%a:%')`
    : sql`(${key} not like '%|x:%' or c.id in (
        select t.id from (
          select b.id, row_number() over (partition by split_part(${foldAgent(sql`b.dm_key`)}, ${TAB_PART}, 1) order by b.created_at desc, b.id) as n
          from channels b join channel_members m on m.channel_id = b.id and m.user_id = ${actorId}
          where b.org_id = ${orgId}::uuid and b.kind = 'dm' and b.archived_at is null and b.deleted_at is null
            and b.dm_key like ${`%${TAB_PART}%`} and b.dm_key not like ${`%|${CHROME_DM_PART}|%`}
        ) t where t.n <= ${LISTED_TABS}))`;
  // A direct lookup includes the requested conversation and its listed tabs.
  const scope = only
    ? sql`(c.id=${only}::uuid or
    (starts_with(${foldAgent(key)}, (select ${foldAgent(sql`o.dm_key`)} from channels o where o.org_id=${orgId}::uuid and o.id=${only}::uuid) || ${TAB_PART}) and ${here}))`
    : here;
  const rows = rowsOf<DmListRow>(
    await db.execute(sql`
    select c.id, ${foldAgent(key)} as key, c.created_at as opened, cr.last_read_at as seen,
      peer.user_id, peer.agent_id, peer.name, peer.handle,
      lm.id as last_id, lm.body, lm.meta, lm.created_at as posted, lm.author_type,
      ${unreadCountSql(orgId, actorId, "dm")} as unread
    from ${channels} c
    join ${channelMembers} cm on cm.org_id=c.org_id and cm.channel_id=c.id and cm.user_id=${actorId}
    join lateral (
      select m.user_id, m.agent_id, coalesce(a.name,p.name) as name, a.handle
      from ${channelMembers} m
      left join ${users} p on p.id=m.user_id
      left join ${agents} a on a.org_id=m.org_id and a.id=m.agent_id
      where m.org_id=c.org_id and m.channel_id=c.id and m.id<>cm.id limit 1
    ) peer on true
    left join ${channelReads} cr on cr.channel_id=c.id and cr.user_id=${actorId}
    left join lateral (${lastDmMessageSql(sql`${orgId}::uuid`, sql`c.id`)}) lm on true
    where c.org_id=${orgId}::uuid and c.kind='dm' and c.archived_at is null and c.deleted_at is null and ${scope}
      and (lm.id is not null or peer.agent_id is not null or c.created_by_user_id=${actorId} or cr.user_id is not null)
    order by coalesce(lm.created_at,c.created_at) desc,c.id`),
  ).map((r) => {
    const meta = typeof r.meta === "string" ? (JSON.parse(r.meta) as Record<string, unknown>) : r.meta;
    return {
      channelId: r.id,
      dmKey: r.key,
      with: r.agent_id
        ? { type: "agent" as const, id: r.agent_id, name: r.name ?? "", handle: r.handle }
        : { type: "person" as const, id: r.user_id ?? "", name: r.name ?? "", handle: null },
      lastMessage:
        r.last_id && r.posted && r.author_type
          ? {
              id: r.last_id,
              body: cutWhole(readableBody(r.body ?? "", meta), 200),
              meta: previewMeta(meta),
              mediaKind: previewMediaKind(r.body, meta),
              createdAt: new Date(r.posted),
              authorType: r.author_type,
            }
          : null,
      unread: r.unread,
      lastReadAt: r.seen ? new Date(r.seen) : null,
      everRead: r.seen !== null,
      openedAt: new Date(r.opened),
    };
  });
  const plain = ({ dmKey: _k, ...dm }: (typeof rows)[number]): DmSummary => dm;
  if (surface) return rows.map(plain);
  const asked = only ? rows.find((row) => row.channelId === only.toLowerCase()) : undefined;
  if (only && (!asked || asked.dmKey.includes(TAB_PART))) return asked ? [plain(asked)] : [];
  const tabsOf = new Map<string, DmTabSummary[]>();
  for (const row of rows) {
    const [base = "", tab] = row.dmKey.split(TAB_PART);
    if (tab === undefined) continue;
    const { with: _w, ...rest } = plain(row);
    addToGroup(tabsOf, base, rest);
  }
  return rows
    .filter((row) => (only ? row === asked : !row.dmKey.includes(TAB_PART)))
    .map((row) => (row.with.type === "agent" ? { ...plain(row), tabs: tabsOf.get(row.dmKey) ?? [] } : plain(row)));
}

// A deleted channel retains its members until the purge runs. Authorize the write in its own snapshot.
const readMember = (orgId: string | SQL, channelId: string | SQL, actorId: string | SQL) => sql`
  select c.kind, c.org_id, c.id, m.user_id, m.created_at from ${channelMembers} m
  join ${channels} c on c.id = m.channel_id
  where m.org_id = ${orgId} and m.channel_id = ${channelId} and m.user_id = ${actorId}
    and c.deleted_at is null and c.archived_at is null and ${workspaceReaderSql(orgId, actorId)}`;

// Viewer IDs and marks are independent: a former participant may still have a stored read.
type ReceiptRows = { viewers: string[] | null; marks: [string, string][] | null };
const receiptViewers = sql`(select json_agg(v.user_id) from ${channelMembers} v
   where v.org_id = c.org_id and v.channel_id = c.id and v.user_id is not null)`;
// A mark on a regular channel never needs to enumerate the channel's members.
const receiptFields = (writing: boolean) => sql`
  ${writing ? sql`case when c.kind = 'dm' then ${receiptViewers} end` : receiptViewers} as viewers,
  case when c.kind = 'dm' then (select json_agg(json_build_array(r.user_id, r.last_read_at))
    from ${channelReads} r where r.org_id = c.org_id and r.channel_id = c.id) end as marks`;

function receiptPage(row?: ReceiptRows) {
  const byUser = new Map<string, string>();
  for (const [user, at] of row?.marks ?? []) byUser.set(user, new Date(at).toISOString());
  return { viewers: new Set(row?.viewers), byUser };
}

const channelMark = (cold: boolean, canonical = true) =>
  readMark("mark_channel_read", ({ orgId, actorId, id: channelId, at, now }, events) => {
    const change = readWholeConversationSql(orgId, actorId, channelId, at, now, canonical);
    return sql`with member as (${readMember(orgId, channelId, actorId)}), mark as (
        insert into ${channelReads} (org_id, channel_id, user_id, last_read_at)
        select org_id, id, user_id, ${at} from member
        on conflict (channel_id, user_id) do update
          set last_read_at = greatest(channel_reads.last_read_at, excluded.last_read_at)
        returning last_read_at
      ), ${markedInboxSql(channelId, change, events)}
      select c.kind, mark.last_read_at
        ${markedEventsSql(events)}
        ${cold ? sql`, ${receiptFields(true)}` : sql``}
      from member c cross join mark`;
  });
const markOnly = channelMark(false);
const markWithReceipts = channelMark(true);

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
  // JSON notification references and pubsub topics use the canonical database UUID.
  orgId = orgId.toLowerCase();
  channelId = channelId.toLowerCase();
  const now = new Date();
  const key = `${orgId}:${channelId}`;
  const cache = caches.channelReads;
  const shared = cachesEnabled(db);
  const page = shared ? cache.get(key) : undefined;
  // Retire a stale page before fetching its replacement. Otherwise a peer
  // could write into that page while our older snapshot is in flight.
  const missing = !page?.viewers.has(actorId);
  if (page && missing) cache.apply("delete", key);
  const cold = shared && missing && (caches.channels.get(key) as { kind?: string } | undefined)?.kind !== "channel";
  const token = cold ? cache.reserve(key) : undefined;
  // Legacy callers may supply a UUID spelling with a different prefix length.
  const mark = UUID.test(channelId) ? (cold ? markWithReceipts : markOnly) : channelMark(cold, false);
  // Check membership in the same statement as both writes, even when a prior read warmed the cache.
  const [row] = rowsOf<
    {
      kind: string;
      last_read_at: Date | string;
      notifs?: ReadEvent[] | null;
    } & ReceiptRows
  >(await mark(db, !!pubsub, { orgId, actorId, id: channelId, at, now }));
  if (!row) {
    // A missed removal may still authorize both the latest page and its receipts.
    if (shared) caches.channelMembers.delete(key);
    throw new NotFoundError("Channel not found");
  }
  const isDm = row.kind === "dm";
  let lastReadAt = new Date(row.last_read_at).toISOString();
  if (isDm && cachesEnabled()) {
    // The SELECT sees the pre-upsert snapshot. Overlay RETURNING, even on first insert.
    if (token && cache.canSeed(key, token)) cache.set(key, receiptPage(row), +now);
    const current = shared ? cache.get(key) : undefined;
    if (!current) cache.delete(key);
    else {
      const known = current.byUser.get(actorId);
      if (known && known > lastReadAt) lastReadAt = known;
      current.byUser.set(actorId, lastReadAt);
      cache.onInvalidate?.("delete", key);
    }
  }
  if (!pubsub) return;
  const read = { type: "channel.read" as const, channelId, userId: actorId, lastReadAt };
  await Promise.all([
    isDm ? publishChannelEvent(pubsub, read) : Promise.resolve(),
    publishUserEvent(pubsub, orgId, actorId, read),
    row.notifs && emitReadWholeConversation({ db, pubsub }, orgId, actorId, channelId, row.notifs),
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
  orgId = orgId.toLowerCase();
  channelId = channelId.toLowerCase();
  // On first mute the join time is the same fallback listChannels uses. Never advance an existing mark.
  const [member] = rowsOf<{ kind: string }>(
    await db.execute(sql`with member as (${readMember(orgId, channelId, actorId)}), changed as (
      insert into ${channelReads} (org_id, channel_id, user_id, last_read_at, muted)
      select org_id, id, user_id, created_at, ${muted} from member where kind <> 'dm'
      on conflict (channel_id, user_id) do update set muted = excluded.muted
    ) select kind from member`),
  );
  if (!member) throw new NotFoundError("Channel not found");
  if (member.kind === "dm") throw new ValidationError("Only a channel can be muted", "channel.mute_dm");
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
  const load = async () => {
    const [row] = rowsOf<ReceiptRows>(
      await db.execute(
        sql`select ${receiptFields(false)} from ${channels} c where c.org_id = ${orgId} and c.id = ${channelId} and c.deleted_at is null`,
      ),
    );
    return receiptPage(row);
  };
  const key = `${orgId}:${channelId}`;
  const cache = caches.channelReads;
  const page = cachesEnabled(db) ? (cache.get(key) ?? (await cache.getOrLoad(key, load))) : await load();
  if (!page.viewers.has(actorId)) throw new NotFoundError("Channel not found");
  const out: { userId: string; lastReadAt: string }[] = [];
  for (const [userId, lastReadAt] of page.byUser) if (userId !== actorId) out.push({ userId, lastReadAt });
  return out;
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
