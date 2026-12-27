import {
  MISSION_GIT_LIMITS,
  MISSION_GIT_PROTOCOL,
  type MissionGitChanges,
  type MissionGitDiff,
  type MissionGitRequest,
  parseMissionGitChanges,
} from "@dougbot/adapters/machine-protocol";
import { eq, schema } from "@dougbot/db";
import { BRAND_NAME } from "@dougbot/i18n/brand";
import { getAgentCached } from "../agents";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../errors";
import { agentCommitEmail } from "../git/credential";
import { type MachineGitDeps, machineGitSetup } from "../git/machine";
import { agentCoAuthorLine, coAuthorOf, creditedMessage } from "../git/signature";
import { MachineRequestError } from "../machine-hub";
import { localProject, mainTurnRunning, writeItemLive } from "../mission-worktree";
import {
  agentAnswers,
  type MissionDeps,
  type MissionRole,
  type MissionRow,
  publishMissionEvent,
  recordMissionEvent,
  requireAct,
  requireMission,
  requireOpen,
} from "../missions";
import { assertDevSingleWriter, cachedLiveExternalSession } from "./bridge";
import { auditDev, type DevGitHubDeps, devGitHub } from "./github";

/**
 * A mission's own folder as the DEV area shows it (docs/adr/doug-0217-dev-area.md): what changed since the mission
 * started, each file's patch, and the few things a person does there with their own hands (change a value, take a file
 * back, commit, push). Nothing is written while the agent is writing: its commit takes every change in the folder.
 */

export interface DevDeps {
  missions: MissionDeps;
  github: DevGitHubDeps;
  /** Our address and secret: the computer's credential on the git proxy. */
  git: { publicUrl: string; secret: string };
}

/** Why there is no folder to read now; `ready` when there is. */
export type DevFolderState =
  | "ready"
  /** Proposed: its copy of the project is made at Start. */
  | "not_started"
  | "preparing"
  | "failed"
  /** The mission ended and its folder was removed. */
  | "removed"
  /** The project's folder has no git. */
  | "no_git"
  | "no_computer"
  | "offline"
  /** The runner there is older than protocol 88. */
  | "outdated"
  /** The computer answered, and couldn't read it (`why`). */
  | "unreadable";

export interface DevChanges {
  state: DevFolderState;
  why: string | null;
  changes: MissionGitChanges | null;
  /** The mission's own copy of the project, from the agent's folder; null until it is there. */
  dir: string | null;
  /** The agent is working in the folder now: people only read. */
  busy: boolean;
}

export interface DevMission {
  mission: MissionRow;
  role: MissionRole;
}

/** The mission, for who may read its code: who takes part, or could ask its agent to show it. */
export async function devMission(deps: DevDeps, userId: string, orgId: string, missionId: string): Promise<DevMission> {
  const { mission, role, isAdmin } = await requireMission(deps.missions, userId, orgId, missionId);
  if (role === "none" && !isAdmin && !(await agentAnswers(deps.missions.db, mission, userId))) {
    throw new ForbiddenError("Only who works with this agent sees its code", "dev.not_allowed");
  }
  return { mission, role };
}

/** The same, for who may change it. */
export async function devActor(deps: DevDeps, userId: string, orgId: string, missionId: string) {
  const at = await devMission(deps, userId, orgId, missionId);
  requireAct(at.role, "change this code");
  return at;
}

async function folderState(deps: DevDeps, mission: MissionRow): Promise<Exclude<DevFolderState, "unreadable">> {
  if (mission.worktreeState === "removed") return "removed";
  if (mission.worktreeState === "preparing") return "preparing";
  if (mission.worktreeState === "failed") return "failed";
  if (mission.worktreeState === "none" || mission.worktreePath === null) return "not_started";
  if (!mission.branch) return "no_git";
  const hub = deps.missions.hub;
  const status = hub && mission.machineId ? await hub.status(mission.machineId).catch(() => null) : null;
  if (!status || status.orgId !== mission.orgId) return "no_computer";
  if (!status.online) return "offline";
  return status.protocol < MISSION_GIT_PROTOCOL ? "outdated" : "ready";
}

