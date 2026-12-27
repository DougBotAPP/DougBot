import {
  and,
  asc,
  type Database,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  lte,
  or,
  rowsOf,
  type SQL,
  schema,
  sql,
} from "@dougbot/db";
import { modelInfo } from "@dougbot/providers";
import { parseFileLink, parseMessageLink } from "@dougbot/tokens/message-links";
import { z } from "zod";
import { UUID } from "./authority";
import { decodeCursor } from "./cursor";
import { ValidationError } from "./errors";
import { machineOnline } from "./machines";
import { operatorRole } from "./operator";
import { ms, orgExists, type PageQuery, pageOf, UuidCursor } from "./operator-paging";

/**
 * Lookups of the operator API (ADR 0056): accounts, a workspace's people, channels and agents, and what a pasted
 * reference names. Who and what, never what anyone wrote, and never a credential, token or hash: every field is
 * picked by name. Nothing here writes, because a caller holding only the read token reaches all of it.
 */

const {
  organizations,
  organizationMembers,
  organizationInvitations,
  organizationJoinRequests,
  users,
  sessions,
  agents,
  channels,
  channelMembers,
  messages,
  issues,
  artifacts,
  machines,
  machineAccounts,
  providerCredentials,
  agentSkills,
  skills,
  routines,
  contextItems,
} = schema;

const asNullableDate = (v: string | Date | null) => (v ? new Date(v) : null);

/** Extracts `[lo, hi]` timestamp bounds (±5 min) from a UUIDv7 so queries on partitioned `messages` prune partitions. */
function uuidv7CreatedBounds(id: string): [Date, Date] | null {
  if (id.length !== 36 || id[14] !== "7") return null;
  const variant = id[19];
  if (variant !== "8" && variant !== "9" && variant !== "a" && variant !== "b") return null;
  const msVal = Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
  // Sanity window: 2020-01-01 to 2100-01-01 UTC.
  if (!Number.isFinite(msVal) || msVal < 1_577_836_800_000 || msVal > 4_102_444_800_000) return null;
  const marginMs = 5 * 60_000;
  return [new Date(msVal - marginMs), new Date(msVal + marginMs)];
}

/** A page of accounts ends at this key: `[createdAt (ms), id]`. An account's id is not a uuid. */
const UserCursor = z.tuple([z.iso.datetime(), z.string().min(1).max(200)]);

// ── Accounts ─────────────────────────────────────────────────────────────────

/** How many of an account's workspaces a search lists, oldest membership first; `orgCount` says how many it has. */
export const OPERATOR_USER_ORGS = 20;

export interface OperatorUserQuery extends PageQuery {
  /** The whole address; any case. */
  email?: string;
  /** Part of an address or of a name; any case, matched literally. */
  q?: string;
}

