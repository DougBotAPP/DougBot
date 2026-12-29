import { type AgentScope, MISSION_WORKTREE_PROTOCOL, parseMissionWorktreeEnsured } from "@dougbot/adapters";
import type { CodeSetup } from "../git/machine";
import type { MachineCaller } from "../machine-hub";
import type { DelegationRole } from "./types";

/**
 * Physical Git worktree provisioning for native `delegate_task(..., isolation: "worktree")`
 * (docs/adr/doug-0252-native-multi-model-orchestration.md). Reuses the runner's hardened
 * `mission.worktree` protocol (ADR 0044) so each parallel child agent works on its own
 * isolated branch and checkout without colliding with the parent or sibling tasks.
 */

const WORKTREE_ENSURE_TIMEOUT_MS = 120_000;
const WORKTREE_REMOVE_TIMEOUT_MS = 30_000;

const shortId = (id: string) => id.replace(/[^a-zA-Z0-9]/g, "").slice(-8) || "task";
const safeRole = (role: DelegationRole) => role.replace(/[^a-z0-9-]/gi, "").toLowerCase() || "work";

/** Isolated worktree path relative to the agent's folder (`.worktrees/` stays outside git tracking). */
export const delegatedWorktreePath = (taskId: string) => `.worktrees/d-${shortId(taskId)}`;

/** Isolated branch name for a delegated task under the agent-safe `agentes/` prefix. */
export const delegatedWorktreeBranch = (taskId: string, role: DelegationRole = "general") =>
  `agentes/d-${shortId(taskId)}/${safeRole(role)}`;

export interface DelegatedWorktreeInfo {
  path: string;
  branch: string;
  baseBranch: string | null;
  baseSha: string | null;
  created: boolean;
}

export interface EnsureDelegatedWorktreeInput {
  machines: Pick<MachineCaller, "status" | "call">;
  orgId: string;
  machineId: string;
  taskId: string;
  role: DelegationRole;
  repoDir: string;
  agent: AgentScope;
  baseSha?: string | null;
}

/**
 * Provisions a physical Git worktree on the target machine via `mission.worktree ensure`.
 * Returns `null` cleanly when the machine is offline, uses a protocol older than `MISSION_WORKTREE_PROTOCOL`,
 * or `repoDir` is not a git repository — so non-git tasks continue safely without crashing.
 */
export async function ensureDelegatedWorktree(
  input: EnsureDelegatedWorktreeInput,
): Promise<DelegatedWorktreeInfo | null> {
  if (!input.repoDir.trim()) return null;
  const status = await input.machines.status(input.machineId).catch(() => null);
  if (!status?.online || status.orgId !== input.orgId || status.protocol < MISSION_WORKTREE_PROTOCOL) {
    return null;
  }
  const path = delegatedWorktreePath(input.taskId);
  const branch = delegatedWorktreeBranch(input.taskId, input.role);
  try {
    const reply = await input.machines.call<"mission.worktree">(
      input.machineId,
      {
        op: "mission.worktree",
        action: "ensure",
        repo: input.repoDir,
        path,
        branch,
        ...(input.baseSha ? { baseSha: input.baseSha } : {}),
        agent: input.agent,
      },
      { timeoutMs: WORKTREE_ENSURE_TIMEOUT_MS },
    );
    const parsed = parseMissionWorktreeEnsured(reply);
    return {
      path: parsed?.path || path,
      branch: parsed?.branch || branch,
      baseBranch: parsed?.baseBranch ?? null,
      baseSha: parsed?.baseSha ?? null,
      created: parsed?.created === true,
    };
  } catch {
    return null;
  }
}

/** Best-effort cleanup of a provisioned delegated worktree when its task is finished or cancelled. */
export async function removeDelegatedWorktree(input: {
  machines: Pick<MachineCaller, "status" | "call">;
  orgId: string;
  machineId: string;
  taskId: string;
  role?: DelegationRole;
  branch?: string;
  repoDir: string;
  agent: AgentScope;
  deleteBranch?: boolean;
}): Promise<boolean> {
  if (!input.repoDir.trim()) return false;
  const status = await input.machines.status(input.machineId).catch(() => null);
  if (!status?.online || status.orgId !== input.orgId || status.protocol < MISSION_WORKTREE_PROTOCOL) {
    return false;
  }
  try {
    await input.machines.call<"mission.worktree">(
      input.machineId,
      {
        op: "mission.worktree",
        action: "remove",
        repo: input.repoDir,
        path: delegatedWorktreePath(input.taskId),
        branch: input.branch ?? delegatedWorktreeBranch(input.taskId, input.role ?? "general"),
        ...(input.deleteBranch ? { deleteBranch: true } : {}),
        agent: input.agent,
      },
      { timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS },
    );
    return true;
  } catch {
    return false;
  }
}

/** Rebinds a turn's `CodeSetup` to work directly inside the provisioned isolated worktree. */
export function applyDelegatedWorktreeToCode(code: CodeSetup, wt: DelegatedWorktreeInfo): CodeSetup {
  const baseInfo = wt.baseSha ? ` (base ${wt.baseSha.slice(0, 12)})` : wt.baseBranch ? ` (base ${wt.baseBranch})` : "";
  const note = `Isolated Git worktree provisioned at \`${wt.path}\` on branch \`${wt.branch}\`${baseInfo}. Commit and verify changes here; report this branch and commit SHA.`;
  return {
    ...code,
    cwd: wt.path,
    start: code.start ? `${code.start}\n${note}` : note,
  };
}
