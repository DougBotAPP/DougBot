import { and, asc, type Database, eq, inArray, isNull, or, schema } from "@dougbot/db";
import { requireChannelAccess } from "../channels";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../errors";
import { type MissionDeps, requireMission } from "../missions";
import { can, requirePermission } from "../organizations";
import { cookingConfig } from "./cooking-target";
import { type CrewSetting, crewModels, type Specialty, specialties, specialty } from "./crew";
import { canUseCrewJev, validRouting } from "./crew-routing";
import { cookingDirectories, cookingFolder } from "./folders";
import {
  type AgentLimit,
  admission,
  type Configure,
  configure,
  guardTeam,
  lockCooking,
  type Move,
  move,
  queuePosition,
  readableRows,
  setAgentLimit,
} from "./teams";

const { cookingQueue: queue, missions, issueProjects: projects } = schema;
type Change =
  | AgentLimit
  | Configure
  | Move
  | {
      action: "add";
      missionId: string;
      projectId: string;
      autoCrew?: boolean;
      crewSettings?: CrewSetting[];
      crew?: string[];
    }
  | { action: "remove"; missionId: string };

/** Let's Get Cooking is personal planning. A task project is never a repository grant. */
export async function cookingQueue(db: Database, userId: string, orgId: string, judge?: MissionDeps["judge"]) {
  await requirePermission(db, userId, orgId, "read");
  const rows = await db
    .select({
      agentId: missions.agentId,
      autoCrew: queue.autoCrew,
      crew: queue.crew,
      crewSettings: queue.crewSettings,
      consulted: queue.consulted,
      status: missions.status,
      missionId: missions.id,
      title: missions.title,
      channelId: missions.channelId,
      threadId: missions.threadRootId,
      projectId: projects.id,
    })
    .from(missions)
    .leftJoin(queue, and(eq(queue.orgId, missions.orgId), eq(queue.userId, userId), eq(queue.missionId, missions.id)))
    .leftJoin(
      projects,
      and(eq(projects.orgId, missions.orgId), eq(projects.id, queue.projectId), isNull(projects.archivedAt)),
    )
    .where(
      and(
        eq(missions.orgId, orgId),
        eq(missions.ownerId, userId),
        or(
          eq(missions.status, "proposed"),
          and(eq(queue.userId, userId), inArray(missions.status, ["active", "paused", "awaiting_close"])),
        ),
      ),
    )
    .leftJoin(
      schema.cookingPolicies,
      and(
        eq(schema.cookingPolicies.orgId, queue.orgId),
        eq(schema.cookingPolicies.userId, queue.userId),
        eq(schema.cookingPolicies.projectId, queue.projectId),
      ),
    )
    .orderBy(asc(queuePosition), asc(missions.id));
  const state = await admission(db, userId, orgId);
  const config = cookingConfig();
  const items: {
    autoCrew?: boolean;
    crew?: Specialty[];
    crewSettings?: CrewSetting[];
    consulted?: Specialty[];
    blockedBy?: ReturnType<typeof state.blockedBy>;
    missionId: string;
    title: string;
    channelId: string;
    threadId: string;
    projectId: string;
  }[] = [];
  const executions: ((typeof items)[number] & { status: "active" | "paused" | "awaiting_close" })[] = [];
  const candidates: { missionId: string; title: string }[] = [];
  for (const row of await readableRows(db, userId, orgId, rows)) {
    const { status, agentId, autoCrew, crew, crewSettings, consulted, ...base } = row;
    const item =
      autoCrew || crew?.length
        ? {
            ...base,
            ...(autoCrew ? { autoCrew: true } : {}),
            ...(crewSettings?.length ? { crewSettings } : {}),
            crew: crew?.filter(specialty) ?? [],
            consulted: consulted?.filter(specialty) ?? [],
          }
        : base;
    if (status !== "proposed") {
      if (row.projectId && (status === "active" || status === "paused" || status === "awaiting_close"))
        executions.push({ ...item, projectId: row.projectId, status });
      continue;
    }
    if (row.projectId)
      items.push({ ...item, projectId: row.projectId, blockedBy: state.blockedBy(row.projectId, agentId) });
    else candidates.push({ missionId: row.missionId, title: row.title });
  }
  return {
    items,
    candidates,
    executions,
    ...(config?.orgId === orgId && config.ownerId === userId
      ? { crewEnabled: true, crewJev: canUseCrewJev(judge, orgId), crewModels: crewModels() }
      : {}),
    policies: state.policies,
    agentLimits: state.agentLimits,
    ...(await cookingDirectories(db, orgId, userId)),
  };
}

