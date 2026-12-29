import type { PubSub } from "@dougbot/adapters";
import { and, asc, type Database, type Executor, eq, inArray, isNotNull, isNull, schema, sql } from "@dougbot/db";
import type * as AppApi from "@dougbot/ui/app-api";
import { listsAgentSql, listsAllAgents, managesAgent, REACH_COLUMNS } from "./audience";
import { caches } from "./cache";
import { GROUP_INSTRUCTIONS_MAX, normalizeInstructions } from "./common-instructions";
import { ForbiddenError, NotFoundError, ValidationError } from "./errors";
import { publishOrgEvent } from "./events";
import { getMembership, type Membership, requirePermission } from "./organizations";
import { ROLE_COLORS, ROLE_ICONS } from "./permissions";
import { arrange, orderedIds, placeAt, writePositions } from "./positions";
import { forgetTeam } from "./team";

const { agentGroups, agents } = schema;

/**
 * A group of agents as every app reads it (ADR 0083): the groups in the workspace's order, each with its agents in
 * theirs. Shown as a setor (ADR 0148): its mark, who leads it and who covers for them.
 */
export type AgentGroupView = Pick<
  typeof agentGroups.$inferSelect,
  "id" | "name" | "color" | "icon" | "leadUserId" | "backupUserId" | "instructions"
> & { agentIds: string[] };

/** What a group's look, people and standing instructions may change to; null clears a person. */
export type AgentGroupPatch = AppApi.AgentGroupPatch;

export interface AgentGroupDeps {
  db: Database;
  pubsub?: PubSub;
}

const MAX_GROUPS = 50;

const groupNotFound = () => new NotFoundError("Group not found", "agent_group.not_found");

const cleanName = (name: string) => {
  const n = name.trim().slice(0, 80);
  if (!n) throw new ValidationError("name is required");
  return n;
};

const groupRows = (db: Executor, orgId: string) =>
  db
    .select()
    .from(agentGroups)
    .where(eq(agentGroups.orgId, orgId))
    .orderBy(asc(agentGroups.position), asc(agentGroups.createdAt));

/** The workspace's groups with their agents (archived ones left out). No permission check. */
export async function agentGroupViews(db: Executor, orgId: string): Promise<AgentGroupView[]> {
  const groups = await groupRows(db, orgId);
  const members = await db
    .select({ id: agents.id, groupId: agents.groupId })
    .from(agents)
    .where(and(eq(agents.orgId, orgId), isNotNull(agents.groupId), isNull(agents.archivedAt)))
    .orderBy(asc(agents.groupPosition), asc(agents.createdAt));
  const byGroup = new Map(groups.map((g) => [g.id, [] as string[]]));
  for (const a of members) if (a.groupId) byGroup.get(a.groupId)?.push(a.id);
  return groups.map((g) => ({
    id: g.id,
    name: g.name,
    agentIds: byGroup.get(g.id) ?? [],
    color: g.color,
    icon: g.icon,
    leadUserId: g.leadUserId,
    backupUserId: g.backupUserId,
    instructions: g.instructions,
  }));
}

/**
 * Tells every open app of the workspace to read the groups again (an org broadcast), and gives them as they are now to
 * `userId` (`listAgentGroups`). The event carries no list: it grows with the agents, and Postgres NOTIFY refuses
 * payloads near 8000 bytes.
 */
async function announce(deps: AgentGroupDeps, userId: string, orgId: string) {
  // Team rows carry their department's name (`loadTeam`): a move or a rename changes them too.
  forgetTeam(orgId);
  caches.commonInstructions.delete(`${orgId}:groups`);
  await publishOrgEvent(deps.pubsub, { type: "org.broadcast", orgId, event: { type: "agent.groups" } });
  return listAgentGroups(deps.db, userId, orgId);
}

/**
 * `ids`, each an agent here not archived and one `by` manages (`managesAgent`, ADR 0085 addendum of 2026-11-17): who
 * merely holds "Editar qualquer agente" doesn't arrange a private agent.
 */
async function requireAgents(
  db: Executor,
  orgId: string,
  ids: string[],
  by: { userId: string; membership: Membership },
) {
  const found = await db
    .select({ id: agents.id, ...REACH_COLUMNS })
    .from(agents)
    .where(and(eq(agents.orgId, orgId), inArray(agents.id, ids), isNull(agents.archivedAt)));
  if (found.length !== ids.length) throw new NotFoundError("Agent not found");
  if (found.some((a) => !managesAgent(a, by.userId, by.membership))) throw new ForbiddenError();
}