/** The agent's main session, a write item, or a live Orca/T3 Code session is in the folder now. */
export async function devBusy(deps: DevDeps, mission: MissionRow) {
  const [item, turn] = await Promise.all([
    writeItemLive(deps.missions.db, mission.id),
    mainTurnRunning(deps.missions.db, mission),
  ]);
  return item || turn || Boolean(cachedLiveExternalSession(mission.id));
}

export type GitAction =
  Exclude<MissionGitRequest, { action: "projects" }> extends infer R
    ? R extends unknown
      ? Omit<R, "path">
      : never
    : never;

const STATE_ERRORS: Record<Exclude<DevFolderState, "ready" | "unreadable">, string> = {
  not_started: "The mission hasn't started",
  preparing: "The mission's copy of the project is being prepared",
  failed: "The mission's copy of the project couldn't be prepared",
  removed: "The mission ended and its folder was removed",
  no_git: "The project's folder has no git",
  no_computer: "The mission has no computer",
  offline: "The mission's computer is offline",
  outdated: "The mission's computer needs the app's update",
};

async function scopeOf(deps: DevDeps, mission: MissionRow) {
  const agent = await getAgentCached(deps.missions.db, mission.orgId, mission.agentId);
  if (!agent) throw new NotFoundError("The mission's agent is gone", "mission.not_found");
  return { agent, scope: { id: agent.id, handle: agent.handle, name: agent.name } };
}

/** One `mission.git` on the mission's computer; the runner's refusals as the errors the apps explain. */
export async function missionGitCall(
  deps: DevDeps,
  mission: MissionRow,
  request: GitAction,
  timeoutMs = 60_000,
  knownState?: Exclude<DevFolderState, "unreadable">,
) {
  const state = knownState ?? (await folderState(deps, mission));
  // Its branch is in the person's project: brought in after the copy is gone too.
  const ended = state === "removed" && request.action === "land";
  if (state !== "ready" && !ended)
    throw new ConflictError(STATE_ERRORS[state as keyof typeof STATE_ERRORS], `dev.${state}`);
  const { scope } = await scopeOf(deps, mission);
  const hub = deps.missions.hub as NonNullable<MissionDeps["hub"]>;
  try {
    return await hub.call(
      mission.machineId as string,
      { op: "mission.git", agent: scope, path: mission.worktreePath as string, ...request },
      { timeoutMs },
    );
  } catch (error) {
    if (!(error instanceof MachineRequestError)) throw error;
    const why = error.message.replace(/\s+/g, " ").slice(0, 300);
    if (error.code === "stale") throw new ConflictError(why, "dev.stale");
    if (error.code === "timeout") throw new ConflictError("The computer took too long to answer", "dev.timeout");
    throw new ConflictError(why, "dev.folder", { why });
  }
}

const baseOf = (mission: MissionRow) => ({
  ...(mission.baseSha ? { base: mission.baseSha } : {}),
  ...(mission.baseBranch ? { baseBranch: mission.baseBranch } : {}),
});

/** Keeps the repository the folder says it is, for the list and for GitHub's webhooks. */
async function keepRepo(deps: DevDeps, mission: MissionRow, repo: string | null) {
  if (!repo || repo === mission.devRepo) return;
  mission.devRepo = repo;
  await deps.missions.db.update(schema.missions).set({ devRepo: repo }).where(eq(schema.missions.id, mission.id));
}

