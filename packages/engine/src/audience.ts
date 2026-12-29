import type { PubSub } from "@dougbot/adapters";
import { and, type Database, type Executor, eq, inArray, isNull, type SQL, schema, sql } from "@dougbot/db";
import { type Agent, getAgent } from "./agents";
import { recordAudit } from "./audit";
import { actingFor } from "./audit-chain";
import { isComputerBrain } from "./brains/types";
import { caches } from "./cache";
import { ForbiddenError, NotFoundError, ValidationError } from "./errors";
import { publishUserEvent } from "./events";
import { can, getMembership, type Membership, requirePermission } from "./organizations";
import { enqueue } from "./outbox";
import { channelMaySql, maySql } from "./permissions";
import { dropForeignMailGrants, type ForeignMailbox, foreignMailboxes } from "./tools/scopes";

const { agents, organizationMembers, orgRoles } = schema;

/** Who could talk to an agent, as `agents.audience_*` keeps it (docs/adr/doug-0201-agents-answer-the-whole-team.md). */
export const AUDIENCE_MODES = ["everyone", "people", "owner"] as const;
export type AudienceMode = (typeof AUDIENCE_MODES)[number];

/** Who talks to an agent, as the apps read it: the whole team, always. Older apps still draw (and send) the rest. */
export const OPEN_AUDIENCE = { mode: "everyone" as const, userIds: [], roleIds: [], consultable: true };

type AudienceFields = Pick<Agent, "audienceMode" | "audienceUserIds" | "audienceRoleIds" | "ownerUserId">;

/**
 * Whether the agent's stored audience takes this person. It decides nothing about talking to it (`canTalkTo`): it only
 * keeps what was private before everyone could (docs/adr/doug-0201-agents-answer-the-whole-team.md), an agent's inner
 * workings (`seesAgentDetails`, `keysReach`) and the personal mailboxes its owner gave it (`personalUseCheck`).
 */
export const keptFor = (a: AudienceFields, userId: string, roleIds: readonly string[]) =>
  a.ownerUserId === userId ||
  a.audienceMode === "everyone" ||
  (a.audienceMode === "people" &&
    (a.audienceUserIds.includes(userId) || a.audienceRoleIds.some((id) => roleIds.includes(id))));

/**
 * What a save of who edits the agent reads of it (never its instructions), when `actorId` may make it
 * (`ownsOrManagesAgent`). `checked`: the caller already decided that against the agent as it was (`editAgent`,
 * `createAgent`).
 */
async function editorsEditable(
  db: Database,
  actorId: string,
  orgId: string,
  agentId: string,
  checked = false,
): Promise<Agent> {
  const membership = checked ? null : await requirePermission(db, actorId, orgId, "read");
  const [agent] = await db
    .select()
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.orgId, orgId), isNull(agents.deletedAt)));
  if (!agent || agent.archivedAt) throw new NotFoundError("Agent not found");
  if (!checked && !ownsOrManagesAgent(agent, actorId, membership)) {
    throw new ForbiddenError("Only the agent's owner or an admin can change who edits it");
  }
  return agent;
}

/** The agents `added` roles newly let into (`keptFor`): their audience lists one, and `rolesBefore` didn't. */
async function agentsOpenedBy(
  db: Executor,
  orgId: string,
  userId: string,
  rolesBefore: readonly string[],
  added: readonly string[],
) {
  if (added.length === 0) return [];
  const rows = await db
    .select({ id: agents.id, name: agents.name, ...REACH_COLUMNS })
    .from(agents)
    .where(and(eq(agents.orgId, orgId), eq(agents.audienceMode, "people")));
  return rows.filter((a) => a.audienceRoleIds.some((id) => added.includes(id)) && !keptFor(a, userId, rolesBefore));
}

/**
 * `userId` now holds `added` roles: every agent those roles newly let them into loses the mailboxes others gave it
 * (theirs aside). A mailbox's owner gave it for the people it answered then.
 */
export async function dropMailForNewRoleMember(
  db: Executor,
  orgId: string,
  userId: string,
  rolesBefore: readonly string[],
  added: readonly string[],
  actorId: string,
) {
  for (const agent of await agentsOpenedBy(db, orgId, userId, rolesBefore, added))
    await dropForeignMailGrants(db, orgId, agent.id, userId, actorId);
}

