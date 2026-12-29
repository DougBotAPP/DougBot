import { describe, expect, test } from "bun:test";
import { MISSION_WORKTREE_PROTOCOL } from "@dougbot/adapters";
import {
  applyDelegatedWorktreeToCode,
  delegatedWorktreeBranch,
  delegatedWorktreePath,
  ensureDelegatedWorktree,
  removeDelegatedWorktree,
} from "../src";

describe("Delegated physical Git worktree isolation (ADR doug-0252)", () => {
  const orgId = "org-1";
  const machineId = "mach-1";
  const taskId = "01950000-0000-7000-8000-aabbccdd1234";
  const agent = { id: "agent-1", handle: "reviewer", name: "Reviewer" };

  test("derives deterministic worktree path and agentes/ branch name", () => {
    expect(delegatedWorktreePath(taskId)).toBe(".worktrees/d-ccdd1234");
    expect(delegatedWorktreeBranch(taskId, "review")).toBe("agentes/d-ccdd1234/review");
  });

  test("provisions physical worktree via mission.worktree ensure and rebinds CodeSetup", async () => {
    const calls: unknown[] = [];
    const machines = {
      status: async () =>
        ({
          online: true,
          orgId,
          protocol: MISSION_WORKTREE_PROTOCOL,
        }) as never,
      call: async (_id: string, req: unknown) => {
        calls.push(req);
        return {
          path: ".worktrees/d-ccdd1234",
          branch: "agentes/d-ccdd1234/implementation",
          baseBranch: "main",
          baseSha: "abcdef1234567890",
          created: true,
          dirty: false,
          copied: [],
        } as never;
      },
    };

    const wt = await ensureDelegatedWorktree({
      machines,
      orgId,
      machineId,
      taskId,
      role: "implementation",
      repoDir: "repos/acme/app",
      agent,
    });
    expect(wt).toEqual({
      path: ".worktrees/d-ccdd1234",
      branch: "agentes/d-ccdd1234/implementation",
      baseBranch: "main",
      baseSha: "abcdef1234567890",
      created: true,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      op: "mission.worktree",
      action: "ensure",
      repo: "repos/acme/app",
      path: ".worktrees/d-ccdd1234",
      branch: "agentes/d-ccdd1234/implementation",
    });

    if (!wt) throw new Error("expected worktree");
    const rebound = applyDelegatedWorktreeToCode(
      { cwd: "repos/acme/app", prompt: "# Your code", start: "You start in repos/acme/app." },
      wt,
    );
    expect(rebound.cwd).toBe(".worktrees/d-ccdd1234");
    expect(rebound.start).toContain("agentes/d-ccdd1234/implementation");
    expect(rebound.start).toContain("abcdef123456");

    const removed = await removeDelegatedWorktree({
      machines,
      orgId,
      machineId,
      taskId,
      role: "implementation",
      repoDir: "repos/acme/app",
      agent,
    });
    expect(removed).toBe(true);
    expect(calls[1]).toMatchObject({
      op: "mission.worktree",
      action: "remove",
      repo: "repos/acme/app",
      path: ".worktrees/d-ccdd1234",
      branch: "agentes/d-ccdd1234/implementation",
    });
  });

  test("returns null gracefully when runner is offline, protocol is too old, or folder has no git", async () => {
    const offline = {
      status: async () => ({ online: false, orgId, protocol: MISSION_WORKTREE_PROTOCOL }) as never,
      call: async () => {
        throw new Error("should not call");
      },
    };
    expect(
      await ensureDelegatedWorktree({
        machines: offline,
        orgId,
        machineId,
        taskId,
        role: "review",
        repoDir: "repos/acme/app",
        agent,
      }),
    ).toBeNull();

    const oldProto = {
      status: async () => ({ online: true, orgId, protocol: MISSION_WORKTREE_PROTOCOL - 1 }) as never,
      call: async () => {
        throw new Error("should not call");
      },
    };
    expect(
      await ensureDelegatedWorktree({
        machines: oldProto,
        orgId,
        machineId,
        taskId,
        role: "review",
        repoDir: "repos/acme/app",
        agent,
      }),
    ).toBeNull();

    const nonGit = {
      status: async () => ({ online: true, orgId, protocol: MISSION_WORKTREE_PROTOCOL }) as never,
      call: async () => {
        throw new Error("not_git");
      },
    };
    expect(
      await ensureDelegatedWorktree({
        machines: nonGit,
        orgId,
        machineId,
        taskId,
        role: "review",
        repoDir: "notes",
        agent,
      }),
    ).toBeNull();
  });
});