export async function changeCookingQueue(deps: MissionDeps, userId: string, orgId: string, change: Change) {
  return deps.db.transaction(async (db) => {
    await requirePermission(db, userId, orgId, "read");
    await lockCooking(db, userId, orgId);
    if (change.action === "agentLimit") {
      await setAgentLimit(db, userId, orgId, change);
      return cookingQueue(db, userId, orgId, deps.judge);
    }
    if (change.action === "configure" || change.action === "move") {
      if (change.action === "configure") await configure(db, userId, orgId, change);
      else await move(db, userId, orgId, change);
      return cookingQueue(db, userId, orgId, deps.judge);
    }
    // Serialize even the first two inserts, when there is no queue entry to lock.
    const [owned] = await db
      .select({ id: missions.id })
      .from(missions)
      .where(
        and(
          eq(missions.orgId, orgId),
          eq(missions.id, change.missionId),
          eq(missions.ownerId, userId),
          eq(missions.status, "proposed"),
        ),
      )
      .for("update");
    if (!owned) throw new NotFoundError("Proposal not found");
    const { mission, role } = await requireMission({ ...deps, db }, userId, orgId, owned.id);
    const { membership } = await requireChannelAccess(db, userId, orgId, mission.channelId);
    if (role !== "owner" || !can(membership, "read")) throw new ForbiddenError();
    const key = and(eq(queue.orgId, orgId), eq(queue.userId, userId), eq(queue.missionId, owned.id));
    if (change.action === "remove") await db.delete(queue).where(key);
    else {
      const [project] = await db
        .select({ id: projects.id, name: projects.name })
        .from(projects)
        .where(and(eq(projects.orgId, orgId), eq(projects.id, change.projectId), isNull(projects.archivedAt)))
        .for("share");
      if (!project) throw new NotFoundError("Project not found");
      if (
        mission.machineId === cookingConfig()?.machineId &&
        mission.repoDir !== (await cookingFolder(db, orgId, userId, project.id, project.name))
      )
        throw new ConflictError("Select the project matching the mission folder", "mission.bad_folder");
      await guardTeam(db, userId, orgId, project.id, mission.agentId);
      const [previous] = await db
        .select({ projectId: queue.projectId, archivedAt: projects.archivedAt })
        .from(queue)
        .innerJoin(projects, and(eq(projects.id, queue.projectId), eq(projects.orgId, orgId)))
        .where(key);
      if (previous && previous.projectId !== project.id) {
        if (!previous.archivedAt) throw new ConflictError("Proposal already queued in another project");
        await db.delete(queue).where(key);
      }
      const crew = change.crew ?? [];
      const crewSettings = change.crewSettings ?? [];
      if (crewSettings.length) {
        const models = crewModels();
        if (
          new Set(crewSettings.map((s) => s.specialty)).size !== crewSettings.length ||
          crewSettings.some(
            (s) =>
              !specialty(s.specialty) ||
              !validRouting(s) ||
              (!change.autoCrew && !crew.includes(s.specialty)) ||
              (s.model !== undefined && !models.includes(s.model)) ||
              (s.direction?.length ?? 0) > 800 ||
              s.direction?.includes("\0") ||
              (s.delivery !== undefined && !["advice", "code"].includes(s.delivery)) ||
              (s.effort !== undefined && !["low", "medium", "high"].includes(s.effort)),
          )
        )
          throw new ValidationError("Invalid specialist settings");
      }
      if (crew.length || change.autoCrew) {
        if (change.autoCrew && crew.length) throw new ValidationError("Choose either automatic or manual specialists");
        const config = cookingConfig();
        if (
          !config ||
          config.orgId !== orgId ||
          config.ownerId !== userId ||
          mission.machineId !== config.machineId ||
          !config.agents.includes(mission.agentId) ||
          mission.executor !== "agent" ||
          mission.brain !== "codex"
        )
          throw new ForbiddenError();
        if (crew.length > specialties.length || new Set(crew).size !== crew.length || !crew.every(specialty))
          throw new ValidationError("Select distinct specialties");
      }
      if (previous?.projectId !== project.id)
        await db.insert(queue).values({
          orgId,
          userId,
          missionId: owned.id,
          projectId: project.id,
          crew,
          crewSettings: change.crewSettings ?? (crew.length > 3 ? [] : null),
          autoCrew: change.autoCrew ?? false,
        });
    }
    return cookingQueue(db, userId, orgId, deps.judge);
  });
}