/** A mailbox an agent would lose (`ForeignMailbox`), with the agent. */
export type AgentMailLoss = ForeignMailbox & { agentId: string; agentName: string };

/** What `dropMailForNewRoleMember` would take, taking nothing: the apps ask the person first. */
export async function newRoleMemberMailLoss(
  db: Executor,
  orgId: string,
  userId: string,
  rolesBefore: readonly string[],
  added: readonly string[],
): Promise<AgentMailLoss[]> {
  const out: AgentMailLoss[] = [];
  for (const agent of await agentsOpenedBy(db, orgId, userId, rolesBefore, added))
    for (const m of await foreignMailboxes(db, orgId, agent.id, userId))
      out.push({ ...m, agentId: agent.id, agentName: agent.name });
  return out;
}

/** What the rule needs of a person: whether their roles let them talk to agents, and which roles they hold. */
export interface Speaker {
  talks: boolean;
  roleIds: readonly string[];
}

/** No person (a routine's run): talks, holds no role. */
export const NO_PERSON: Speaker = { talks: true, roleIds: [] };

export const speakerOf = (membership: Pick<Membership, "permissions" | "roleIds"> | null): Speaker => ({
  talks: can(membership, "talk_to_agents"),
  roleIds: membership?.roleIds ?? [],
});

/** The `Speaker` for a person in a workspace (`NO_PERSON` for none). */
export async function speakerFor(db: Database, orgId: string, userId: string | null): Promise<Speaker> {
  return userId ? speakerOf(await getMembership(db, userId, orgId)) : NO_PERSON;
}

/**
 * Can this person's message start a run of the agent? (`null` = no person: routines and webhooks check their
 * creator.) Every agent answers the whole team (docs/adr/doug-0201-agents-answer-the-whole-team.md): its owner always,
 * anyone else whose roles talk to agents at all (`talk_to_agents`, ADR 0085). `audienceSql` is the same rule in SQL.
 */
export const canTalkTo = (a: Pick<Agent, "ownerUserId">, userId: string | null, person: Speaker): boolean =>
  (!!userId && a.ownerUserId === userId) || person.talks;

/** What the editing rules need of an agent: its stored audience and its "Quem pode editar". */
export type AgentAccessFields = AudienceFields & Pick<Agent, "editorUserIds" | "editorRoleIds">;

/**
 * The `agents` columns the reach rules read (`keysReach`, `managesAgent`, `keptFor`): a partial select spreads these
 * instead of its own copy, so a rule that starts reading another column reaches every caller at once.
 */
export const REACH_COLUMNS = {
  ownerUserId: agents.ownerUserId,
  audienceMode: agents.audienceMode,
  audienceUserIds: agents.audienceUserIds,
  audienceRoleIds: agents.audienceRoleIds,
};

/** `REACH_COLUMNS` and the "Quem pode editar" lists: what `editsAgent`, `managesRoutinesOf` and `seesAgentDetails` read. */
export const ACCESS_COLUMNS = {
  ...REACH_COLUMNS,
  editorUserIds: agents.editorUserIds,
  editorRoleIds: agents.editorRoleIds,
};

/** A person's membership, as the agent rules read it (null: not a member). */
type Viewer = Pick<Membership, "permissions" | "roleIds"> | null | undefined;

/**
 * Whether a person's workspace keys over agents ("Editar qualquer agente", "Criar rotinas") reach this agent (ADR
 * 0085, addendum of 2026-11-17). Owners and administrators reach every agent. Anyone else reaches the agents whose
 * workings weren't kept from them (`keptFor`) and the ones nobody is responsible for, so an agent whose person left
 * stays someone's to look after. Any other is out of reach of who merely holds the key: only its own "Quem pode
 * editar" lets them in.
 */
export function keysReach(a: AudienceFields, userId: string, membership: Viewer): boolean {
  if (!membership) return false;
  if (can(membership, "administrator")) return true;
  return !a.ownerUserId || keptFor(a, userId, membership.roleIds);
}

/** "Editar qualquer agente" on this agent: `manage_agents` where it reaches (`keysReach`). */
export const managesAgent = (a: AudienceFields, userId: string, membership: Viewer) =>
  can(membership, "manage_agents") && keysReach(a, userId, membership);