/** Accounts by their address, or by part of an address or of a name: newest first, in keyset pages. */
export async function operatorFindUsers(db: Database, query: OperatorUserQuery) {
  const after = query.cursor ? decodeCursor(query.cursor, UserCursor) : null;
  const email = query.email?.trim().toLowerCase();
  const q = query.q?.trim();
  const createdAt = ms(users.createdAt);
  const rows = await db
    .select({
      id: users.id,
      email: users.email,
      name: users.name,
      emailVerified: users.emailVerified,
      createdAt,
      blockedAt: users.blockedAt,
      blockedReason: users.blockedReason,
      deletionDueAt: users.deletionDueAt,
    })
    .from(users)
    .where(
      and(
        email ? eq(users.email, email) : undefined,
        q
          ? sql`(strpos(lower(${users.email}), lower(${q}::text)) > 0
              or strpos(lower(${users.name}), lower(${q}::text)) > 0)`
          : undefined,
        after ? sql`(${createdAt}, ${users.id}) < (${after[0]}::timestamptz, ${after[1]}::text)` : undefined,
      ),
    )
    .orderBy(desc(createdAt), desc(users.id))
    .limit(query.limit + 1);
  const page = pageOf(rows, query.limit, (u) => [u.createdAt, u.id]);
  const ids = page.items.map((u) => u.id);
  // One account can be in every workspace of the instance: each one's list is cut in the database.
  const [sessionRows, memberships] =
    ids.length === 0
      ? [[], []]
      : await Promise.all([
          db
            .select({
              userId: sessions.userId,
              last: sql<Date | null>`max(${sessions.createdAt})`.mapWith(asNullableDate),
            })
            .from(sessions)
            .where(inArray(sessions.userId, ids))
            .groupBy(sessions.userId),
          db
            .execute(sql`
              select m.user_id as "userId", m.org_id as "orgId", o.name as "name", m.total as "total",
                ${operatorRole(sql`m.org_id`, sql`m.user_id`, sql`m.role`)} as "role"
              from (
                select om.org_id, om.user_id, om.role,
                  row_number() over (partition by om.user_id order by om.created_at, om.org_id) as n,
                  count(*) over (partition by om.user_id) as total
                from ${organizationMembers} om
                where ${inArray(sql`om.user_id`, ids)}
              ) m
              join ${organizations} o on o.id = m.org_id
              where m.n <= ${OPERATOR_USER_ORGS}
              order by m.user_id, m.n`)
            .then(
              rowsOf<{
                userId: string;
                orgId: string;
                name: string;
                role: "owner" | "admin" | "member";
                total: string | number;
              }>,
            ),
        ]);
  const lastSignInByUser = new Map(sessionRows.map((s) => [s.userId, s.last]));
  const membershipsByUser = new Map<string, typeof memberships>();
  for (const m of memberships) {
    const list = membershipsByUser.get(m.userId);
    if (list) list.push(m);
    else membershipsByUser.set(m.userId, [m]);
  }
  return {
    users: page.items.map((u) => {
      const own = membershipsByUser.get(u.id) ?? [];
      return {
        ...u,
        lastSignInAt: lastSignInByUser.get(u.id) ?? null,
        orgs: own.map(({ orgId, name, role }) => ({ orgId, name, role })),
        orgCount: Number(own[0]?.total ?? 0),
      };
    }),
    next: page.next,
  };
}

// ── A workspace's people ─────────────────────────────────────────────────────

/** How many invitations and how many join requests the people's read lists, newest first. */
export const OPERATOR_MEMBER_ASKS = 200;

/**
 * A workspace's members in the order they joined, in keyset pages, with its invitations not accepted yet (expired
 * ones too) and its join requests on record, each without its link's or its claim's hash and without anyone's
 * note. Null: no such workspace.
 */
export async function operatorMembers(db: Database, orgId: string, query: PageQuery) {
  const after = query.cursor ? decodeCursor(query.cursor, UserCursor) : null;
  if (!(await orgExists(db, orgId))) return null;
  const joinedAt = ms(organizationMembers.createdAt);
  const [rows, invitations, joinRequests] = await Promise.all([
    db
      .select({
        userId: users.id,
        email: users.email,
        name: users.name,
        handle: organizationMembers.handle,
        role: operatorRole(orgId, organizationMembers.userId),
        joinedAt,
        lastSeenAt: organizationMembers.lastSeenAt,
        blockedAt: users.blockedAt,
        deletionDueAt: users.deletionDueAt,
      })
      .from(organizationMembers)
      .innerJoin(users, eq(users.id, organizationMembers.userId))
      .where(
        and(
          eq(organizationMembers.orgId, orgId),
          after
            ? sql`(${joinedAt}, ${organizationMembers.userId}) > (${after[0]}::timestamptz, ${after[1]}::text)`
            : undefined,
        ),
      )
      .orderBy(asc(joinedAt), asc(organizationMembers.userId))
      .limit(query.limit + 1),
    db
      .select({
        id: organizationInvitations.id,
        email: organizationInvitations.email,
        role: organizationInvitations.role,
        invitedByUserId: organizationInvitations.invitedByUserId,
        createdAt: organizationInvitations.createdAt,
        expiresAt: organizationInvitations.expiresAt,
      })
      .from(organizationInvitations)
      .where(and(eq(organizationInvitations.orgId, orgId), isNull(organizationInvitations.acceptedAt)))
      .orderBy(desc(organizationInvitations.createdAt), desc(organizationInvitations.id))
      .limit(OPERATOR_MEMBER_ASKS),
    db
      .select({
        id: organizationJoinRequests.id,
        email: organizationJoinRequests.email,
        name: organizationJoinRequests.name,
        userId: organizationJoinRequests.userId,
        status: organizationJoinRequests.status,
        verifiedAt: organizationJoinRequests.verifiedAt,
        createdAt: organizationJoinRequests.createdAt,
        expiresAt: organizationJoinRequests.expiresAt,
        decidedAt: organizationJoinRequests.decidedAt,
        decidedByUserId: organizationJoinRequests.decidedByUserId,
        invitationId: organizationJoinRequests.invitationId,
      })
      .from(organizationJoinRequests)
      .where(eq(organizationJoinRequests.orgId, orgId))
      .orderBy(desc(organizationJoinRequests.createdAt), desc(organizationJoinRequests.id))
      .limit(OPERATOR_MEMBER_ASKS),
  ]);
  const page = pageOf(rows, query.limit, (m) => [m.joinedAt, m.userId]);
  return { members: page.items, next: page.next, invitations, joinRequests };
}