const boards = schema.cookingBoards;
type Board = Pick<typeof boards.$inferSelect, "projectId" | "revision" | "cards">;
const boardKey = (userId: string, orgId: string, projectId: string) =>
  and(eq(boards.orgId, orgId), eq(boards.userId, userId), eq(boards.projectId, projectId));

async function boardAccess(db: Database, userId: string, orgId: string, projectId: string) {
  await requirePermission(db, userId, orgId, "read");
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.orgId, orgId), eq(projects.id, projectId), isNull(projects.archivedAt)))
    .for("share");
  if (!project) throw new NotFoundError("Project not found");
}

export function cookingBoard(db: Database, userId: string, orgId: string, projectId: string): Promise<Board> {
  return db.transaction(async (tx) => {
    await boardAccess(tx, userId, orgId, projectId);
    const [board] = await tx
      .select({ revision: boards.revision, cards: boards.cards })
      .from(boards)
      .where(boardKey(userId, orgId, projectId));
    return { projectId, revision: board?.revision ?? 0, cards: board?.cards ?? [] };
  });
}

/** Private draft only. Linked missions must belong to the current member's queue for this project. */
export function saveCookingBoard(db: Database, userId: string, orgId: string, input: Board): Promise<Board> {
  return db.transaction(async (tx) => {
    const { projectId, cards, revision } = input;
    await lockCooking(tx, userId, orgId);
    await boardAccess(tx, userId, orgId, projectId);
    if (new Set(cards.map((card) => card.id)).size !== cards.length) throw new ValidationError("Duplicate card id");
    const ids = [...new Set(cards.flatMap((card) => (card.missionId ? [card.missionId] : [])))];
    if (ids.length) {
      const linked = await tx
        .select({ id: missions.id, channel: missions.channelId })
        .from(queue)
        .innerJoin(
          missions,
          and(eq(queue.orgId, missions.orgId), eq(queue.missionId, missions.id), eq(queue.userId, missions.ownerId)),
        )
        .where(
          and(
            eq(queue.orgId, orgId),
            eq(queue.userId, userId),
            eq(queue.projectId, projectId),
            inArray(queue.missionId, ids),
          ),
        )
        .for("share");
      if (linked.length !== ids.length) throw new NotFoundError("Queued mission not found");
      for (const channel of new Set(linked.map((row) => row.channel))) {
        const { membership } = await requireChannelAccess(tx, userId, orgId, channel);
        if (!can(membership, "read")) throw new ForbiddenError();
      }
    }
    const fields = { cards, revision: revision + 1 };
    const [row] =
      revision === 0
        ? await tx
            .insert(boards)
            .values({ orgId, userId, projectId, ...fields })
            .onConflictDoNothing()
            .returning({ revision: boards.revision })
        : await tx
            .update(boards)
            .set(fields)
            .where(and(boardKey(userId, orgId, projectId), eq(boards.revision, revision)))
            .returning({ revision: boards.revision });
    if (!row) throw new ConflictError("The board has changed. Reload it before saving.", "version_conflict");
    return { projectId, cards, revision: row.revision };
  });
}
