import { and, asc, type Database, eq, inArray, isNull, schema, sql } from "@dougbot/db";
import { audienceSql } from "../audience";
import { requireChannelAccess } from "../channels";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../errors";
import { can } from "../organizations";
import { cookingScope } from "./cooking-target";

import { cookingFolder, isCatalogFolder } from "./folders";

const {
  cookingAgentLimits: limits,
  organizationMembers,
  agents,
  agentGroups,
  issueProjects: projects,
  cookingPolicies: policies,
  cookingQueue: q,
  missions: m,
} = schema;
type Policy = Pick<typeof policies.$inferSelect, "projectId" | "agentIds" | "groupIds" | "order" | "concurrency">;
export type Configure = Policy & { action: "configure" };
export type Move = { action: "move"; projectId: string; missionId: string; direction: "up" | "down" };

// One existing lock even for an empty queue. All writers take this before any mission row lock.
export async function lockCooking(db: Database, userId: string, orgId: string) {
  const [member] = await db
    .select({ id: organizationMembers.userId })
    .from(organizationMembers)
    .where(and(eq(organizationMembers.orgId, orgId), eq(organizationMembers.userId, userId)))
    .for("no key update");
  if (!member) throw new ForbiddenError();
}
const scope = (table: typeof q | typeof policies | typeof limits, userId: string, orgId: string) =>
  and(eq(table.orgId, orgId), eq(table.userId, userId));
async function roster(db: Database, userId: string, orgId: string) {
  return db
    .select({ id: agents.id, group: agents.groupId })
    .from(agents)
    .where(
      and(
        eq(agents.orgId, orgId),
        isNull(agents.archivedAt),
        isNull(agents.deletedAt),
        audienceSql("agents", sql`${userId}::text`),
      ),
    );
}
export async function projectPolicies(db: Database, userId: string, orgId: string) {
  const rows = await db
    .select({ policy: policies })
    .from(policies)
    .innerJoin(
      projects,
      and(eq(projects.orgId, policies.orgId), eq(projects.id, policies.projectId), isNull(projects.archivedAt)),
    )
    .where(scope(policies, userId, orgId));
  if (!rows.length) return [];
  const available = await roster(db, userId, orgId);
  return rows.map(({ policy: { projectId, agentIds, groupIds, order, concurrency } }) => {
    const memberIds = available
      .filter(
        (a) =>
          (!agentIds.length && !groupIds.length) || agentIds.includes(a.id) || (a.group && groupIds.includes(a.group)),
      )
      .map((a) => a.id);
    return { projectId, agentIds, groupIds, memberIds, order, concurrency };
  });
}
export async function configure(db: Database, userId: string, orgId: string, input: Configure) {
  const { projectId, order, concurrency } = input;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16 || !["manual", "fifo"].includes(order))
    throw new ValidationError("Invalid queue settings");
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.orgId, orgId), isNull(projects.archivedAt)))
    .for("share");
  if (!project) throw new NotFoundError("Project not found");
  const agentIds = [...new Set(input.agentIds)],
    groupIds = [...new Set(input.groupIds)];
  const available = new Set((await roster(db, userId, orgId)).map((a) => a.id));
  const groups = await db
    .select({ id: agentGroups.id })
    .from(agentGroups)
    .where(and(eq(agentGroups.orgId, orgId), inArray(agentGroups.id, groupIds)));
  if (agentIds.some((id) => !available.has(id)) || groups.length !== groupIds.length)
    throw new NotFoundError("Team member or group not found");
  const fields = { agentIds, groupIds, order, concurrency };
  await db
    .insert(policies)
    .values({ orgId, userId, projectId, ...fields })
    .onConflictDoUpdate({ target: [policies.orgId, policies.userId, policies.projectId], set: fields });
}
export type AgentLimit = { action: "agentLimit"; agentId: string; maxProjects: number };
export async function setAgentLimit(db: Database, userId: string, orgId: string, { agentId, maxProjects }: AgentLimit) {
  if (!Number.isInteger(maxProjects) || maxProjects < 1 || maxProjects > 16)
    throw new ValidationError("Invalid project limit");
  if (!(await roster(db, userId, orgId)).some((agent) => agent.id === agentId))
    throw new NotFoundError("Agent not found");
  await db
    .insert(limits)
    .values({ orgId, userId, agentId, maxProjects })
    .onConflictDoUpdate({ target: [limits.orgId, limits.userId, limits.agentId], set: { maxProjects } });
}

