import { randomUUID } from "node:crypto";
import {
  DEV_BRIDGE_LIMITS,
  DEV_BRIDGE_PROTOCOL,
  DEV_BRIDGE_V2_PROTOCOL,
  type DevBridgeInspectReply,
  type DevBridgeOrcaAgent,
  type DevBridgeOrcaWorktree,
  type DevBridgeReadReply,
  type DevBridgeRequest,
  type DevBridgeSendMode,
  type DevBridgeSession,
  type DevBridgeStatusReply,
  type DevBridgeT3Project,
  type DevBridgeToolStatus,
  isDevBridgeOrcaAgent,
  isDevBridgeSendMode,
  parseDevBridgeAction,
  parseDevBridgeInspect,
  parseDevBridgeRead,
  parseDevBridgeStatus,
  type T3CodeAccountRef,
} from "@dougbot/adapters/machine-protocol";
import { and, type Database, desc, eq, inArray, schema, sql } from "@dougbot/db";
import { getAgentCached } from "../agents";
import { canTalkTo, speakerFor } from "../audience";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../errors";
import { MachineRequestError } from "../machine-hub";
import { computerDriving, requireComputerDriver } from "../machines";
import { mainTurnRunning, writeItemLive } from "../mission-worktree";
import {
  MISSION_LIMITS,
  type MissionRow,
  OPEN_MISSION_STATUSES,
  postMissionMessage,
  publishMissionEvent,
  recordMissionEvent,
  requireOpen,
  sendMissionMessage,
} from "../missions";
import { routineBrainOf } from "../routine-brain";
import { authorizedT3Accounts } from "../t3-code/accounts";
import { untrustedBlock } from "../untrusted";
import { type DevDeps, type DevFolderState, devActor, devMission } from "./folder";
import { auditDev } from "./github";

/**
 * ORCA and T3 Code bridge in the DEV area (docs/adr/doug-0218-orca-t3-dev-bridge.md).
 *
 * The mission stays the single authority over its worktree folder. Live state is read on demand from the computer
 * through protocol 89 (`dev.bridge`); opaque link and execution records live in `mission_events` with zero migrations.
 */

/** Only actively running or approval-waiting external sessions hold the mission's write lock. */
export const isLiveBridgeSession = (s: Pick<DevBridgeSession, "state">) =>
  s.state === "working" || s.state === "waiting";

const EXTERNAL_CACHE_TTL_MS = 10_000;
const externalLiveCache = new Map<string, { at: number; sessions: DevBridgeSession[] }>();
const missionWriteQueues = new Map<string, Promise<unknown>>();