/**
 * Who changes who edits the agent and its look: its owner or who manages it (`managesAgent`; with no
 * owner, who manages it alone). ADR 0085, addendum of 2026-11-17.
 */
export const ownsOrManagesAgent = (a: AudienceFields, userId: string, membership: Viewer) =>
  !!membership && (a.ownerUserId === userId || managesAgent(a, userId, membership));

/** Named in the agent's "Quem pode editar": picked, or holding one of its roles now. */
export const namedEditor = (a: Pick<Agent, "editorUserIds" | "editorRoleIds">, userId: string, membership: Viewer) =>
  !!membership && (a.editorUserIds.includes(userId) || a.editorRoleIds.some((id) => membership.roleIds.includes(id)));

/**
 * Who edits how the agent works: its instructions, role, skills and routines (ADR 0085, addendum of 2026-11-17). Its
 * owner, who manages it (`managesAgent`) and the people its "Quem pode editar" names. What gives it more (its apps and
 * their levels, its budget, how much it asks, its brakes, who owns it) stays with who manages it.
 */
export const editsAgent = (a: AgentAccessFields, userId: string, membership: Viewer) =>
  !!membership &&
  (a.ownerUserId === userId || managesAgent(a, userId, membership) || namedEditor(a, userId, membership));

/** Who sets up and changes the agent's routines: who edits it, and "Criar rotinas" where it reaches (`keysReach`). */
export const managesRoutinesOf = (a: AgentAccessFields, userId: string, membership: Viewer) =>
  editsAgent(a, userId, membership) || (can(membership, "manage_routines") && keysReach(a, userId, membership));

/**
 * Whether a person sees how an agent works (its instructions, tools and access, memory, usage and activity): who
 * edits it (`editsAgent`: its owner, who manages it, its "Quem pode editar") and whoever talks to it and its workings
 * weren't kept from (`keptFor`). Everyone else sees its public card: face, name, role, owner and where it works.
 */
export const seesAgentDetails = (a: AgentAccessFields, userId: string, membership: Viewer) =>
  editsAgent(a, userId, membership) ||
  (can(membership, "talk_to_agents") && keptFor(a, userId, membership?.roleIds ?? []));

/**
 * Whether work done for `userId` may read the agent's private workings: its own instructions and goal, the memory it
 * keeps, the rules its owner gave it and the skills it wrote (docs/adr/doug-0201-agents-answer-the-whole-team.md §3).
 * Who they weren't kept from (`keptFor`) and who edits the agent (`editsAgent`), so a prompt never holds what the
 * agent's page wouldn't show that person. Open for an agent nobody owns, and with nobody behind the work (`null`): it
 * is the agent's own then.
 */
export async function workingsOpenTo(
  db: Executor,
  orgId: string,
  a: AgentAccessFields,
  userId: string | null,
): Promise<boolean> {
  if (!a.ownerUserId || !userId || a.ownerUserId === userId || a.audienceMode === "everyone") return true;
  const membership = await getMembership(db, userId, orgId);
  return keptFor(a, userId, membership?.roleIds ?? []) || editsAgent(a, userId, membership);
}

/**
 * `workingsOpenTo` in SQL, for an `agents` row aliased `alias` and a person id expression: what a message's author may
 * join while a run reads those workings (`messages.ts`).
 */
export const workingsOpenSql = (alias: string, userId: SQL): SQL<boolean> => {
  const a = sql.raw(alias);
  return sql<boolean>`(${a}.owner_user_id is null or ${a}.audience_mode = 'everyone'
    or coalesce(${keptForSql(alias, userId)} or ${editsAgentSql(alias, userId)}, false))`;
};

/** What a person may do with an agent, as the apps read it beside `canTalk`. */
export const agentRights = (a: AgentAccessFields, userId: string, membership: Viewer) => ({
  canManage: managesAgent(a, userId, membership),
  canEdit: editsAgent(a, userId, membership),
  canManageRoutines: managesRoutinesOf(a, userId, membership),
});

/** Whether the workspace's lists of agents (Equipe, its sectors, the counts) name every agent whoever talks to them. */
export const listsAllAgents = (membership: Pick<Membership, "permissions"> | null) =>
  can(membership, "view_all_agents") || can(membership, "manage_agents");