// ── A workspace's channels ───────────────────────────────────────────────────

export const OPERATOR_CHANNEL_KINDS = ["channel", "dm", "task", "file"] as const;

/**
 * A workspace's channels, direct conversations and tasks' and live files' conversations, newest first, in keyset
 * pages: how many people and agents are in each, never what was said there. Null: no such workspace.
 */
export async function operatorChannels(
  db: Database,
  orgId: string,
  query: PageQuery & { kind?: (typeof OPERATOR_CHANNEL_KINDS)[number] },
) {
  const after = query.cursor ? decodeCursor(query.cursor, UuidCursor) : null;
  const createdAt = ms(channels.createdAt);
  const [exists, rows] = await Promise.all([
    orgExists(db, orgId),
    db
      .select({
        id: channels.id,
        name: channels.name,
        kind: channels.kind,
        visibility: channels.visibility,
        createdAt,
        archivedAt: channels.archivedAt,
        deletedAt: channels.deletedAt,
      })
      .from(channels)
      .where(
        and(
          eq(channels.orgId, orgId),
          query.kind ? eq(channels.kind, query.kind) : undefined,
          after ? sql`(${createdAt}, ${channels.id}) < (${after[0]}::timestamptz, ${after[1]}::uuid)` : undefined,
        ),
      )
      .orderBy(desc(createdAt), desc(channels.id))
      .limit(query.limit + 1),
  ]);
  if (!exists) return null;
  const page = pageOf(rows, query.limit, (c) => [c.createdAt, c.id]);
  const ids = page.items.map((c) => c.id);
  const counts =
    ids.length === 0
      ? []
      : await db
          .select({
            channelId: channelMembers.channelId,
            people: sql<number>`count(${channelMembers.userId})::int`,
            agents: sql<number>`count(${channelMembers.agentId})::int`,
          })
          .from(channelMembers)
          .where(and(eq(channelMembers.orgId, orgId), inArray(channelMembers.channelId, ids)))
          .groupBy(channelMembers.channelId);
  const countsByChannel = new Map(counts.map((c) => [c.channelId, c]));
  return {
    channels: page.items.map((c) => {
      const m = countsByChannel.get(c.id);
      return { ...c, people: Number(m?.people ?? 0), agents: Number(m?.agents ?? 0) };
    }),
    next: page.next,
  };
}

// ── A workspace's agents ─────────────────────────────────────────────────────

/** How many of an agent's channels its read lists, by name. */
export const OPERATOR_AGENT_CHANNELS = 200;