// Only distinct projects consume agent slots. Paused or inaccessible executions still reserve their slots.
export async function admission(db: Database, userId: string, orgId: string) {
  const configured = await db
    .select({ agentId: limits.agentId, maxProjects: limits.maxProjects })
    .from(limits)
    .where(scope(limits, userId, orgId));
  const active = await db
    .select({ agentId: m.agentId, projectId: q.projectId })
    .from(q)
    .innerJoin(m, and(eq(m.id, q.missionId), eq(m.orgId, q.orgId), eq(m.ownerId, q.userId)))
    .where(and(scope(q, userId, orgId), inArray(m.status, ["active", "paused", "awaiting_close"])));
  const projectsByAgent = new Map<string, Set<string>>();
  const occupied = new Map<string, number>();
  for (const { agentId, projectId } of active) {
    const ids = projectsByAgent.get(agentId) ?? new Set<string>();
    ids.add(projectId);
    projectsByAgent.set(agentId, ids);
    occupied.set(projectId, (occupied.get(projectId) ?? 0) + 1);
  }
  const max = new Map(configured.map((row) => [row.agentId, row.maxProjects]));
  const visible = new Set((await roster(db, userId, orgId)).map((a) => a.id));
  const agentLimits = configured
    .filter((row) => visible.has(row.agentId))
    .map((row) => ({ ...row, activeProjects: projectsByAgent.get(row.agentId)?.size ?? 0 }));
  const policies = await projectPolicies(db, userId, orgId);
  const byProject = new Map(policies.map((p) => [p.projectId, p]));
  const seen = new Set<string>();
  // Call only for readable proposals, in their project queue order.
  function blockedBy(projectId: string, agentId: string): "team" | "agent" | "capacity" | "order" | undefined {
    const policy = byProject.get(projectId);
    if (!visible.has(agentId) || (policy && !policy.memberIds.includes(agentId))) return "team";
    const assigned = projectsByAgent.get(agentId);
    if (assigned && !assigned.has(projectId) && assigned.size >= (max.get(agentId) ?? Infinity)) return "agent";
    if (!policy) return;
    if ((occupied.get(projectId) ?? 0) >= policy.concurrency) return "capacity";
    if (seen.has(projectId)) return "order";
    seen.add(projectId);
  }
  return { agentLimits, policies, blockedBy };
}
export const queueRank = sql`coalesce(${q.manualPosition},${q.position})`;
export const queuePosition = sql`case when ${policies.order}='manual' then ${queueRank} else ${q.position} end`;
function projectRows(db: Database, userId: string, orgId: string, projectId: string) {
  return db
    .select({
      id: m.id,
      agentId: m.agentId,
      status: m.status,
      channelId: m.channelId,
      rank: queueRank.mapWith(BigInt),
      position: q.position,
    })
    .from(q)
    .innerJoin(m, and(eq(m.id, q.missionId), eq(m.orgId, q.orgId), eq(m.ownerId, q.userId)))
    .where(
      and(
        scope(q, userId, orgId),
        eq(q.projectId, projectId),
        inArray(m.status, ["proposed", "active", "paused", "awaiting_close"]),
      ),
    );
}
/** List, move and admission must agree on which proposals the owner can see. */
export async function readableRows<T extends { channelId: string }>(
  db: Database,
  userId: string,
  orgId: string,
  rows: T[],
) {
  const visible = new Map<string, boolean>();
  for (const { channelId } of rows) {
    if (visible.has(channelId)) continue;
    try {
      const { membership } = await requireChannelAccess(db, userId, orgId, channelId);
      visible.set(channelId, can(membership, "read"));
    } catch (error) {
      if (!(error instanceof NotFoundError || error instanceof ForbiddenError)) throw error;
      visible.set(channelId, false);
    }
  }
  return rows.filter((row) => visible.get(row.channelId));
}