/**
 * Whether those lists name the agent for this person: every agent with `listsAllAgents`, the ones they talk to
 * (`canTalkTo`: all of them, unless their roles talk to none) and the ones they edit. `listsAgentSql` is the same rule
 * as SQL.
 */
export const listsAgentTo = (a: AgentAccessFields, userId: string, membership: Viewer) =>
  listsAllAgents(membership ?? null) ||
  canTalkTo(a, userId, speakerOf(membership ?? null)) ||
  editsAgent(a, userId, membership);

/** The agent, for someone who sees how it works (`seesAgentDetails`); 403 `agent.details_hidden` for anyone else. */
export async function requireAgentDetails(db: Database, userId: string, orgId: string, agentId: string) {
  const membership = await requirePermission(db, userId, orgId, "read");
  const agent = await getAgent(db, orgId, agentId);
  if (!agent) throw new NotFoundError("Agent not found");
  if (!seesAgentDetails(agent, userId, membership)) {
    throw new ForbiddenError(`Only who talks to ${agent.name} sees how it works`, "agent.details_hidden", {
      agentName: agent.name,
    });
  }
  return agent;
}

/**
 * The agent's playbook (ADR 0120 addendum): how-tos, lessons and notes it wrote for its own work. Quiet in the chat
 * (no receipt), never a proposal for a person to confirm, its technical text only for the agent's owner and admins.
 */
export const isPlaybook = (i: { kind: string; agentId: string | null; scopeType: string; createdByKind: string }) =>
  !!i.agentId && i.scopeType === "agent" && i.createdByKind === "agent" && (i.kind === "note" || i.kind === "lesson");

/** Who reads an agent's playbook (`isPlaybook`, ADR 0120 addendum): who edits it (`editsAgent`). */
export const readsPlaybook = (a: AgentAccessFields, userId: string, membership: Viewer) =>
  editsAgent(a, userId, membership);

/** The ids of the workspace's agents whose details this person sees (`seesAgentDetails`). */
export async function agentIdsWithDetails(db: Database, userId: string, orgId: string) {
  return (await agentIdsSeen(db, userId, orgId)).details;
}

/** `agentIdsWithDetails`, plus the agents whose playbook this person reads (`readsPlaybook`). */
export async function agentIdsSeen(db: Database, userId: string, orgId: string) {
  const [membership, rows] = await Promise.all([
    getMembership(db, userId, orgId),
    db
      .select({ id: agents.id, ...ACCESS_COLUMNS })
      .from(agents)
      .where(eq(agents.orgId, orgId)),
  ]);
  return {
    details: new Set(rows.filter((a) => seesAgentDetails(a, userId, membership)).map((a) => a.id)),
    playbook: new Set(rows.filter((a) => readsPlaybook(a, userId, membership)).map((a) => a.id)),
  };
}

function talksToAgent(a: SQL, userId: SQL, talks: SQL) {
  return sql`coalesce(${userId} is null or ${a}.owner_user_id = ${userId} or ${talks}, false)`;
}

/**
 * `canTalkTo` in SQL, for an `agents` row aliased `alias` and a person id expression. An agent with no owner compares
 * to null: `coalesce` makes that a no, so `not allowed` holds for it too (the blocked person's notice). In a channel
 * (`channelId`), `talk_to_agents` is the person's in that channel, with its exceptions (ADR 0134).
 */
export function audienceSql(alias: string, userId: SQL, options: { channelId?: SQL } = {}): SQL {
  const a = sql.raw(alias);
  const talks = options.channelId
    ? channelMaySql(sql`${a}.org_id`, options.channelId, userId, "talk_to_agents")
    : maySql(sql`${a}.org_id`, userId, "talk_to_agents");
  return talksToAgent(a, userId, talks);
}

/** One sender and one channel throughout a message insert. Share the channel lookup
 * inside that statement only. Each agent still has its own organization and owner. */
export function messageAudienceSql(orgId: string, channelId: string, userId: string | null) {
  const org = sql`${orgId}::uuid`;
  const user = sql`${userId}::text`;
  const mayTalk = userId === null ? sql`true` : channelMaySql(org, sql`${channelId}::uuid`, user, "talk_to_agents");
  return {
    cte: sql`message_access as materialized (select ${mayTalk} as may_talk)`,
    allows(alias: string) {
      const a = sql.raw(alias);
      return sql`(${a}.org_id = ${org} and ${talksToAgent(a, user, sql`(select may_talk from message_access)`)})`;
    },
  };
}