const agentColumns = {
  id: agents.id,
  orgId: agents.orgId,
  name: agents.name,
  handle: agents.handle,
  builtin: agents.builtin,
  ownerUserId: agents.ownerUserId,
  brain: agents.brain,
  model: agents.model,
  brainModel: agents.brainModel,
  credentialId: agents.credentialId,
  accountId: agents.brainAccountId,
  machineId: agents.machineId,
  approvalsLevel: agents.approvalsLevel,
  // Every agent answers the whole team (docs/adr/doug-0201-agents-answer-the-whole-team.md).
  audienceMode: sql<string>`'everyone'::text`,
  heldAt: agents.operatorHoldAt,
  holdReason: agents.operatorHoldReason,
  createdAt: ms(agents.createdAt),
  archivedAt: agents.archivedAt,
  deletedAt: agents.deletedAt,
};

const withHold = <T extends { heldAt: Date | null; holdReason: string | null }>({
  heldAt,
  holdReason,
  ...agent
}: T) => ({
  ...agent,
  hold: heldAt ? { heldAt, reason: holdReason } : null,
});

/**
 * A workspace's agents, newest first, in keyset pages: archived and deleted ones too, since their runs outlive
 * them. Null: no such workspace.
 */
export async function operatorAgents(db: Database, orgId: string, query: PageQuery) {
  const after = query.cursor ? decodeCursor(query.cursor, UuidCursor) : null;
  if (!(await orgExists(db, orgId))) return null;
  const rows = await db
    .select(agentColumns)
    .from(agents)
    .where(
      and(
        eq(agents.orgId, orgId),
        after
          ? sql`(${agentColumns.createdAt}, ${agents.id}) < (${after[0]}::timestamptz, ${after[1]}::uuid)`
          : undefined,
      ),
    )
    .orderBy(desc(agentColumns.createdAt), desc(agents.id))
    .limit(query.limit + 1);
  const page = pageOf(rows, query.limit, (a) => [a.createdAt, a.id]);
  return { agents: page.items.map(withHold), next: page.next };
}

/** An AI account as the operator reads it: how it signs in and whether it works, never its email, label or key hint. */
export const operatorAccountColumns = {
  id: machineAccounts.id,
  kind: machineAccounts.kind,
  provider: machineAccounts.provider,
  authMethod: machineAccounts.authMethod,
  plan: machineAccounts.plan,
  status: machineAccounts.status,
  statusUnknown: machineAccounts.statusUnknown,
  lastSuccessAt: machineAccounts.lastSuccessAt,
  lastFailureCause: machineAccounts.lastFailureCause,
  lastFailureAt: machineAccounts.lastFailureAt,
};

/**
 * One agent: who thinks for it and with which key or sign-in, its computer, the channels it is in, and how many
 * skills, routines and memories it has. Never its instructions nor the text of any of those. Null: no such agent.
 */
export async function operatorAgent(db: Database, agentId: string) {
  const [[row], inChannels] = await Promise.all([
    db
      .select({
        agent: { ...agentColumns, previousHandles: agents.previousHandles },
        credential: {
          id: providerCredentials.id,
          provider: providerCredentials.provider,
          revokedAt: providerCredentials.revokedAt,
        },
        account: operatorAccountColumns,
        machine: {
          id: machines.id,
          name: machines.name,
          kind: machines.kind,
          online: machines.online,
          lastSeenAt: machines.lastSeenAt,
          deletedAt: machines.deletedAt,
        },
        skillCount: sql<number>`(select count(*)::int from ${agentSkills}
          inner join ${skills} on ${skills.id} = ${agentSkills.skillId}
          where ${agentSkills.agentId} = ${agents.id} and ${agentSkills.enabled} = true and ${skills.deletedAt} is null)`,
        routineCount: sql<number>`(select count(*)::int from ${routines}
          where ${routines.agentId} = ${agents.id} and ${routines.deletedAt} is null)`,
        memoryCount: sql<number>`(select count(*)::int from ${contextItems}
          where ${contextItems.agentId} = ${agents.id} and ${contextItems.status} = 'active')`,
      })
      .from(agents)
      .leftJoin(
        providerCredentials,
        and(eq(providerCredentials.orgId, agents.orgId), eq(providerCredentials.id, agents.credentialId)),
      )
      .leftJoin(
        machineAccounts,
        and(eq(machineAccounts.orgId, agents.orgId), eq(machineAccounts.id, agents.brainAccountId)),
      )
      .leftJoin(machines, and(eq(machines.orgId, agents.orgId), eq(machines.id, agents.machineId)))
      .where(eq(agents.id, agentId)),
    db
      .select({ id: channels.id, name: channels.name, autoReply: channelMembers.autoReply })
      .from(channelMembers)
      .innerJoin(channels, and(eq(channels.orgId, channelMembers.orgId), eq(channels.id, channelMembers.channelId)))
      .where(and(eq(channelMembers.agentId, agentId), eq(channels.kind, "channel"), isNull(channels.deletedAt)))
      .orderBy(asc(channels.name))
      .limit(OPERATOR_AGENT_CHANNELS),
  ]);
  if (!row) return null;
  const { agent, credential, account, machine } = row;
  return {
    ...withHold(agent),
    provider: credential?.provider ?? modelInfo(agent.model)?.provider ?? null,
    credential: credential ?? null,
    account: account ?? null,
    machine: machine
      ? {
          id: machine.id,
          name: machine.name,
          kind: machine.kind,
          online: machineOnline(machine),
          lastSeenAt: machine.lastSeenAt,
        }
      : null,
    channels: inChannels,
    counts: {
      skills: Number(row.skillCount ?? 0),
      routines: Number(row.routineCount ?? 0),
      memories: Number(row.memoryCount ?? 0),
    },
  };
}