const oneOf = (list: readonly string[], value: string, what: string) => {
  if (!list.includes(value)) throw new ValidationError(`Unknown ${what}`, `agent_group.bad_${what}`);
  return value;
};

/** The color, icon and people a patch sets, checked: a person must be in the workspace. */
async function lookOf(db: Executor, orgId: string, patch: AgentGroupPatch) {
  const set: Partial<typeof agentGroups.$inferInsert> = {};
  if (patch.color !== undefined) set.color = oneOf(ROLE_COLORS, patch.color, "color");
  if (patch.icon !== undefined) set.icon = oneOf(ROLE_ICONS, patch.icon, "icon");
  for (const key of ["leadUserId", "backupUserId"] as const) {
    const id = patch[key];
    if (id === undefined) continue;
    if (id !== null && !(await getMembership(db, id, orgId)))
      throw new ValidationError("That person isn't in the workspace", "agent_group.not_member");
    set[key] = id;
  }
  return set;
}

/** `ids` in this order inside `groupId` (null: in no group). */
async function placeAgents(tx: Executor, orgId: string, groupId: string | null, ids: string[]) {
  if (ids.length)
    await tx.execute(sql`update ${agents} a set group_id = ${groupId}::uuid, group_position = q.place - 1
    from ${orderedIds(ids)} where a.org_id = ${orgId}::uuid and a.id = q.id
    and (a.group_id is distinct from ${groupId}::uuid or a.group_position <> q.place - 1)`);
}

/**
 * Anyone in the workspace reads them, with only the agents their lists name (`listsAgentSql`). Who doesn't list every
 * agent (`listsAllAgents`) gets no group left without one: they don't arrange the groups. Who does keeps the empty
 * ones, but not one that only private agents (`isPrivateAgent`) filled.
 */
export async function listAgentGroups(db: Database, userId: string, orgId: string): Promise<AgentGroupView[]> {
  const membership = await requirePermission(db, userId, orgId, "read");
  const [groups, rows] = await Promise.all([
    agentGroupViews(db, orgId),
    db
      .select({ id: agents.id })
      .from(agents)
      .where(
        and(
          eq(agents.orgId, orgId),
          isNull(agents.archivedAt),
          listsAgentSql("agents", sql`${userId}::text`, membership),
        ),
      ),
  ]);
  const listed = new Set(rows.map((r) => r.id));
  const all = listsAllAgents(membership);
  return groups
    .map((g) => ({ ...g, agentIds: g.agentIds.filter((id) => listed.has(id)) }))
    .filter((g, i) => g.agentIds.length > 0 || (all && groups[i]?.agentIds.length === 0));
}

/**
 * Adds a group after the others, with `agentIds` in it in that order (out of any group they were in). Owners and
 * admins, with agents they manage (`requireAgents`). An import brings its sections of agents in through this too, one
 * call per section.
 */
export async function createAgentGroup(
  deps: AgentGroupDeps,
  userId: string,
  orgId: string,
  input: { name: string; agentIds?: string[]; color?: string; icon?: string; instructions?: string },
): Promise<AgentGroupView[]> {
  const membership = await requirePermission(deps.db, userId, orgId, "manage_agents");
  const name = cleanName(input.name);
  const instructions =
    input.instructions === undefined
      ? ""
      : normalizeInstructions(input.instructions, GROUP_INSTRUCTIONS_MAX, "group instructions");
  const ids = [...new Set(input.agentIds?.map((id) => id.toLowerCase()))];
  const look = await lookOf(deps.db, orgId, { color: input.color, icon: input.icon });
  await arrange(deps.db, orgId, "agent-groups", async (tx) => {
    const groups = await groupRows(tx, orgId);
    if (groups.length >= MAX_GROUPS) {
      throw new ValidationError(`A workspace holds at most ${MAX_GROUPS} groups`, "agent_group.too_many", {
        max: MAX_GROUPS,
      });
    }
    if (ids.length) await requireAgents(tx, orgId, ids, { userId, membership });
    const [group] = await tx
      .insert(agentGroups)
      .values({ orgId, name, instructions, position: (groups.at(-1)?.position ?? -1) + 1, ...look })
      .returning({ id: agentGroups.id });
    if (group) await placeAgents(tx, orgId, group.id, ids);
  });
  return announce(deps, userId, orgId);
}