/** `keptFor` in SQL. */
function keptForSql(alias: string, userId: SQL): SQL<boolean> {
  const a = sql.raw(alias);
  return sql<boolean>`(${a}.owner_user_id = ${userId} or ${a}.audience_mode = 'everyone'
    or (${a}.audience_mode = 'people' and (${userId} = any(${a}.audience_user_ids)
      or exists (select 1 from organization_member_roles kr where kr.org_id = ${a}.org_id
        and kr.user_id = ${userId} and kr.role_id = any(${a}.audience_role_ids)))))`;
}

/**
 * `keysReach` in SQL, for an `agents` row aliased `alias` and a person id expression: an owner or administrator of the
 * workspace, an agent with no owner, or one whose workings weren't kept from the person (`keptFor`).
 */
export function keysReachSql(alias: string, userId: SQL): SQL<boolean> {
  const a = sql.raw(alias);
  return sql<boolean>`(${maySql(sql`${a}.org_id`, userId, "administrator")}
    or ${a}.owner_user_id is null or ${keptForSql(alias, userId)})`;
}

/** `managesAgent` in SQL: `manage_agents` where it reaches (`keysReachSql`). */
export const managesAgentSql = (alias: string, userId: SQL): SQL<boolean> =>
  sql<boolean>`(${maySql(sql`${sql.raw(alias)}.org_id`, userId, "manage_agents")} and ${keysReachSql(alias, userId)})`;

/** `editsAgent` in SQL: its owner, who manages it, or who its "Quem pode editar" names (a member, by name or role). */
export function editsAgentSql(alias: string, userId: SQL): SQL<boolean> {
  const a = sql.raw(alias);
  return sql<boolean>`(${managesAgentSql(alias, userId)}
    or (exists (select 1 from organization_members em where em.org_id = ${a}.org_id and em.user_id = ${userId})
      and (coalesce(${a}.owner_user_id = ${userId}, false) or ${userId} = any(${a}.editor_user_ids)
        or exists (select 1 from organization_member_roles er where er.org_id = ${a}.org_id
          and er.user_id = ${userId} and er.role_id = any(${a}.editor_role_ids)))))`;
}

/** `seesAgentDetails` in SQL: who edits it (`editsAgentSql`), or who talks to it and is in `keptForSql`. */
export const seesAgentDetailsSql = (alias: string, userId: SQL): SQL<boolean> =>
  sql<boolean>`(${editsAgentSql(alias, userId)} or coalesce(${audienceSql(alias, userId)}
    and ${keptForSql(alias, userId)}, false))`;

/** `listsAgentTo` in SQL, for the person `userId` whose membership is `membership`. */
export const listsAgentSql = (alias: string, userId: SQL, membership: Pick<Membership, "permissions"> | null) =>
  listsAllAgents(membership)
    ? sql<boolean>`true`
    : sql<boolean>`(${audienceSql(alias, userId)} or ${editsAgentSql(alias, userId)})`;

/** `managesRoutinesOf` in SQL: who edits it, or `manage_routines` where it reaches. */
export const managesRoutinesSql = (alias: string, userId: SQL): SQL<boolean> =>
  sql<boolean>`(${editsAgentSql(alias, userId)} or (${maySql(sql`${sql.raw(alias)}.org_id`, userId, "manage_routines")}
    and ${keysReachSql(alias, userId)}))`;

/**
 * Who manages the agent (`managesAgent`), as member ids: whom what needs an admin's eye on it is told. A private
 * agent's news never reaches who merely holds "Editar qualquer agente".
 */
export async function agentManagerIds(db: Executor, orgId: string, agentId: string): Promise<string[]> {
  const rows = await db
    .select({ userId: organizationMembers.userId })
    .from(organizationMembers)
    .innerJoin(agents, and(eq(agents.orgId, organizationMembers.orgId), eq(agents.id, agentId)))
    .where(and(eq(organizationMembers.orgId, orgId), managesAgentSql("agents", sql`${organizationMembers.userId}`)));
  return rows.map((r) => r.userId);
}

/**
 * Batch version of `agentManagerIds`: maps each of `agentIds` to the member ids that manage it (`managesAgent`),
 * in one query.
 */