export async function readChanges(deps: DevDeps, mission: MissionRow): Promise<DevChanges> {
  const [state, busy] = await Promise.all([folderState(deps, mission), devBusy(deps, mission)]);
  if (state !== "ready") return { state, why: null, changes: null, dir: null, busy };
  const dir = mission.worktreePath;
  try {
    const changes = parseMissionGitChanges(
      await missionGitCall(
        deps,
        mission,
        {
          action: "changes",
          ...baseOf(mission),
          ...(localProject(mission) ? { project: mission.repoDir } : {}),
        },
        60_000,
        state,
      ),
    );
    if (!changes) return { state: "unreadable", why: null, changes: null, dir, busy };
    await keepRepo(deps, mission, changes.repo);
    return { state: "ready", why: null, changes, dir, busy };
  } catch (error) {
    if (!(error instanceof ConflictError)) throw error;
    return { state: "unreadable", why: error.message, changes: null, dir, busy };
  }
}

/** `GET …/dev/missions/{id}/changes`. */
export async function getDevChanges(deps: DevDeps, userId: string, orgId: string, missionId: string) {
  return readChanges(deps, (await devMission(deps, userId, orgId, missionId)).mission);
}

/** `GET …/dev/missions/{id}/diff`: the whole patch, or one file's. */
export async function getDevDiff(
  deps: DevDeps,
  userId: string,
  orgId: string,
  missionId: string,
  file?: string,
): Promise<MissionGitDiff> {
  const { mission } = await devMission(deps, userId, orgId, missionId);
  const { diff } = await missionGitCall(deps, mission, {
    action: "diff",
    ...baseOf(mission),
    ...(file ? { file } : {}),
  });
  return {
    patch: typeof diff?.patch === "string" ? diff.patch.slice(0, MISSION_GIT_LIMITS.patch) : "",
    truncated: diff?.truncated === true,
  };
}

export async function writable(deps: DevDeps, userId: string, orgId: string, missionId: string) {
  const { mission } = await devActor(deps, userId, orgId, missionId);
  requireOpen(mission);
  return mission;
}

export const codeChanged = (deps: DevDeps, mission: MissionRow) => publishMissionEvent(deps.missions, mission, "code");

/** `POST …/dev/missions/{id}/edit`: one value on one line, only while the line still holds it. */
export async function editDevValue(
  deps: DevDeps,
  userId: string,
  orgId: string,
  missionId: string,
  edit: { file: string; line: number; column: number; from: string; to: string },
) {
  const mission = await writable(deps, userId, orgId, missionId);
  await assertDevSingleWriter(deps, mission, userId, async () => {
    await missionGitCall(deps, mission, { action: "edit", ...edit });
  });
  await auditDev(deps.missions.db, mission, userId, "dev.edited", { file: edit.file, line: edit.line });
  await recordMissionEvent(deps.missions.db, mission, "dev_edited", { by: userId, file: edit.file, line: edit.line });
  await codeChanged(deps, mission);
}

/** `POST …/dev/missions/{id}/discard`: files back to the last commit. */
export async function discardDevFiles(
  deps: DevDeps,
  userId: string,
  orgId: string,
  missionId: string,
  files: string[],
) {
  const mission = await writable(deps, userId, orgId, missionId);
  await assertDevSingleWriter(deps, mission, userId, async () => {
    await missionGitCall(deps, mission, { action: "discard", files });
  });
  await auditDev(deps.missions.db, mission, userId, "dev.discarded", {
    files: files.slice(0, 20),
    count: files.length,
  });
  await codeChanged(deps, mission);
}

const machineGit = (deps: DevDeps): MachineGitDeps => ({
  db: deps.missions.db,
  hub: deps.missions.hub as NonNullable<MissionDeps["hub"]>,
  git: deps.git,
  github: deps.github.app ? { app: deps.github.app, http: deps.github.http } : null,
});

/** Who signs a commit made from the DEV area: the agent, as its own commits are; never a person's address. */
async function commitAuthorFor(
  deps: DevDeps,
  mission: MissionRow,
  agent: { id: string; name: string; handle: string },
  scope: { id: string; handle: string; name: string },
) {
  const setup = await machineGitSetup(
    machineGit(deps),
    mission.orgId,
    agent.id,
    mission.machineId as string,
    scope,
  ).catch(() => null);
  return (
    setup?.author ?? {
      name: `${agent.name} (${BRAND_NAME})`,
      email: agentCommitEmail(deps.git.publicUrl, agent.handle),
    }
  );
}