export async function move(db: Database, userId: string, orgId: string, input: Move) {
  const policy = (await projectPolicies(db, userId, orgId)).find((p) => p.projectId === input.projectId);
  if (policy?.order !== "manual") throw new ConflictError("Manual ordering required");
  const rows = await readableRows(
    db,
    userId,
    orgId,
    (await projectRows(db, userId, orgId, input.projectId).orderBy(asc(queueRank))).filter(
      (r) => r.status === "proposed",
    ),
  );
  const idx = rows.findIndex((r) => r.id === input.missionId);
  const current = rows[idx],
    other = rows[idx + (input.direction === "up" ? -1 : 1)];
  if (!current || !other) throw new NotFoundError("Queue entry not found");
  for (const [id, rank] of [
    [current.id, other.rank],
    [other.id, current.rank],
  ] as const) {
    await db
      .update(q)
      .set({ manualPosition: rank })
      .where(and(scope(q, userId, orgId), eq(q.missionId, id), eq(q.projectId, input.projectId)));
  }
}
export async function guardTeam(db: Database, userId: string, orgId: string, projectId: string, agentId: string) {
  const policy = (await projectPolicies(db, userId, orgId)).find((p) => p.projectId === projectId);
  if (policy && !policy.memberIds.includes(agentId)) throw new ForbiddenError("This agent is outside the project team");
  return policy;
}
export async function guardLaunch(
  db: Database,
  userId: string,
  orgId: string,
  mission: typeof m.$inferSelect,
  actorId = userId,
) {
  if (mission.ownerId !== userId || mission.orgId !== orgId) throw new ForbiddenError();
  const [entry] = await db
    .select({ projectId: q.projectId, name: projects.name, archived: projects.archivedAt })
    .from(q)
    .innerJoin(projects, and(eq(projects.orgId, q.orgId), eq(projects.id, q.projectId)))
    .where(and(scope(q, userId, orgId), eq(q.missionId, mission.id)))
    .for("share");
  const binding = await cookingScope(db, mission);
  if (binding.cookingMissionId && actorId !== userId) throw new ForbiddenError();
  if (!entry) {
    if (binding.cookingMissionId) {
      const [configured] = await db
        .select({ id: policies.projectId })
        .from(policies)
        .innerJoin(projects, and(eq(projects.id, policies.projectId), eq(projects.orgId, policies.orgId)))
        .where(and(scope(policies, userId, orgId), sql`lower(${projects.name})=${mission.repoDir}`))
        .limit(1);
      const [limited] = await db
        .select({ id: limits.agentId })
        .from(limits)
        .where(and(scope(limits, userId, orgId), eq(limits.agentId, mission.agentId)));
      const folders = schema.cookingFolders;
      const [bound] = await db
        .select({ id: folders.projectId })
        .from(folders)
        .where(and(eq(folders.userId, userId), eq(folders.orgId, orgId), eq(folders.folderId, mission.repoDir ?? "")))
        .limit(1);
      if (configured || limited || bound || isCatalogFolder(mission.repoDir))
        throw new ConflictError("Add the proposal to its project queue before starting");
    }
    return;
  }
  if (entry.archived) throw new ConflictError("Project archived");
  const { membership } = await requireChannelAccess(db, userId, orgId, mission.channelId);
  if (!can(membership, "read")) throw new ForbiddenError();
  if (
    binding.cookingMissionId &&
    mission.repoDir !== (await cookingFolder(db, orgId, userId, entry.projectId, entry.name))
  )
    throw new ConflictError("Project folder mismatch", "mission.bad_folder");
  const policy = await guardTeam(db, userId, orgId, entry.projectId, mission.agentId);
  if (policy && actorId !== userId) throw new ForbiddenError();
  // A paused mission retains its capacity reservation and is not a new proposal.
  if (mission.status === "paused") return;
  const rows = await projectRows(db, userId, orgId, entry.projectId).orderBy(
    asc(policy?.order === "manual" ? queueRank : q.position),
  );
  const proposals = await readableRows(
    db,
    userId,
    orgId,
    rows.filter((r) => r.status === "proposed"),
  );
  const state = await admission(db, userId, orgId);
  for (const row of proposals) {
    const reason = state.blockedBy(entry.projectId, row.agentId);
    if (row.id !== mission.id) continue;
    if (reason === "team") throw new ForbiddenError("Agent unavailable");
    if (reason === "agent") throw new ConflictError("Agent is at project capacity");
    if (reason === "capacity") throw new ConflictError("Project is at capacity");
    if (reason === "order") throw new ConflictError("Start the first proposal in the project queue");
    return;
  }
  throw new ConflictError("Proposal unavailable");
}
