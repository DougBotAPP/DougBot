import {
  LOCAL_PROJECT_PROTOCOL,
  type LocalProject,
  type MissionLand,
  parseLocalProjects,
  parseMissionLand,
} from "@dougbot/adapters/machine-protocol";
import { getAgentCached } from "../agents";
import { ConflictError, ForbiddenError, NotFoundError } from "../errors";
import { agentFolders } from "../machine-access";
import { MachineRequestError } from "../machine-hub";
import { getMachine } from "../machines";
import { localProject } from "../mission-worktree";
import { type MissionRow, recordMissionEvent, requireOpen } from "../missions";
import { can, requirePermission } from "../organizations";
import {
  codeChanged,
  commitWith,
  type DevChanges,
  type DevDeps,
  devActor,
  devBusy,
  missionGitCall,
  readChanges,
} from "./folder";
import { auditDev } from "./github";

/**
 * A project in a folder of the person's own computer (docs/adr/doug-0220-local-folder-and-cli.md): which there are, and
 * the mission's branch brought into the person's checkout. The folder was allowed on the computer itself, for one
 * agent; the mission works in a copy, and only a person's press changes anything in the folder.
 */

export type DevLocalState =
  | "ready"
  /** The agent has no computer. */
  | "no_computer"
  /** It is someone else's: only who connected it, or an admin, sees its folders. */
  | "not_yours"
  | "offline"
  /** The runner there is older than protocol 90. */
  | "outdated";

export interface DevLocalProjects {
  state: DevLocalState;
  /** `system`: the folders there are allowed by its administrator. */
  computer: { id: string; name: string; os: string; kind: string; system: boolean } | null;
  /** The folders allowed for this agent there. */
  folders: string[];
  projects: LocalProject[];
}

async function agentComputer(deps: DevDeps, userId: string, orgId: string, agentId: string) {
  const { db, hub } = deps.missions;
  const [membership, agent] = await Promise.all([
    requirePermission(db, userId, orgId, "read"),
    getAgentCached(db, orgId, agentId),
  ]);
  if (!agent || agent.archivedAt) throw new NotFoundError("Agent not found");
  const machine = agent.machineId ? await getMachine(db, orgId, agent.machineId) : null;
  const status = machine && hub ? await hub.status(machine.id).catch(() => null) : null;
  return { agent, machine, status, mine: machine?.pairedByUserId === userId || can(membership, "configure") };
}

/** `GET …/dev/projects`: the projects in the folders allowed for this agent, or the one `at` is in. */
export async function listDevProjects(
  deps: DevDeps,
  userId: string,
  orgId: string,
  input: { agentId: string; at?: string | null },
): Promise<DevLocalProjects> {
  const { agent, machine, status, mine } = await agentComputer(deps, userId, orgId, input.agentId);
  const none = (state: DevLocalState): DevLocalProjects => ({ state, computer: null, folders: [], projects: [] });
  if (!machine) return none("no_computer");
  if (!mine) return none("not_yours");
  const known = {
    computer: {
      id: machine.id,
      name: machine.name,
      os: machine.os,
      kind: machine.kind,
      system: machine.executors?.mode === "system",
    },
    folders: agentFolders(machine.access, agent.id),
    projects: [],
  };
  if (!status?.online) return { ...known, state: "offline" };
  if (status.protocol < LOCAL_PROJECT_PROTOCOL) return { ...known, state: "outdated" };
  if (known.folders.length === 0) return { ...known, state: "ready" };
  const hub = deps.missions.hub as NonNullable<DevDeps["missions"]["hub"]>;
  try {
    const reply = await hub.call(
      machine.id,
      {
        op: "mission.git",
        agent: { id: agent.id, handle: agent.handle, name: agent.name },
        action: "projects",
        ...(input.at ? { at: input.at } : {}),
      },
      { timeoutMs: 30_000 },
    );
    return { ...known, state: "ready", projects: parseLocalProjects(reply) };
  } catch (error) {
    if (!(error instanceof MachineRequestError)) throw error;
    const why = error.message.replace(/\s+/g, " ").slice(0, 300);
    throw new ConflictError(why, "dev.folder", { why });
  }
}