async function withMissionQueue<T>(missionId: string, fn: () => Promise<T>): Promise<T> {
  const prev = missionWriteQueues.get(missionId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((r) => {
    release = r;
  });
  const tail = prev.then(() => current);
  missionWriteQueues.set(missionId, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (missionWriteQueues.get(missionId) === tail) missionWriteQueues.delete(missionId);
  }
}

/** Passive cache read for `devBusy` on read-only endpoints (`getDevChanges`). Writes NEVER read this cache. */
export function cachedLiveExternalSession(missionId: string): DevBridgeSession | null {
  const entry = externalLiveCache.get(missionId);
  if (!entry || Date.now() - entry.at > EXTERNAL_CACHE_TTL_MS) return null;
  return entry.sessions.find(isLiveBridgeSession) ?? null;
}

function noteExternalSessions(missionId: string, sessions: DevBridgeSession[]) {
  externalLiveCache.set(missionId, { at: Date.now(), sessions });
}

export function clearExternalSessionsCache(missionId?: string) {
  if (missionId) externalLiveCache.delete(missionId);
  else externalLiveCache.clear();
}

export interface DevComputerToolsView {
  state: "ready" | "no_computer" | "offline" | "outdated" | "unreadable";
  why: string | null;
  machineName: string | null;
  orca: DevBridgeToolStatus | null;
  t3: DevBridgeToolStatus | null;
  orcaAgents: DevBridgeOrcaAgent[];
  canDriveOrca: boolean;
}

export interface DevBridgeView {
  state: DevFolderState;
  why: string | null;
  orca: DevBridgeToolStatus | null;
  t3: DevBridgeToolStatus | null;
  worktree: DevBridgeOrcaWorktree;
  project: DevBridgeT3Project;
  sessions: DevBridgeSession[];
  orcaAgents: DevBridgeOrcaAgent[];
  canAct: boolean;
  canDriveOrca: boolean;
  activeWriter: DevBridgeSession | null;
}

const EMPTY_WORKTREE: DevBridgeOrcaWorktree = { linked: false, canActivate: false };
const EMPTY_PROJECT: DevBridgeT3Project = { linked: false };

function t3InstanceIdOf(ref: Pick<T3CodeAccountRef, "kind" | "id">): string {
  return `dougbot-${ref.kind.replace(/_/g, "-")}-${ref.id}`;
}

async function agentScopeOf(deps: DevDeps, orgId: string, agentId: string) {
  const agent = await getAgentCached(deps.missions.db, orgId, agentId);
  if (!agent || agent.archivedAt) throw new NotFoundError("The mission's agent is gone", "mission.not_found");
  return { agent, scope: { id: agent.id, handle: agent.handle, name: agent.name } };
}

async function bridgeFolderState(
  deps: DevDeps,
  mission: MissionRow,
  minProtocol = DEV_BRIDGE_PROTOCOL,
): Promise<Exclude<DevFolderState, "unreadable">> {
  if (mission.worktreeState === "removed") return "removed";
  if (mission.worktreeState === "preparing") return "preparing";
  if (mission.worktreeState === "failed") return "failed";
  if (mission.worktreeState === "none" || mission.worktreePath === null) return "not_started";
  if (!mission.branch) return "no_git";
  const hub = deps.missions.hub;
  const status = hub && mission.machineId ? await hub.status(mission.machineId).catch(() => null) : null;
  if (!status || status.orgId !== mission.orgId) return "no_computer";
  if (!status.online) return "offline";
  return status.protocol < minProtocol ? "outdated" : "ready";
}

const BRIDGE_STATE_ERRORS: Record<Exclude<DevFolderState, "ready" | "unreadable">, string> = {
  not_started: "The mission hasn't started",
  preparing: "The mission's copy of the project is being prepared",
  failed: "The mission's copy of the project couldn't be prepared",
  removed: "The mission ended and its folder was removed",
  no_git: "The project's folder has no git",
  no_computer: "The mission has no computer",
  offline: "The mission's computer is offline",
  outdated: "Update the app on this computer to use Orca and T3 Code in DEV",
};

async function callBridge(
  deps: DevDeps,
  machineId: string,
  agent: { id: string; handle: string; name: string },
  request: DevBridgeRequest,
  timeoutMs = 60_000,
) {
  const hub = deps.missions.hub;
  if (!hub) throw new ConflictError("Connected computers are not available", "dev.no_computer");
  try {
    return await hub.call(machineId, { op: "dev.bridge", agent, ...request }, { timeoutMs });
  } catch (error) {
    if (!(error instanceof MachineRequestError)) throw error;
    const why = error.message.replace(/\s+/g, " ").slice(0, 300);
    if (error.code === "not_found") throw new NotFoundError(why, "dev.session_not_found");
    if (error.code === "not_allowed") throw new ConflictError(why, "dev.commands_off");
    if (error.code === "unsupported") throw new ConflictError(why, "dev.outdated");
    if (error.code === "timeout") throw new ConflictError("The computer took too long to answer", "dev.timeout");
    throw new ConflictError(why, "dev.bridge", { why });
  }
}

async function accountsForUser(
  db: Database,
  orgId: string,
  machineId: string,
  userId: string,
  agentOwnerUserId: string | null,
) {
  return authorizedT3Accounts(db, {
    orgId,
    machineId,
    requesterUserId: userId,
    agentOwnerUserId,
  });
}

async function canUserDriveOrca(db: Database, userId: string, orgId: string, agentId: string): Promise<boolean> {
  const { refusal } = await computerDriving(db, userId, orgId, agentId, false).catch(() => ({
    machine: null,
    refusal: "not_allowed" as const,
  }));
  return refusal === null;
}

/**
 * `GET …/dev/computer-tools?agentId=`: passive Orca + T3 Code readiness on the lead's computer for `DevHome`.
 * Never installs, starts, or restarts anything on the computer.
 */
export async function getDevComputerTools(
  deps: DevDeps,
  userId: string,
  orgId: string,
  agentId: string,
): Promise<DevComputerToolsView> {
  const { db, hub } = deps.missions;
  const agent = await getAgentCached(db, orgId, agentId);
  if (!agent || agent.archivedAt) throw new NotFoundError("Agent not found");
  const person = await speakerFor(db, orgId, userId);
  if (!canTalkTo(agent, userId, person)) {
    throw new ForbiddenError("You can't inspect this agent's computer", "dev.not_allowed");
  }
  const empty = (
    state: DevComputerToolsView["state"],
    machineName: string | null,
    why: string | null = null,
  ): DevComputerToolsView => ({
    state,
    why,
    machineName,
    orca: null,
    t3: null,
    orcaAgents: [],
    canDriveOrca: false,
  });

  if (!hub || !agent.machineId) return empty("no_computer", null);
  const status = await hub.status(agent.machineId).catch(() => null);
  if (!status || status.orgId !== orgId) return empty("no_computer", null);
  if (!status.online) return empty("offline", status.name);
  if (status.protocol < DEV_BRIDGE_PROTOCOL) return empty("outdated", status.name);

  const [accounts, canDriveOrca] = await Promise.all([
    accountsForUser(db, orgId, agent.machineId, userId, agent.ownerUserId),
    canUserDriveOrca(db, userId, orgId, agent.id),
  ]);

  try {
    const raw = await callBridge(
      deps,
      agent.machineId,
      { id: agent.id, handle: agent.handle, name: agent.name },
      { action: "status", accounts },
      20_000,
    );
    const parsed: DevBridgeStatusReply | null = parseDevBridgeStatus(raw);
    if (!parsed) return empty("unreadable", status.name, "Invalid status answer from computer");
    return {
      state: "ready",
      why: null,
      machineName: status.name,
      orca: parsed.orca,
      t3: parsed.t3,
      orcaAgents: parsed.orcaAgents ?? [],
      canDriveOrca,
    };
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return empty("unreadable", status.name, why.slice(0, 240));
  }
}

async function freshInspect(
  deps: DevDeps,
  mission: MissionRow,
  userId: string,
  timeoutMs = 25_000,
): Promise<DevBridgeInspectReply> {
  const state = await bridgeFolderState(deps, mission);
  if (state !== "ready") {
    throw new ConflictError(BRIDGE_STATE_ERRORS[state], `dev.${state}`);
  }
  const { agent, scope } = await agentScopeOf(deps, mission.orgId, mission.agentId);
  const accounts = await accountsForUser(
    deps.missions.db,
    mission.orgId,
    mission.machineId as string,
    userId,
    agent.ownerUserId,
  );
  const raw = await callBridge(
    deps,
    mission.machineId as string,
    scope,
    {
      action: "inspect",
      path: mission.worktreePath as string,
      ...(mission.repoDir ? { repoPath: mission.repoDir } : {}),
      accounts,
    },
    timeoutMs,
  );
  const parsed = parseDevBridgeInspect(raw);
  if (!parsed) throw new ConflictError("The computer returned an unreadable bridge status", "dev.bridge");
  noteExternalSessions(mission.id, parsed.sessions);
  return parsed;
}

/**
 * Checks whether this mission previously started an external session without a matching stop event, so we can fail
 * closed if the computer cannot be inspected right before a write.
 */
async function hasUnverifiedStartedSession(db: Database, missionId: string): Promise<boolean> {
  const { missionEvents } = schema;
  const rows = await db
    .select({ kind: missionEvents.kind })
    .from(missionEvents)
    .where(
      and(
        eq(missionEvents.missionId, missionId),
        inArray(missionEvents.kind, ["dev_t3_started", "dev_orca_started", "dev_session_stopped"]),
      ),
    )
    .orderBy(desc(missionEvents.createdAt))
    .limit(1);
  const last = rows[0]?.kind;
  return last === "dev_t3_started" || last === "dev_orca_started";
}

function busyError(session?: DevBridgeSession | null): ConflictError {
  if (session) {
    const label = session.tool === "t3" ? "T3 Code" : "Orca";
    return new ConflictError(`${label} is working in this folder (${session.title})`, "dev.busy", {
      sessionId: session.id,
      tool: session.tool,
      title: session.title,
      canStop: session.canStop,
    });
  }
  return new ConflictError("The agent is working in this folder now", "dev.busy");
}

/**
 * Single-writer guard across replicas (ADR doug-0218): serializes writes per mission, verifies no lead turn or write
 * item is active under a short transaction-scoped Postgres advisory lock (`pg_advisory_xact_lock`, using only `tx` so
 * PGlite single-connection transactions never deadlock and Postgres pools are never held open across runner RPCs),
 * then runs a fresh uncached `inspect` before allowing `work` to run. Idle/done external sessions never block writes;
 * active working/waiting sessions return `409 dev.busy` naming the session.
 */
export async function assertDevSingleWriter<T>(
  deps: DevDeps,
  mission: MissionRow,
  userId: string,
  work: (inspect: DevBridgeInspectReply | null) => Promise<T>,
): Promise<T> {
  const { db } = deps.missions;
  return withMissionQueue(mission.id, async () => {
    await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`dev-write:${mission.id}`}))`);
      const item = await writeItemLive(tx, mission.id);
      const turn = await mainTurnRunning(tx, mission);
      if (item || turn) throw busyError(null);
    });

    const state = await bridgeFolderState(deps, mission);
    let inspect: DevBridgeInspectReply | null = null;
    if (state === "ready") {
      try {
        inspect = await freshInspect(deps, mission, userId, 15_000);
      } catch (err) {
        // Fail closed when a linked session was previously started and activity cannot be verified.
        if (await hasUnverifiedStartedSession(db, mission.id)) {
          throw new ConflictError(
            "Could not verify whether an Orca or T3 Code session is still active in this folder",
            "dev.busy",
          );
        }
        if (err instanceof ConflictError && err.code !== "dev.bridge" && err.code !== "dev.timeout") throw err;
      }
      const live = inspect?.sessions.find(isLiveBridgeSession) ?? null;
      if (live) throw busyError(live);
    }
    return work(inspect);
  });
}

/** `GET …/dev/missions/{missionId}/bridge`: passive Orca + T3 Code inspection for one mission's folder. */
export async function getDevBridge(
  deps: DevDeps,
  userId: string,
  orgId: string,
  missionId: string,
): Promise<DevBridgeView> {
  const { mission, role } = await devMission(deps, userId, orgId, missionId);
  const canAct = (role === "owner" || role === "decide") && OPEN_MISSION_STATUSES.includes(mission.status);
  const canDriveOrca = canAct && (await canUserDriveOrca(deps.missions.db, userId, orgId, mission.agentId));
  const state = await bridgeFolderState(deps, mission);
  if (state !== "ready") {
    return {
      state,
      why: null,
      orca: null,
      t3: null,
      worktree: EMPTY_WORKTREE,
      project: EMPTY_PROJECT,
      sessions: [],
      orcaAgents: [],
      canAct,
      canDriveOrca,
      activeWriter: null,
    };
  }
  try {
    const inspect = await freshInspect(deps, mission, userId);
    return {
      state: "ready",
      why: null,
      orca: inspect.orca,
      t3: inspect.t3,
      worktree: inspect.worktree,
      project: inspect.project,
      sessions: inspect.sessions,
      orcaAgents: inspect.orcaAgents ?? [],
      canAct,
      canDriveOrca,
      activeWriter: inspect.sessions.find(isLiveBridgeSession) ?? null,
    };
  } catch (error) {
    if (!(error instanceof ConflictError)) throw error;
    return {
      state: "unreadable",
      why: error.message,
      orca: null,
      t3: null,
      worktree: EMPTY_WORKTREE,
      project: EMPTY_PROJECT,
      sessions: [],
      orcaAgents: [],
      canAct,
      canDriveOrca,
      activeWriter: null,
    };
  }
}

/** `POST …/dev/missions/{missionId}/bridge/orca/connect`: registers the mission's repo in the pairer's Orca. */
export async function connectDevOrca(
  deps: DevDeps,
  userId: string,
  orgId: string,
  missionId: string,
): Promise<DevBridgeView> {
  const { mission } = await devActor(deps, userId, orgId, missionId);
  requireOpen(mission);
  await requireComputerDriver(deps.missions.db, userId, orgId, mission.agentId);
  const state = await bridgeFolderState(deps, mission);
  if (state !== "ready") throw new ConflictError(BRIDGE_STATE_ERRORS[state], `dev.${state}`);
  const { scope } = await agentScopeOf(deps, orgId, mission.agentId);
  const raw = await callBridge(deps, mission.machineId as string, scope, {
    action: "connect_orca",
    path: mission.worktreePath as string,
    ...(mission.repoDir ? { repoPath: mission.repoDir } : {}),
  });
  const parsed = parseDevBridgeAction(raw);
  if (!parsed?.ok) throw new ConflictError(parsed?.why ?? "Could not link repository in Orca", "dev.bridge");
  await auditDev(deps.missions.db, mission, userId, "dev.orca_linked", { branch: mission.branch });
  await recordMissionEvent(deps.missions.db, mission, "dev_orca_linked", { by: userId });
  await publishMissionEvent(deps.missions, mission, "code");
  return getDevBridge(deps, userId, orgId, missionId);
}

/** `POST …/dev/missions/{missionId}/bridge/orca/activate`: focuses this worktree in the pairer's Orca app. */
export async function activateDevOrca(
  deps: DevDeps,
  userId: string,
  orgId: string,
  missionId: string,
): Promise<{ ok: boolean }> {
  const { mission } = await devActor(deps, userId, orgId, missionId);
  requireOpen(mission);
  await requireComputerDriver(deps.missions.db, userId, orgId, mission.agentId);
  const state = await bridgeFolderState(deps, mission);
  if (state !== "ready") throw new ConflictError(BRIDGE_STATE_ERRORS[state], `dev.${state}`);
  const { scope } = await agentScopeOf(deps, orgId, mission.agentId);
  const raw = await callBridge(deps, mission.machineId as string, scope, {
    action: "activate_orca",
    path: mission.worktreePath as string,
  });
  const parsed = parseDevBridgeAction(raw);
  if (!parsed?.ok) throw new ConflictError(parsed?.why ?? "Could not open worktree in Orca", "dev.bridge");
  return { ok: true };
}

/** `POST …/dev/missions/{missionId}/bridge/t3/activate`: focuses this worktree in the pairer's T3 Desktop app. */
export async function activateDevT3(
  deps: DevDeps,
  userId: string,
  orgId: string,
  missionId: string,
): Promise<{ ok: boolean }> {
  const { mission } = await devActor(deps, userId, orgId, missionId);
  requireOpen(mission);
  await requireComputerDriver(deps.missions.db, userId, orgId, mission.agentId);
  const state = await bridgeFolderState(deps, mission, DEV_BRIDGE_V2_PROTOCOL);
  if (state !== "ready") throw new ConflictError(BRIDGE_STATE_ERRORS[state], `dev.${state}`);
  const { scope } = await agentScopeOf(deps, orgId, mission.agentId);
  const raw = await callBridge(deps, mission.machineId as string, scope, {
    action: "activate_t3",
    path: mission.worktreePath as string,
  });
  const parsed = parseDevBridgeAction(raw);
  if (!parsed?.ok) throw new ConflictError(parsed?.why ?? "Could not open worktree in T3 Code", "dev.bridge");
  await auditDev(deps.missions.db, mission, userId, "dev.bridge_activated", { tool: "t3" });
  return { ok: true };
}

function buildServerPrompt(
  mission: Pick<MissionRow, "title" | "goal" | "branch">,
  userPrompt: string,
  handoff?: { sourceTitle: string; sourceSummary: string },
): string {
  const lines = [
    `Mission: ${mission.title}`,
    ...(mission.branch ? [`Branch: ${mission.branch}`] : []),
    `Mission goal: ${mission.goal.slice(0, 1500)}`,
    `Task requested from DougBot DEV:\n${userPrompt.trim()}`,
  ];
  if (handoff) {
    lines.push(untrustedBlock(`orca handoff (${handoff.sourceTitle.slice(0, 100)})`, handoff.sourceSummary, 4000));
  }
  lines.push(
    "Work directly in the existing mission worktree folder. Run the relevant build/tests before concluding and summarize changed files and results.",
  );
  return lines.join("\n\n").slice(0, DEV_BRIDGE_LIMITS.prompt);
}

function resolveMissionT3Selection(
  mission: Pick<MissionRow, "ai">,
  accounts: readonly T3CodeAccountRef[],
): { instanceId?: string; model?: string } {
  const ai = routineBrainOf(mission.ai);
  if (ai?.account) {
    const matched = accounts.find((a) => a.id === ai.account);
    if (matched) {
      // T3 Code MCP `modelSelection` requires BOTH `instanceId` and `model`; omit selection when model isn't pinned.
      return ai.model ? { instanceId: t3InstanceIdOf(matched), model: ai.model } : {};
    }
    // Mission pinned a specific account the requester cannot use: fail closed, never fall back silently.
    throw new ForbiddenError(
      "This mission's AI account is not available to your user in T3 Code",
      "dev.t3_account_not_allowed",
    );
  }
  return {};
}

/**
 * `POST …/dev/missions/{missionId}/bridge/t3/start`: starts a T3 Code thread via MCP inside the mission's existing
 * worktree, optionally handing off bounded context from an Orca session in the same folder.
 */
export async function startDevT3Session(
  deps: DevDeps,
  userId: string,
  orgId: string,
  missionId: string,
  input: { prompt: string; title?: string; fromOrcaSessionId?: string; clientRequestId?: string },
): Promise<DevBridgeView & { session?: DevBridgeSession }> {
  const { mission } = await devActor(deps, userId, orgId, missionId);
  requireOpen(mission);
  const promptText = input.prompt.trim();
  if (!promptText) throw new ValidationError("Write what T3 Code should do");
  const state = await bridgeFolderState(deps, mission);
  if (state !== "ready") throw new ConflictError(BRIDGE_STATE_ERRORS[state], `dev.${state}`);

  const { agent, scope } = await agentScopeOf(deps, orgId, mission.agentId);
  const accounts = await accountsForUser(
    deps.missions.db,
    orgId,
    mission.machineId as string,
    userId,
    agent.ownerUserId,
  );
  const selection = resolveMissionT3Selection(mission, accounts);

  let handoff: { sourceTitle: string; sourceSummary: string } | undefined;
  if (input.fromOrcaSessionId) {
    const readRaw = await callBridge(deps, mission.machineId as string, scope, {
      action: "read",
      path: mission.worktreePath as string,
      ...(mission.repoDir ? { repoPath: mission.repoDir } : {}),
      tool: "orca",
      sessionId: input.fromOrcaSessionId,
      limit: 20,
      accounts,
    });
    const parsedRead = parseDevBridgeRead(readRaw);
    if (parsedRead) {
      handoff = {
        sourceTitle: parsedRead.session.title,
        sourceSummary: parsedRead.text || parsedRead.session.summary || "",
      };
    }
  }

  const prompt = buildServerPrompt(mission, promptText, handoff);
  const clientRequestId = (input.clientRequestId?.trim() || `dev-t3-${mission.id}-${randomUUID()}`).slice(0, 120);

  const started = await assertDevSingleWriter(deps, mission, userId, async () => {
    const raw = await callBridge(
      deps,
      mission.machineId as string,
      scope,
      {
        action: "start_t3",
        path: mission.worktreePath as string,
        ...(mission.repoDir ? { repoPath: mission.repoDir } : {}),
        title: (input.title?.trim() || mission.title).slice(0, DEV_BRIDGE_LIMITS.title),
        prompt,
        clientRequestId,
        accounts,
        ...selection,
      },
      90_000,
    );
    const parsed = parseDevBridgeAction(raw);
    if (!parsed?.ok) {
      throw new ConflictError(parsed?.why ?? "Could not start T3 Code thread", "dev.bridge");
    }
    if (parsed.inspect) noteExternalSessions(mission.id, parsed.inspect.sessions);
    await auditDev(deps.missions.db, mission, userId, "dev.bridge_started", {
      tool: "t3",
      ...(parsed.session?.id ? { sessionId: parsed.session.id } : {}),
      ...(input.fromOrcaSessionId ? { handoffFrom: "orca" } : {}),
    });
    await recordMissionEvent(deps.missions.db, mission, "dev_t3_started", {
      by: userId,
      tool: "t3",
      ...(parsed.session?.id ? { sessionId: parsed.session.id } : {}),
      ...(input.fromOrcaSessionId ? { handoffFrom: "orca" } : {}),
    });
    await publishMissionEvent(deps.missions, mission, "code");
    return parsed;
  });

  const view = await getDevBridge(deps, userId, orgId, missionId);
  return { ...view, ...(started.session ? { session: started.session } : {}) };
}

/** `POST …/dev/missions/{missionId}/bridge/orca/start`: launches an allowlisted agent in the pairer's Orca. */
export async function startDevOrcaSession(
  deps: DevDeps,
  userId: string,
  orgId: string,
  missionId: string,
  input: { agent: DevBridgeOrcaAgent; prompt: string; model?: string },
): Promise<DevBridgeView & { session?: DevBridgeSession }> {
  const { mission } = await devActor(deps, userId, orgId, missionId);
  requireOpen(mission);
  await requireComputerDriver(deps.missions.db, userId, orgId, mission.agentId);
  if (!isDevBridgeOrcaAgent(input.agent)) {
    throw new ValidationError("Choose Claude, Codex or OpenCode for Orca");
  }
  const promptText = input.prompt.trim();
  if (!promptText) throw new ValidationError("Write what the Orca agent should do");
  const state = await bridgeFolderState(deps, mission);
  if (state !== "ready") throw new ConflictError(BRIDGE_STATE_ERRORS[state], `dev.${state}`);

  const { scope } = await agentScopeOf(deps, orgId, mission.agentId);
  const prompt = buildServerPrompt(mission, promptText);

  const started = await assertDevSingleWriter(deps, mission, userId, async () => {
    const raw = await callBridge(deps, mission.machineId as string, scope, {
      action: "start_orca",
      path: mission.worktreePath as string,
      ...(mission.repoDir ? { repoPath: mission.repoDir } : {}),
      orcaAgent: input.agent,
      prompt,
      ...(input.model?.trim() ? { model: input.model.trim().slice(0, 120) } : {}),
    });
    const parsed = parseDevBridgeAction(raw);
    if (!parsed?.ok) {
      throw new ConflictError(parsed?.why ?? "Could not launch agent in Orca", "dev.bridge");
    }
    if (parsed.inspect) noteExternalSessions(mission.id, parsed.inspect.sessions);
    await auditDev(deps.missions.db, mission, userId, "dev.bridge_started", {
      tool: "orca",
      agent: input.agent,
      ...(parsed.session?.id ? { sessionId: parsed.session.id } : {}),
    });
    await recordMissionEvent(deps.missions.db, mission, "dev_orca_started", {
      by: userId,
      tool: "orca",
      agent: input.agent,
      ...(parsed.session?.id ? { sessionId: parsed.session.id } : {}),
    });
    await publishMissionEvent(deps.missions, mission, "code");
    return parsed;
  });

  const view = await getDevBridge(deps, userId, orgId, missionId);
  return { ...view, ...(started.session ? { session: started.session } : {}) };
}

/** `GET …/dev/missions/{missionId}/bridge/sessions/{tool}/{sessionId}`: bounded, redacted transcript read. */
export async function readDevBridgeSession(
  deps: DevDeps,
  userId: string,
  orgId: string,
  missionId: string,
  tool: "t3" | "orca",
  sessionId: string,
  limit = 30,
): Promise<DevBridgeReadReply> {
  const { mission } = await devMission(deps, userId, orgId, missionId);
  const state = await bridgeFolderState(deps, mission);
  if (state !== "ready") throw new ConflictError(BRIDGE_STATE_ERRORS[state], `dev.${state}`);
  const { agent, scope } = await agentScopeOf(deps, orgId, mission.agentId);
  const accounts =
    tool === "t3"
      ? await accountsForUser(deps.missions.db, orgId, mission.machineId as string, userId, agent.ownerUserId)
      : undefined;
  const raw = await callBridge(deps, mission.machineId as string, scope, {
    action: "read",
    path: mission.worktreePath as string,
    ...(mission.repoDir ? { repoPath: mission.repoDir } : {}),
    tool,
    sessionId,
    limit,
    ...(accounts ? { accounts } : {}),
  });
  const parsed = parseDevBridgeRead(raw);
  if (!parsed) throw new ConflictError("Could not read session transcript", "dev.bridge");
  return parsed;
}

/** `POST …/dev/missions/{missionId}/bridge/sessions/{tool}/{sessionId}/send`: steers a T3 thread or Orca chat agent. */
export async function sendDevBridgeSession(
  deps: DevDeps,
  userId: string,
  orgId: string,
  missionId: string,
  tool: "t3" | "orca",
  sessionId: string,
  input: { message: string; mode?: DevBridgeSendMode; clientRequestId?: string },
): Promise<DevBridgeView> {
  const { mission } = await devActor(deps, userId, orgId, missionId);
  requireOpen(mission);
  if (tool === "orca") {
    await requireComputerDriver(deps.missions.db, userId, orgId, mission.agentId);
  }
  const message = input.message.trim();
  if (!message) throw new ValidationError("Write a message to send");
  if (input.mode !== undefined && !isDevBridgeSendMode(input.mode)) {
    throw new ValidationError("Choose auto, steer or queue");
  }
  const mode = input.mode;
  const minProtocol = tool === "t3" && mode && mode !== "auto" ? DEV_BRIDGE_V2_PROTOCOL : DEV_BRIDGE_PROTOCOL;
  const [item, turn] = await Promise.all([
    writeItemLive(deps.missions.db, mission.id),
    mainTurnRunning(deps.missions.db, mission),
  ]);
  if (item || turn) throw busyError(null);
  const state = await bridgeFolderState(deps, mission, minProtocol);
  if (state !== "ready") throw new ConflictError(BRIDGE_STATE_ERRORS[state], `dev.${state}`);

  const { agent, scope } = await agentScopeOf(deps, orgId, mission.agentId);
  const accounts =
    tool === "t3"
      ? await accountsForUser(deps.missions.db, orgId, mission.machineId as string, userId, agent.ownerUserId)
      : undefined;

  const raw = await callBridge(deps, mission.machineId as string, scope, {
    action: "send",
    path: mission.worktreePath as string,
    ...(mission.repoDir ? { repoPath: mission.repoDir } : {}),
    tool,
    sessionId,
    message: message.slice(0, DEV_BRIDGE_LIMITS.message),
    ...(tool === "t3" && mode ? { mode } : {}),
    ...(input.clientRequestId ? { clientRequestId: input.clientRequestId.slice(0, 120) } : {}),
    ...(accounts ? { accounts } : {}),
  });
  const parsed = parseDevBridgeAction(raw);
  if (!parsed?.ok) throw new ConflictError(parsed?.why ?? "Could not send message to session", "dev.bridge");
  if (parsed.inspect) noteExternalSessions(mission.id, parsed.inspect.sessions);
  await auditDev(deps.missions.db, mission, userId, "dev.bridge_sent", {
    tool,
    sessionId,
    ...(tool === "t3" && mode ? { mode } : {}),
  });
  await recordMissionEvent(deps.missions.db, mission, "dev_session_sent", { by: userId, tool, sessionId });
  await publishMissionEvent(deps.missions, mission, "code");
  return getDevBridge(deps, userId, orgId, missionId);
}

/**
 * `POST …/dev/missions/{missionId}/bridge/sessions/t3/{sessionId}/answer`: answers a pending user-input question on a
 * verified T3 Code thread inside this mission's worktree.
 */
export async function answerDevBridgePending(
  deps: DevDeps,
  userId: string,
  orgId: string,
  missionId: string,
  sessionId: string,
  input: { requestId: string; answer: string },
): Promise<DevBridgeView> {
  const { mission } = await devActor(deps, userId, orgId, missionId);
  requireOpen(mission);
  const requestId = input.requestId.trim();
  const answer = input.answer.trim();
  if (!requestId || !answer) throw new ValidationError("Write an answer to send");
  const [item, turn] = await Promise.all([
    writeItemLive(deps.missions.db, mission.id),
    mainTurnRunning(deps.missions.db, mission),
  ]);
  if (item || turn) throw busyError(null);
  const state = await bridgeFolderState(deps, mission, DEV_BRIDGE_V2_PROTOCOL);
  if (state !== "ready") throw new ConflictError(BRIDGE_STATE_ERRORS[state], `dev.${state}`);

  const { agent, scope } = await agentScopeOf(deps, orgId, mission.agentId);
  const accounts = await accountsForUser(
    deps.missions.db,
    orgId,
    mission.machineId as string,
    userId,
    agent.ownerUserId,
  );

  const raw = await callBridge(deps, mission.machineId as string, scope, {
    action: "answer_pending",
    path: mission.worktreePath as string,
    ...(mission.repoDir ? { repoPath: mission.repoDir } : {}),
    tool: "t3",
    sessionId,
    requestId: requestId.slice(0, DEV_BRIDGE_LIMITS.id),
    answer: answer.slice(0, DEV_BRIDGE_LIMITS.answer),
    accounts,
  });
  const parsed = parseDevBridgeAction(raw);
  if (!parsed?.ok) throw new ConflictError(parsed?.why ?? "Could not answer pending question", "dev.bridge");
  if (parsed.inspect) noteExternalSessions(mission.id, parsed.inspect.sessions);
  await auditDev(deps.missions.db, mission, userId, "dev.bridge_answered", { tool: "t3", sessionId, requestId });
  await recordMissionEvent(deps.missions.db, mission, "dev_session_sent", { by: userId, tool: "t3", sessionId });
  await publishMissionEvent(deps.missions, mission, "code");
  return getDevBridge(deps, userId, orgId, missionId);
}

/** `POST …/dev/missions/{missionId}/bridge/sessions/{tool}/{sessionId}/stop`: interrupts one T3 thread or Orca worker. */
export async function stopDevBridgeSession(
  deps: DevDeps,
  userId: string,
  orgId: string,
  missionId: string,
  tool: "t3" | "orca",
  sessionId: string,
): Promise<DevBridgeView> {
  const { mission } = await devActor(deps, userId, orgId, missionId);
  if (tool === "orca") {
    await requireComputerDriver(deps.missions.db, userId, orgId, mission.agentId);
  }
  const state = await bridgeFolderState(deps, mission);
  if (state !== "ready") throw new ConflictError(BRIDGE_STATE_ERRORS[state], `dev.${state}`);
  const { agent, scope } = await agentScopeOf(deps, orgId, mission.agentId);
  const accounts =
    tool === "t3"
      ? await accountsForUser(deps.missions.db, orgId, mission.machineId as string, userId, agent.ownerUserId)
      : undefined;

  const raw = await callBridge(deps, mission.machineId as string, scope, {
    action: "stop",
    path: mission.worktreePath as string,
    ...(mission.repoDir ? { repoPath: mission.repoDir } : {}),
    tool,
    sessionId,
    ...(accounts ? { accounts } : {}),
  });
  const parsed = parseDevBridgeAction(raw);
  if (!parsed?.ok) throw new ConflictError(parsed?.why ?? "Could not stop session", "dev.bridge");
  clearExternalSessionsCache(mission.id);
  if (parsed.inspect) noteExternalSessions(mission.id, parsed.inspect.sessions);
  await auditDev(deps.missions.db, mission, userId, "dev.bridge_stopped", { tool, sessionId });
  await recordMissionEvent(deps.missions.db, mission, "dev_session_stopped", { by: userId, tool, sessionId });
  await publishMissionEvent(deps.missions, mission, "code");
  return getDevBridge(deps, userId, orgId, missionId);
}

/**
 * `POST …/dev/missions/{missionId}/bridge/sessions/{tool}/{sessionId}/post`: brings a bounded, untrusted-framed
 * summary of a T3 Code or Orca session back into the mission's conversation so the lead and team see it.
 */
export async function postDevBridgeSummary(
  deps: DevDeps,
  userId: string,
  orgId: string,
  missionId: string,
  tool: "t3" | "orca",
  sessionId: string,
  note?: string,
): Promise<{ delivered: boolean }> {
  const { mission } = await devActor(deps, userId, orgId, missionId);
  requireOpen(mission);
  const read = await readDevBridgeSession(deps, userId, orgId, missionId, tool, sessionId, 20);
  const label = tool === "t3" ? "T3 Code" : "Orca";
  const head = [
    `Summary brought from ${label} (${read.session.title}, state: ${read.session.state}).`,
    ...(note?.trim() ? [`Note: ${note.trim().slice(0, 500)}`] : []),
  ].join(" ");
  const room = Math.max(400, MISSION_LIMITS.sendText - head.length - 300);
  const body = read.text ? `${head}\n\n${untrustedBlock(`${label} session`, read.text.slice(-room), room)}` : head;
  const out = await sendMissionMessage(deps.missions, userId, orgId, missionId, body);
  await postMissionMessage(deps.missions, mission, `Brought update from ${label}: ${read.session.title}`, {
    bodyCode: "dev_bridge_posted",
    bodyParams: { tool: label, title: read.session.title },
  });
  await auditDev(deps.missions.db, mission, userId, "dev.bridge_posted", { tool, sessionId });
  await recordMissionEvent(deps.missions.db, mission, "dev_session_posted", { by: userId, tool, sessionId });
  return { delivered: out.delivered };
}

/** Concise `# Sessions in this folder` line for the mission brief (`mission-brief.ts`), framed as untrusted data. */
export function devBridgeBriefLine(missionId: string): string | null {
  const entry = externalLiveCache.get(missionId);
  if (!entry || entry.sessions.length === 0) return null;
  const live = entry.sessions.filter(isLiveBridgeSession);
  if (live.length === 0) return null;
  const lines = live.slice(0, 6).map((s) => {
    const label = s.tool === "t3" ? "T3 Code" : "Orca";
    const detail = [s.kind, s.model ?? s.agent, s.state].filter(Boolean).join(", ");
    return `- [${label}] ${s.title} (${detail})`;
  });
  return [
    "# Sessions in this folder",
    "External coding sessions are currently active in this mission's folder. Do not overwrite their in-flight edits; coordinate or wait for them to finish.",
    untrustedBlock("external sessions", lines.join("\n"), 2000),
  ].join("\n");
}