// ── What a reference names ───────────────────────────────────────────────────

/** How many things one reference resolves to at most. */
export const OPERATOR_RESOLVE_MAX = 20;

export const OPERATOR_REF_FORMS = [
  "message_link",
  "file_link",
  "handle",
  "channel_name",
  "task_number",
  "id",
  "id_prefix",
  "user_id",
] as const;

export const OPERATOR_MATCH_KINDS = [
  "workspace",
  "user",
  "agent",
  "channel",
  "dm",
  "task_conversation",
  "file_conversation",
  "message",
  "run",
  "task",
  "file",
  "computer",
  "ai_account",
] as const;

export interface OperatorMatch {
  kind: (typeof OPERATOR_MATCH_KINDS)[number];
  id: string;
  /** Null only for an account found by its id: it belongs to no one workspace. */
  orgId: string | null;
  name: string | null;
  handle: string | null;
  email: string | null;
  channelId: string | null;
  threadRootId: string | null;
  agentId: string | null;
  runId: string | null;
  number: number | null;
  version: number | null;
  createdAt: Date;
}

const NOTHING = {
  orgId: null,
  name: null,
  handle: null,
  email: null,
  channelId: null,
  threadRootId: null,
  agentId: null,
  runId: null,
  number: null,
  version: null,
};
const matchOf =
  (kind: OperatorMatch["kind"]) =>
  (row: Partial<OperatorMatch> & Pick<OperatorMatch, "id" | "createdAt">): OperatorMatch => ({
    ...NOTHING,
    ...row,
    kind,
  });

type Where = SQL | undefined;

const findAgents = async (db: Database, where: Where) =>
  (
    await db
      .select({
        id: agents.id,
        orgId: agents.orgId,
        name: agents.name,
        handle: agents.handle,
        createdAt: agents.createdAt,
      })
      .from(agents)
      .where(where)
      .orderBy(asc(agents.id))
      .limit(OPERATOR_RESOLVE_MAX)
  ).map(matchOf("agent"));

const findChannels = async (db: Database, where: Where) =>
  (
    await db
      .select({
        id: channels.id,
        orgId: channels.orgId,
        name: channels.name,
        kind: channels.kind,
        createdAt: channels.createdAt,
      })
      .from(channels)
      .where(where)
      .orderBy(asc(channels.id))
      .limit(OPERATOR_RESOLVE_MAX)
  ).map(({ kind, name, ...row }) =>
    // A direct conversation's name is a digest of who is in it, a task's or a file's conversation's is made up: none is
    // shown.
    kind === "dm"
      ? matchOf("dm")(row)
      : kind === "task"
        ? matchOf("task_conversation")(row)
        : kind === "file"
          ? matchOf("file_conversation")(row)
          : matchOf("channel")({ ...row, name }),
  );