export async function commitWith(deps: DevDeps, mission: MissionRow, userId: string, message: string) {
  const { agent, scope } = await scopeOf(deps, mission);
  // The person pressed it: credited when they linked GitHub to their sign-in, as on the agent's own commits.
  const [agentCredit, userCredit, author] = await Promise.all([
    agentCoAuthorLine(deps.missions.db, mission.orgId, agent),
    coAuthorOf({ db: deps.missions.db, http: deps.github.http }, userId).catch(() => null),
    commitAuthorFor(deps, mission, agent, scope),
  ]);
  await missionGitCall(deps, mission, {
    action: "commit",
    message: creditedMessage(message, ...[agentCredit, userCredit].filter((c): c is string => c !== null)),
    author,
  });
}

/** The branch to GitHub through our proxy, or GitHub's news into the folder. */
export async function syncBranch(deps: DevDeps, mission: MissionRow, action: "push" | "pull", repo: string) {
  // Says the real reason (not connected, not this agent's repository, no scope) before anything goes to the computer.
  await devGitHub(deps.github, mission, repo, action === "push" ? "push" : "read");
  const { agent, scope } = await scopeOf(deps, mission);
  const setup = await machineGitSetup(machineGit(deps), mission.orgId, agent.id, mission.machineId as string, scope);
  if (!setup?.proxy) {
    throw new ConflictError("This computer can't reach GitHub for this agent", "dev.github_no_access");
  }
  await missionGitCall(
    deps,
    mission,
    { action, branch: mission.branch as string, repo, proxy: setup.proxy },
    6 * 60_000,
  );
}

/**
 * `POST …/dev/missions/{id}/commit`: every change in the folder as one commit of the mission's branch, and (`push`)
 * the branch to GitHub. With nothing to commit and `push`, only pushes.
 */
export async function commitDevChanges(
  deps: DevDeps,
  userId: string,
  orgId: string,
  missionId: string,
  input: { message?: string | null; push?: boolean },
): Promise<DevChanges & { pushed: boolean }> {
  const mission = await writable(deps, userId, orgId, missionId);
  return assertDevSingleWriter(deps, mission, userId, async () => {
    const before = await readChanges(deps, mission);
    if (!before.changes) throw new ConflictError(before.why ?? "The folder can't be read now", `dev.${before.state}`);
    const { changes } = before;
    if (changes.branch !== mission.branch) {
      throw new ConflictError(`The folder is on ${changes.branch || "no branch"}`, "dev.other_branch");
    }
    const loose = changes.files.some((f) => f.loose);
    if (!loose && !input.push) throw new ConflictError("There is nothing to commit", "dev.nothing");
    if (input.push && !changes.repo) throw new ConflictError("This project isn't on GitHub", "dev.no_repo");
    const message = (input.message ?? "").trim().slice(0, MISSION_GIT_LIMITS.message) || mission.title;
    if (!message) throw new ValidationError("A commit needs a message");
    if (loose) {
      await commitWith(deps, mission, userId, message);
      await auditDev(deps.missions.db, mission, userId, "dev.committed", { branch: changes.branch });
      await recordMissionEvent(deps.missions.db, mission, "dev_committed", { by: userId });
    }
    if (input.push && changes.repo) {
      try {
        await syncBranch(deps, mission, "push", changes.repo);
      } catch (error) {
        // The commit is made whatever the push met: the screens show it, and the push is tried again.
        await codeChanged(deps, mission);
        throw error;
      }
      await auditDev(deps.missions.db, mission, userId, "dev.pushed", { branch: changes.branch, repo: changes.repo });
    }
    await codeChanged(deps, mission);
    return { ...(await readChanges(deps, mission)), pushed: input.push === true };
  });
}