/**
 * Renames a group, moves it among the groups (`index`: its place among the others), or changes its color, icon, lead,
 * substitute or standing instructions. Owners and admins.
 */
export async function updateAgentGroup(
  deps: AgentGroupDeps,
  userId: string,
  orgId: string,
  groupId: string,
  patch: AgentGroupPatch,
): Promise<AgentGroupView[]> {
  await requirePermission(deps.db, userId, orgId, "manage_agents");
  const id = groupId.toLowerCase();
  await arrange(deps.db, orgId, "agent-groups", async (tx) => {
    const ids = (await groupRows(tx, orgId)).map((g) => g.id);
    if (!ids.includes(id)) throw groupNotFound();
    const set = await lookOf(tx, orgId, patch);
    if (patch.name !== undefined) set.name = cleanName(patch.name);
    if (patch.instructions !== undefined)
      set.instructions = normalizeInstructions(patch.instructions, GROUP_INSTRUCTIONS_MAX, "group instructions");
    if (Object.keys(set).length) await tx.update(agentGroups).set(set).where(eq(agentGroups.id, id));
    if (patch.index !== undefined) await writePositions(tx, agentGroups, orgId, placeAt(ids, id, patch.index));
  });
  return announce(deps, userId, orgId);
}

/**
 * Deletes a group; its agents go back to no group (the foreign key clears theirs, archived ones too). Owners and
 * admins who manage every agent in it (`managesAgent`, ADR 0085 addendum of 2026-11-17): deleting it takes each one out
 * of its department, which who merely holds `manage_agents` doesn't do to a private agent (`requireAgents`).
 */
export async function deleteAgentGroup(
  deps: AgentGroupDeps,
  userId: string,
  orgId: string,
  groupId: string,
): Promise<AgentGroupView[]> {
  const membership = await requirePermission(deps.db, userId, orgId, "manage_agents");
  await arrange(deps.db, orgId, "agent-groups", async (tx) => {
    // Locked, so no agent joins it between the check and the delete.
    const [group] = await tx
      .select({ id: agentGroups.id })
      .from(agentGroups)
      .where(and(eq(agentGroups.id, groupId), eq(agentGroups.orgId, orgId)))
      .for("update");
    if (!group) throw groupNotFound();
    const inIt = await tx
      .select(REACH_COLUMNS)
      .from(agents)
      .where(and(eq(agents.orgId, orgId), eq(agents.groupId, group.id)));
    if (inIt.some((a) => !managesAgent(a, userId, membership)))
      throw new ForbiddenError("Only who manages every agent in a group deletes it");
    await tx.delete(agentGroups).where(eq(agentGroups.id, group.id));
  });
  return announce(deps, userId, orgId);
}

/**
 * Moves an agent into a group, at `index` among its other agents (the end without one), or out of any group
 * (`groupId` null: back with the agents in none, in the workspace's order). Who manages the agent (`requireAgents`).
 */
export async function moveAgentToGroup(
  deps: AgentGroupDeps,
  userId: string,
  orgId: string,
  agentId: string,
  input: { groupId: string | null; index?: number },
): Promise<AgentGroupView[]> {
  const membership = await requirePermission(deps.db, userId, orgId, "manage_agents");
  const { groupId, index } = input;
  const id = agentId.toLowerCase();
  await arrange(deps.db, orgId, "agent-groups", async (tx) => {
    await requireAgents(tx, orgId, [id], { userId, membership });
    if (groupId === null) return placeAgents(tx, orgId, null, [id]);
    const [group] = await tx
      .select({ id: agentGroups.id })
      .from(agentGroups)
      .where(and(eq(agentGroups.id, groupId), eq(agentGroups.orgId, orgId)));
    if (!group) throw groupNotFound();
    const others = await tx
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.orgId, orgId), eq(agents.groupId, group.id), isNull(agents.archivedAt)))
      .orderBy(asc(agents.groupPosition), asc(agents.createdAt));
    const ids = others.map((a) => a.id);
    await placeAgents(tx, orgId, group.id, placeAt(ids, id, index));
  });
  return announce(deps, userId, orgId);
}