const findMessages = async (db: Database, where: Where) =>
  (
    await db
      .select({
        id: messages.id,
        orgId: messages.orgId,
        channelId: messages.channelId,
        threadRootId: messages.threadId,
        agentId: messages.authorAgentId,
        runId: messages.agentRunId,
        createdAt: messages.createdAt,
      })
      .from(messages)
      .where(where)
      .orderBy(asc(messages.id))
      .limit(OPERATOR_RESOLVE_MAX)
  ).map(matchOf("message"));

const findTasks = async (db: Database, where: Where) =>
  (
    await db
      .select({
        id: issues.id,
        orgId: issues.orgId,
        channelId: issues.conversationChannelId,
        threadRootId: issues.conversationRootId,
        number: issues.number,
        createdAt: issues.createdAt,
      })
      .from(issues)
      .where(where)
      .orderBy(asc(issues.id))
      .limit(OPERATOR_RESOLVE_MAX)
  ).map(matchOf("task"));

const findFiles = async (db: Database, where: Where) =>
  (
    await db
      .select({
        id: artifacts.id,
        orgId: artifacts.orgId,
        channelId: artifacts.channelId,
        threadRootId: artifacts.threadId,
        version: artifacts.currentVersion,
        createdAt: artifacts.createdAt,
      })
      .from(artifacts)
      .where(where)
      .orderBy(asc(artifacts.id))
      .limit(OPERATOR_RESOLVE_MAX)
  ).map(matchOf("file"));