export async function agentManagerIdsByAgent(
  db: Executor,
  orgId: string,
  agentIds: readonly string[],
): Promise<Map<string, string[]>> {
  const unique = [...new Set(agentIds)];
  const out = new Map<string, string[]>(unique.map((id) => [id, []]));
  if (unique.length === 0) return out;
  const rows = await db
    .select({ agentId: agents.id, userId: organizationMembers.userId })
    .from(organizationMembers)
    .innerJoin(agents, and(eq(agents.orgId, organizationMembers.orgId), inArray(agents.id, unique)))
    .where(and(eq(organizationMembers.orgId, orgId), managesAgentSql("agents", sql`${organizationMembers.userId}`)));
  for (const r of rows) out.get(r.agentId)?.push(r.userId);
  return out;
}

/**
 * Who edits the agent (`editsAgent`: its owner, who manages it and the people its editors name), as member ids: whom a
 * change to how it works (its instructions, role or skills) is sent to for a decision.
 */
export async function agentEditorIds(db: Executor, orgId: string, agentId: string): Promise<string[]> {
  const rows = await db
    .select({ userId: organizationMembers.userId })
    .from(organizationMembers)
    .innerJoin(agents, and(eq(agents.orgId, organizationMembers.orgId), eq(agents.id, agentId)))
    .where(and(eq(organizationMembers.orgId, orgId), editsAgentSql("agents", sql`${organizationMembers.userId}`)));
  return rows.map((r) => r.userId);
}

/**
 * The refusal for someone who talks to no agent here: their roles, or the channel's exceptions (ADR 0134), took
 * `talk_to_agents` from them. The agent itself never turns anyone down.
 */
const TALKS_TO_NONE = { code: "channel.agents_denied", english: "You don't call agents here." };

/** The ForbiddenError for `TALKS_TO_NONE`. */
export const talkError = (a: Pick<Agent, "id" | "name">) =>
  new ForbiddenError(TALKS_TO_NONE.english, TALKS_TO_NONE.code, { agentId: a.id, agentName: a.name });

/**
 * Tells only that person that the agent won't answer them (ephemeral: their
 * own topic, never stored as a message).
 */
export async function notifyBlocked(
  deps: { db: Database; pubsub: PubSub },
  orgId: string,
  userId: string,
  input: {
    agentIds: string[];
    channelId: string;
    threadId: string | null;
    messageId: string;
  },
) {
  const out: { agentId: string; text: string; code: string; params: Record<string, unknown> }[] = [];
  for (const agentId of input.agentIds) {
    const agent = await getAgent(deps.db, orgId, agentId);
    if (!agent) continue;
    const { code, english: text } = TALKS_TO_NONE;
    const params = { agentId, agentName: agent.name };
    out.push({ agentId, text, code, params });
    await publishUserEvent(deps.pubsub, orgId, userId, {
      type: "agent.unavailable",
      agentId,
      channelId: input.channelId,
      threadId: input.threadId,
      messageId: input.messageId,
      text,
      code,
      params,
    });
  }
  return out;
}

type PlanAgent = Pick<Agent, "id" | "brain" | "ownerUserId"> &
  Partial<Pick<Agent, "brainAccountId" | "brainAccountLentBy">>;

/**
 * Whose plan an agent on a computer brain thinks with (ADR 0059 §3): whoever connected its account, else its owner (the
 * computer's own sign-in). Null on the API.
 */
async function planOwnerOf(db: Executor, orgId: string, agent: PlanAgent): Promise<string | null> {
  if (!isComputerBrain(agent.brain)) return null;
  if (!agent.brainAccountId) return agent.ownerUserId;
  const [row] = await db
    .select({ ownerId: schema.machineAccounts.createdBy })
    .from(schema.machineAccounts)
    .where(and(eq(schema.machineAccounts.orgId, orgId), eq(schema.machineAccounts.id, agent.brainAccountId)));
  return row?.ownerId ?? null;
}

/** The outbox job telling a plan's owner that someone else let the team's right hand answer everyone with it. */
export const PLAN_OPENED_JOB = "agent.plan_opened";

/**
 * Someone other than its owner let the right hand answer other people with its owner's plan (ADR 0059 §5): that owner
 * hears it by email, once per change, since their plan pays for those conversations.
 */