/** The project of a new request in a folder of the computer, found there before anything is posted. */
export async function devLocalProject(
  deps: DevDeps,
  userId: string,
  orgId: string,
  input: { agentId: string; folder: string },
): Promise<{ repo: string | null; repoDir: string }> {
  const found = await listDevProjects(deps, userId, orgId, { agentId: input.agentId, at: input.folder });
  const computer = found.computer?.name ?? "";
  if (found.state === "no_computer") throw new ConflictError("This agent has no computer", "mission.no_computer");
  if (found.state === "not_yours") {
    throw new ForbiddenError("Only who connected this computer can work on its folders", "dev.not_your_computer");
  }
  if (found.state === "offline") {
    throw new ConflictError(`The computer ${computer} is offline`, "mission.computer_offline", { computer });
  }
  if (found.state === "outdated") {
    throw new ConflictError(`${computer} needs the app's update`, "mission.folder_outdated", { computer });
  }
  const [project] = found.projects;
  if (!project) {
    throw new ConflictError(
      `${input.folder} has no git project in a folder allowed for this agent on ${computer}`,
      "mission.folder_not_allowed",
      { computer, folder: input.folder },
    );
  }
  return { repo: project.repo, repoDir: project.path };
}

/** Who may change the project's folder: the computer's owner or an admin, besides deciding in the mission. */
async function landing(deps: DevDeps, userId: string, orgId: string, missionId: string): Promise<MissionRow> {
  const { mission } = await devActor(deps, userId, orgId, missionId);
  if (!localProject(mission) || !mission.branch) {
    throw new ConflictError("This project isn't a folder of the computer", "dev.not_local");
  }
  const [membership, machine] = await Promise.all([
    requirePermission(deps.missions.db, userId, orgId, "read"),
    mission.machineId ? getMachine(deps.missions.db, orgId, mission.machineId) : Promise.resolve(null),
  ]);
  if (!machine) throw new ConflictError("The mission has no computer", "dev.no_computer");
  if (machine.pairedByUserId !== userId && !can(membership, "configure")) {
    throw new ForbiddenError("Only who connected this computer can change its folders", "dev.not_your_computer");
  }
  if (machine.protocol < LOCAL_PROJECT_PROTOCOL) {
    throw new ConflictError("The mission's computer needs the app's update", "dev.outdated");
  }
  return mission;
}

/**
 * `POST …/dev/missions/{id}/land`: the mission's work into the branch the person has checked out in their folder. What
 * no commit has is committed first; a conflict or changes of theirs in the way leave the folder as it was and say so.
 */
export async function landDevBranch(
  deps: DevDeps,
  userId: string,
  orgId: string,
  missionId: string,
): Promise<DevChanges & { land: MissionLand }> {
  const { db } = deps.missions;
  const mission = await landing(deps, userId, orgId, missionId);
  if (mission.worktreeState !== "removed") {
    requireOpen(mission);
    if (await devBusy(deps, mission)) {
      throw new ConflictError("The agent is working in this folder now", "dev.busy");
    }
    const before = await readChanges(deps, mission);
    if (!before.changes) throw new ConflictError(before.why ?? "The folder can't be read now", `dev.${before.state}`);
    if (before.changes.branch !== mission.branch) {
      throw new ConflictError(`The folder is on ${before.changes.branch || "no branch"}`, "dev.other_branch");
    }
    if (before.changes.files.some((f) => f.loose)) {
      await commitWith(deps, mission, userId, mission.title);
      await Promise.all([
        auditDev(db, mission, userId, "dev.committed", { branch: mission.branch }),
        recordMissionEvent(db, mission, "dev_committed", { by: userId }),
      ]);
    }
  }
  const { land: reply } = await missionGitCall(
    deps,
    mission,
    { action: "land", project: mission.repoDir, branch: mission.branch as string },
    120_000,
  );
  const land = parseMissionLand({ land: reply });
  if (!land) throw new ConflictError("The computer didn't say how it went", "dev.folder", { why: "" });
  const [, , , changes] = await Promise.all([
    land.state === "landed"
      ? auditDev(db, mission, userId, "dev.landed", { branch: mission.branch, into: land.branch })
      : Promise.resolve(),
    land.state === "landed"
      ? recordMissionEvent(db, mission, "dev_landed", { by: userId, into: land.branch })
      : Promise.resolve(),
    codeChanged(deps, mission),
    readChanges(deps, mission),
  ]);
  return { ...changes, land };
}