/** Everything whose id is in `lo`..`hi` (one id, or the ids starting alike), in `orgId` when given. */
async function findById(db: Database, lo: string, hi: string, orgId: string | undefined): Promise<OperatorMatch[]> {
  const exact = lo === hi;
  const idPred = (col: SQL) => (exact ? sql`${col} = ${lo}::uuid` : sql`${col} between ${lo}::uuid and ${hi}::uuid`);
  const scope = (col: SQL, orgCol: SQL) => (orgId ? sql`${idPred(col)} and ${orgCol} = ${orgId}::uuid` : idPred(col));
  const msgBounds = exact ? uuidv7CreatedBounds(lo) : null;
  const msgScope = msgBounds
    ? sql`${scope(sql`id`, sql`org_id`)} and created_at >= ${msgBounds[0].toISOString()}::timestamptz and created_at <= ${msgBounds[1].toISOString()}::timestamptz`
    : scope(sql`id`, sql`org_id`);

  const branches: SQL[] = [];
  if (exact && (!orgId || orgId === lo)) {
    branches.push(sql`(
      select 0 as ord, 'workspace'::text as kind, id, id as org_id, name,
        null::text as handle, null::uuid as channel_id, null::uuid as thread_root_id,
        null::uuid as agent_id, null::uuid as run_id, null::int as number, null::int as version, created_at
      from organizations where id = ${lo}::uuid
    )`);
  }
  branches.push(
    sql`(
      select 1 as ord, 'agent'::text as kind, id, org_id, name, handle,
        null::uuid as channel_id, null::uuid as thread_root_id,
        null::uuid as agent_id, null::uuid as run_id, null::int as number, null::int as version, created_at
      from agents where ${scope(sql`id`, sql`org_id`)} order by id asc limit ${OPERATOR_RESOLVE_MAX}
    )`,
    sql`(
      select 2 as ord,
        case kind::text
          when 'dm' then 'dm'
          when 'task' then 'task_conversation'
          when 'file' then 'file_conversation'
          else 'channel'
        end as kind,
        id, org_id,
        case when kind = 'channel' then name else null end as name,
        null::text as handle, null::uuid as channel_id, null::uuid as thread_root_id,
        null::uuid as agent_id, null::uuid as run_id, null::int as number, null::int as version, created_at
      from channels where ${scope(sql`id`, sql`org_id`)} order by id asc limit ${OPERATOR_RESOLVE_MAX}
    )`,
    sql`(
      select 3 as ord, 'message'::text as kind, id, org_id, null::text as name, null::text as handle,
        channel_id, thread_id as thread_root_id, author_agent_id as agent_id, agent_run_id as run_id,
        null::int as number, null::int as version, created_at
      from messages where ${msgScope} order by id asc limit ${OPERATOR_RESOLVE_MAX}
    )`,
    sql`(
      select 4 as ord, 'run'::text as kind, id, org_id, null::text as name, null::text as handle,
        channel_id, thread_root_id, agent_id, null::uuid as run_id,
        null::int as number, null::int as version, created_at
      from agent_runs where ${scope(sql`id`, sql`org_id`)} order by id asc limit ${OPERATOR_RESOLVE_MAX}
    )`,
    sql`(
      select 5 as ord, 'task'::text as kind, id, org_id, null::text as name, null::text as handle,
        conversation_channel_id as channel_id, conversation_root_id as thread_root_id,
        null::uuid as agent_id, null::uuid as run_id, number, null::int as version, created_at
      from issues where ${scope(sql`id`, sql`org_id`)} order by id asc limit ${OPERATOR_RESOLVE_MAX}
    )`,
    sql`(
      select 6 as ord, 'file'::text as kind, id, org_id, null::text as name, null::text as handle,
        channel_id, thread_id as thread_root_id, null::uuid as agent_id, null::uuid as run_id,
        null::int as number, current_version as version, created_at
      from artifacts where ${scope(sql`id`, sql`org_id`)} order by id asc limit ${OPERATOR_RESOLVE_MAX}
    )`,
    sql`(
      select 7 as ord, 'computer'::text as kind, id, org_id, name, null::text as handle,
        null::uuid as channel_id, null::uuid as thread_root_id,
        null::uuid as agent_id, null::uuid as run_id, null::int as number, null::int as version, created_at
      from machines where ${scope(sql`id`, sql`org_id`)} order by id asc limit ${OPERATOR_RESOLVE_MAX}
    )`,
    sql`(
      select 8 as ord, 'ai_account'::text as kind, id, org_id, null::text as name, null::text as handle,
        null::uuid as channel_id, null::uuid as thread_root_id,
        null::uuid as agent_id, null::uuid as run_id, null::int as number, null::int as version, created_at
      from machine_accounts where ${scope(sql`id`, sql`org_id`)} order by id asc limit ${OPERATOR_RESOLVE_MAX}
    )`,
  );

  const rows = rowsOf<{
    kind: OperatorMatch["kind"];
    id: string;
    org_id: string | null;
    name: string | null;
    handle: string | null;
    channel_id: string | null;
    thread_root_id: string | null;
    agent_id: string | null;
    run_id: string | null;
    number: number | null;
    version: number | null;
    created_at: string | Date;
  }>(
    await db.execute(
      sql`select * from (${sql.join(branches, sql` union all `)}) found order by ord asc, id asc limit ${OPERATOR_RESOLVE_MAX}`,
    ),
  );

  return rows.map((r) => ({
    ...NOTHING,
    kind: r.kind,
    id: r.id,
    orgId: r.org_id,
    name: r.name,
    handle: r.handle,
    channelId: r.channel_id,
    threadRootId: r.thread_root_id,
    agentId: r.agent_id,
    runId: r.run_id,
    number: r.number === null ? null : Number(r.number),
    version: r.version === null ? null : Number(r.version),
    createdAt: new Date(r.created_at),
  }));
}