export async function planOpened(db: Executor, orgId: string, actorId: string, after: PlanAgent): Promise<boolean> {
  const planOwner = await planOwnerOf(db, orgId, after);
  if (!planOwner || planOwner === actorId) return false;
  await enqueue(db, {
    orgId,
    kind: PLAN_OPENED_JOB,
    payload: {
      agentId: after.id,
      actorId,
      from: { mode: "owner", userIds: [], roleIds: [] },
      to: { mode: "everyone", userIds: [], roleIds: [] },
    },
    dedupeKey: `plan-opened:${crypto.randomUUID()}`,
  });
  return true;
}

function sameIdList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((v, i) => v === sb[i]);
}

/** "Quem pode editar" as the apps read and save it: who it names besides the agent's owner and who manages it. */
export interface AgentEditors {
  userIds: string[];
  roleIds: string[];
}

export const editorsOf = (a: Pick<Agent, "editorUserIds" | "editorRoleIds">): AgentEditors => ({
  userIds: a.editorUserIds,
  roleIds: a.editorRoleIds,
});

/**
 * Changes who edits the agent's instructions, role, skills and routines ("Quem pode editar", ADR 0085, addendum of
 * 2026-11-17): its owner or who manages it. Its owner always edits, so naming them adds nothing;
 * someone no longer in the workspace drops out, and every role must be one of the workspace's own. The team's right
 * hand is the product's (ADR 0137): nobody edits how it works. `checked`: the caller already decided who may
 * (`editorsEditable`). Audited as `agent.editors_changed`.
 */
export async function setAgentEditors(
  db: Database,
  actorId: string,
  orgId: string,
  agentId: string,
  editors: AgentEditors,
  options: { checked?: boolean; onResult?: (res: { changed: boolean }) => void } = {},
): Promise<Agent> {
  const agent = await editorsEditable(db, actorId, orgId, agentId, options.checked);
  if (agent.builtin)
    throw new ForbiddenError("The team's right hand can't be edited this way", "agent.right_hand_permanent");
  const requested = [...new Set(editors.userIds)].filter((id) => id !== agent.ownerUserId);
  if (requested.length > 500) throw new ValidationError("At most 500 people");
  const requestedRoles = [...new Set(editors.roleIds)];
  if (requestedRoles.length > 100) throw new ValidationError("At most 100 roles");
  // FOR SHARE on the member rows read, as the audience's save: a removeMember either waits for it or is seen by it.
  const updated = await db.transaction(async (tx) => {
    let userIds = requested;
    if (userIds.length > 0) {
      const members = await tx
        .select({ userId: organizationMembers.userId })
        .from(organizationMembers)
        .where(and(eq(organizationMembers.orgId, orgId), inArray(organizationMembers.userId, userIds)))
        .for("share");
      const known = new Set(members.map((m) => m.userId));
      userIds = userIds.filter((id) => known.has(id));
    }
    if (requestedRoles.length > 0) {
      const known = await tx
        .select({ id: orgRoles.id })
        .from(orgRoles)
        .where(and(eq(orgRoles.orgId, orgId), eq(orgRoles.kind, "custom"), inArray(orgRoles.id, requestedRoles)));
      if (known.length !== requestedRoles.length)
        throw new ValidationError("Every role must be one of the workspace's");
    }
    if (sameIdList(userIds, agent.editorUserIds) && sameIdList(requestedRoles, agent.editorRoleIds)) {
      return { row: agent, changed: false };
    }
    const [row] = await tx
      .update(agents)
      .set({ editorUserIds: userIds, editorRoleIds: requestedRoles, updatedAt: new Date() })
      .where(and(eq(agents.id, agentId), eq(agents.orgId, orgId)))
      .returning();
    if (row) {
      await recordAudit(tx, {
        orgId,
        ...actingFor(actorId),
        action: "agent.editors_changed",
        target: { type: "agent", id: agentId },
        details: { from: editorsOf(agent), to: editorsOf(row) },
      });
    }
    return { row, changed: true };
  });
  if (!updated.row) throw new NotFoundError("Agent not found");
  options.onResult?.({ changed: updated.changed });
  if (!updated.changed) return updated.row;
  caches.agents.delete(`${orgId}:${agentId}`);
  caches.agents.delete(`${orgId}:team`);
  return updated.row;
}