async function matchesOf(
  db: Database,
  ref: string,
  orgId: string | undefined,
): Promise<{ form: (typeof OPERATOR_REF_FORMS)[number]; matches: OperatorMatch[] }> {
  const inOrg = () => {
    if (!orgId)
      throw new ValidationError("orgId is required for a handle, a channel, a task's number or part of an id");
    return orgId;
  };
  // A link is read whatever its address: its ids are looked up here, where another server's name nothing.
  const path = ref.replace(/^https?:\/\/[^/?#]+/i, "");
  const message = parseMessageLink(path);
  if (message) {
    const here = !orgId || orgId === message.orgId;
    const bounds = uuidv7CreatedBounds(message.messageId.toLowerCase());
    const where = and(
      eq(messages.orgId, message.orgId),
      eq(messages.id, message.messageId),
      bounds ? gte(messages.createdAt, bounds[0]) : undefined,
      bounds ? lte(messages.createdAt, bounds[1]) : undefined,
    );
    return { form: "message_link", matches: here ? await findMessages(db, where) : [] };
  }
  const file = parseFileLink(path);
  if (file) {
    const here = !orgId || orgId === file.orgId;
    const found = here
      ? await findFiles(db, and(eq(artifacts.orgId, file.orgId), eq(artifacts.id, file.artifactId)))
      : [];
    return { form: "file_link", matches: found.map((f) => ({ ...f, version: file.version ?? f.version })) };
  }
  if (/^@[\w-]{1,64}$/.test(ref)) {
    const org = inOrg();
    const handle = ref.slice(1).toLowerCase();
    const [named, people] = await Promise.all([
      findAgents(
        db,
        and(eq(agents.orgId, org), or(eq(agents.handle, handle), sql`${handle} = any(${agents.previousHandles})`)),
      ),
      db
        .select({
          id: users.id,
          orgId: organizationMembers.orgId,
          name: users.name,
          handle: organizationMembers.handle,
          email: users.email,
          createdAt: users.createdAt,
        })
        .from(organizationMembers)
        .innerJoin(users, eq(users.id, organizationMembers.userId))
        .where(and(eq(organizationMembers.orgId, org), eq(organizationMembers.handle, handle)))
        .limit(OPERATOR_RESOLVE_MAX),
    ]);
    return { form: "handle", matches: [...named, ...people.map(matchOf("user"))] };
  }
  // Eight digits are read as the start of an id below: no workspace has that many tasks.
  if (/^(#\d{1,9}|\d{1,7})$/.test(ref)) {
    const org = inOrg();
    const number = Number(ref.replace("#", ""));
    const [tasks, named] = await Promise.all([
      findTasks(db, and(eq(issues.orgId, org), eq(issues.number, number))),
      ref.startsWith("#")
        ? findChannels(db, and(eq(channels.orgId, org), eq(channels.kind, "channel"), eq(channels.name, ref.slice(1))))
        : [],
    ]);
    return { form: "task_number", matches: [...tasks, ...named] };
  }
  if (/^#[\w-]{1,80}$/.test(ref)) {
    const name = ref.slice(1).toLowerCase();
    const where = and(eq(channels.orgId, inOrg()), eq(channels.kind, "channel"), eq(channels.name, name));
    return { form: "channel_name", matches: await findChannels(db, where) };
  }
  if (UUID.test(ref)) {
    const id = ref.toLowerCase();
    return { form: "id", matches: await findById(db, id, id, orgId) };
  }
  if (/^[0-9a-f]{8}$/i.test(ref)) {
    const start = ref.toLowerCase();
    const matches = await findById(
      db,
      `${start}-0000-0000-0000-000000000000`,
      `${start}-ffff-ffff-ffff-ffffffffffff`,
      inOrg(),
    );
    return { form: "id_prefix", matches };
  }
  if (/^[\w-]{1,200}$/.test(ref)) {
    const found = await db
      .select({ id: users.id, name: users.name, email: users.email, createdAt: users.createdAt })
      .from(users)
      .where(eq(users.id, ref));
    return { form: "user_id", matches: found.map(matchOf("user")) };
  }
  throw new ValidationError(
    "ref is none of: a message's or a file's link, an @handle, a #channel, a task's number, an id or the first 8 characters of one, an account's id",
  );
}

/**
 * What a reference names and where it lives: its kind and its ids, with the names an operator tells things apart
 * by, never a task's or a file's title. `form` says how the reference was read, so an empty answer means nothing
 * by that handle, number or id, not a reference misread.
 */
export async function operatorResolve(db: Database, input: { ref: string; orgId?: string }) {
  const { form, matches } = await matchesOf(db, input.ref.trim(), input.orgId);
  return { form, matches: matches.slice(0, OPERATOR_RESOLVE_MAX) };
}
