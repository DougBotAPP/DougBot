import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  DEV_BRIDGE_LIMITS,
  DEV_BRIDGE_PROTOCOL,
  DEV_BRIDGE_V2_PROTOCOL,
  MACHINE_PROTOCOL_VERSION,
  parseDevBridgeAction,
  parseDevBridgeInspect,
  parseDevBridgeRead,
  parseDevBridgeStatus,
  parseServerFrame,
  T3_CODE_ALLOWED_TOOLS,
} from "@dougbot/adapters/machine-protocol";
import { handleDevBridge } from "../../runner/dev-bridge";
import { OP_ROUTES } from "../../runner/handlers";
import { missionWorktree } from "../../runner/mission-worktree";
import { isAllowedOrcaCommand, OrcaBridge, scrubOrcaText } from "../../runner/orca";
import { agentWorkspace } from "../../runner/paths";
import type { T3CodeManager } from "../../runner/t3-code";
import { errorCode, removeDirs, tempDir } from "./helpers";

const dirs: string[] = [];
afterEach(() => {
  removeDirs(dirs);
});

const canGit = process.platform !== "win32" && spawnSync("git", ["--version"]).status === 0;
const AGENT = { id: "0193aaaa-bbbb-7ccc-8ddd-eeeeffff1111", handle: "dev" };
const WT = ".worktrees/m-000000cc";
const BRANCH = "agentes/000000cc/orca-t3";

const git = (cwd: string, ...args: string[]) =>
  spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=Ana", ...args], { cwd, encoding: "utf8" });

async function makeMissionRepo() {
  const ws = tempDir("bridge-");
  dirs.push(ws);
  const folder = await agentWorkspace(ws, AGENT);
  const repo = path.join(folder, "repos", "loja");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(path.join(repo, "index.ts"), "export const ok = true;\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  await missionWorktree(folder, { action: "ensure", repo: "repos/loja", path: WT, branch: BRANCH });
  const wtAbs = realpathSync.native(path.join(folder, WT));
  const repoAbs = realpathSync.native(repo);
  return { ws, folder, repoAbs, wtAbs };
}

describe("protocol 89 dev.bridge frame & parsers", () => {
  test("protocol version and OP_ROUTES include dev.bridge under agent", () => {
    expect(MACHINE_PROTOCOL_VERSION).toBeGreaterThanOrEqual(DEV_BRIDGE_PROTOCOL);
    expect(DEV_BRIDGE_PROTOCOL).toBe(89);
    expect(OP_ROUTES["dev.bridge"]).toBe("agent");
  });

  test("parseServerFrame validates dev.bridge actions, tools, agents and bounds", () => {
    expect(
      parseServerFrame(JSON.stringify({ type: "request", id: "1", op: "dev.bridge", action: "status" })),
    ).not.toBeNull();
    expect(
      parseServerFrame(JSON.stringify({ type: "request", id: "1", op: "dev.bridge", action: "destroy" })),
    ).toBeNull();
    expect(
      parseServerFrame(
        JSON.stringify({
          type: "request",
          id: "1",
          op: "dev.bridge",
          action: "read",
          tool: "shell",
          sessionId: "x",
          path: WT,
        }),
      ),
    ).toBeNull();
    expect(
      parseServerFrame(
        JSON.stringify({
          type: "request",
          id: "1",
          op: "dev.bridge",
          action: "start_orca",
          orcaAgent: "rm-rf",
          prompt: "hi",
          path: WT,
        }),
      ),
    ).toBeNull();
    expect(
      parseServerFrame(
        JSON.stringify({
          type: "request",
          id: "1",
          op: "dev.bridge",
          action: "start_t3",
          prompt: "x".repeat(DEV_BRIDGE_LIMITS.prompt + 1),
          path: WT,
        }),
      ),
    ).toBeNull();
  });

  test("parsers bound and validate dev.bridge replies", () => {
    expect(
      parseDevBridgeStatus({
        status: {
          orca: { state: "ready", running: true, version: "0.0.81" },
          t3: { state: "ready", running: false, syncedCount: 2 },
          orcaAgents: ["claude", "evil", "codex"],
        },
      }),
    ).toEqual({
      orca: { state: "ready", running: true, version: "0.0.81" },
      t3: { state: "ready", running: false, syncedCount: 2 },
      orcaAgents: ["claude", "codex"],
    });
    expect(parseDevBridgeStatus({ status: { orca: { state: "bogus" }, t3: { state: "ready" } } })).toBeNull();
    expect(
      parseDevBridgeInspect({
        inspect: {
          orca: { state: "ready" },
          t3: { state: "ready" },
          worktree: { linked: true, branch: BRANCH, canActivate: true },
          project: { linked: true, id: "proj-1", name: "loja" },
          sessions: [
            {
              id: "t-1",
              tool: "t3",
              kind: "thread",
              title: "Fix bug",
              state: "working",
              canSend: true,
              canStop: true,
            },
          ],
        },
      })?.sessions,
    ).toHaveLength(1);
    expect(
      parseDevBridgeRead({
        read: {
          session: {
            id: "t-1",
            tool: "t3",
            kind: "thread",
            title: "Fix",
            state: "idle",
            canSend: true,
            canStop: false,
          },
          text: "ok",
          truncated: false,
        },
      })?.text,
    ).toBe("ok");
    expect(parseDevBridgeAction({ action: { ok: true } })?.ok).toBe(true);
  });
});

describe("OrcaBridge safety and degradation", () => {
  test("command allowlist refuses destructive and out-of-scope subcommands", () => {
    expect(isAllowedOrcaCommand(["status"])).toBe(true);
    expect(isAllowedOrcaCommand(["agent", "launch", "--agent", "claude"])).toBe(true);
    expect(isAllowedOrcaCommand(["worktree", "rm", "--worktree", "x"])).toBe(false);
    expect(isAllowedOrcaCommand(["orchestration", "approve"])).toBe(false);
    expect(isAllowedOrcaCommand(["serve"])).toBe(false);
    expect(isAllowedOrcaCommand(["mcp", "exec", "x"])).toBe(false);
  });

  test("reports not_installed, GNOME screen reader, not_running, boxed, and system_mode cleanly", async () => {
    const missing = new OrcaBridge({ findBinary: () => null, mode: () => "user" });
    expect((await missing.status()).status.state).toBe("not_installed");

    const gnome = new OrcaBridge({
      findBinary: () => "/usr/bin/orca",
      mode: () => "user",
      exec: async () => ({ code: 1, stdout: "GNOME Orca screen reader", stderr: "", timedOut: false }),
    });
    expect((await gnome.status()).status.state).toBe("not_installed");

    const stopped = new OrcaBridge({
      findBinary: () => "/usr/local/bin/orca-ide",
      mode: () => "user",
      exec: async () => ({
        code: 0,
        stdout: JSON.stringify({ ok: true, result: { version: "0.0.81", runtime: { reachable: false } } }),
        stderr: "",
        timedOut: false,
      }),
    });
    expect((await stopped.status()).status).toMatchObject({ state: "not_running", version: "0.0.81" });

    const boxed = new OrcaBridge({ findBinary: () => "/usr/local/bin/orca-ide", mode: () => "boxed" });
    expect((await boxed.status()).status.state).toBe("unreachable_boxed");

    const sys = new OrcaBridge({ findBinary: () => "/usr/local/bin/orca-ide", mode: () => "system" });
    expect((await sys.status()).status.state).toBe("system_mode");
  });

  test("scrubOrcaText strips repoId::path handles and host paths", () => {
    const clean = scrubOrcaText("Handle repo_abc::/home/alice/repos/loja failed at /home/alice/secret", [
      "/home/alice/repos/loja",
    ]);
    expect(clean).not.toContain("repo_abc::");
    expect(clean).not.toContain("/home/alice");
  });

  test("real Orca CLI JSON shapes: kind chat vs terminal, lastAssistantMessage, numeric updatedAt, worktreeId-matched worker, and read/launch contracts", async () => {
    const wt = "/tmp/fake-wt";
    const bridge = new OrcaBridge({
      findBinary: () => "/usr/local/bin/orca-ide",
      mode: () => "user",
      exec: async (_bin, args) => {
        const key = `${args[0]} ${args[1] ?? ""}`.trim();
        if (args[0] === "status") {
          return {
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              result: {
                app: { running: true, pid: 1234 },
                runtime: { state: "ready", reachable: true, runtimeId: "rt_1", appVersion: "0.0.81" },
                graph: { state: "ready" },
              },
            }),
            stderr: "",
            timedOut: false,
          };
        }
        if (key === "agent installed") {
          return {
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              result: {
                agents: [
                  { id: "claude", name: "Claude Code", default: true },
                  { id: "codex", name: "Codex", default: false },
                ],
              },
            }),
            stderr: "",
            timedOut: false,
          };
        }
        if (key === "worktree show") {
          return {
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              result: {
                worktree: {
                  id: "wt_uuid_1",
                  hostId: "local",
                  workspaceKind: "git",
                  git: { path: wt, branch: BRANCH },
                },
              },
            }),
            stderr: "",
            timedOut: false,
          };
        }
        if (key === "agent list") {
          return {
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              result: {
                agents: [
                  {
                    orcaSessionId: "3540ecf3-47c3-4876-b825-81bf5d6b3595",
                    kind: "chat",
                    agent: "claude",
                    state: "working",
                    worktreeId: "wt_uuid_1",
                    workspace: "frete-gratis",
                    paneKey: "tab1:leaf1",
                    title: "Chat fix",
                    lastAssistantMessage: "Reproduzi o erro no carrinho",
                    updatedAt: 1766330000000,
                  },
                  {
                    orcaSessionId: "8840ecf3-47c3-4876-b825-81bf5d6b9999",
                    kind: "terminal",
                    agent: "codex",
                    state: "done",
                    worktreeId: "wt_uuid_1",
                    workspace: "frete-gratis",
                    paneKey: "tab2:leaf1",
                    title: "Terminal run",
                    lastAssistantMessage: null,
                    updatedAt: 1766320000000,
                  },
                ],
                truncated: false,
              },
            }),
            stderr: "",
            timedOut: false,
          };
        }
        if (key === "orchestration run-list") {
          return {
            code: 0,
            stdout: JSON.stringify({ ok: true, result: { runs: [{ id: "run_1", objective: "Audit checkout" }] } }),
            stderr: "",
            timedOut: false,
          };
        }
        if (key === "orchestration worker-list") {
          return {
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              result: {
                workers: [
                  {
                    dispatchId: "disp_1",
                    taskId: "task_1",
                    runId: "run_1",
                    workerState: "active",
                    dispatchStatus: "running",
                    agentTerminalHandle: "term_1",
                    terminalState: "running",
                    resource: { worktreeId: "wt_uuid_1" },
                    projection: {
                      provider: { id: "codex", model: "gpt-6.3-astra" },
                      host: { id: "local" },
                      workspace: { id: "wt_uuid_1" },
                      stage: { activity: "working" },
                      liveness: { verdict: "alive" },
                      evidence: { lastObservedAt: 1766330500000 },
                    },
                  },
                  {
                    dispatchId: "disp_other",
                    taskId: "task_2",
                    runId: "run_1",
                    workerState: "active",
                    dispatchStatus: "running",
                    resource: { worktreeId: "wt_other" },
                  },
                ],
                counts: { active: 2 },
              },
            }),
            stderr: "",
            timedOut: false,
          };
        }
        if (key === "agent read") {
          return {
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              result: {
                orcaSessionId: "3540ecf3-47c3-4876-b825-81bf5d6b3595",
                kind: "chat",
                agent: "claude",
                source: "chat",
                entries: [
                  {
                    kind: "message",
                    role: "assistant",
                    text: `Checked ${wt}/src/frete.ts`,
                    tools: [{ name: "bash", state: "done" }],
                  },
                  { kind: "tool", name: "edit", state: "done" },
                  { kind: "question", text: "Should we also cover R$ 150?", pending: true },
                ],
                limited: false,
              },
            }),
            stderr: "",
            timedOut: false,
          };
        }
        if (key === "agent launch") {
          return {
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              result: { outcome: { kind: "structured", sessionId: "new_chat_1", handle: "h1" } },
            }),
            stderr: "",
            timedOut: false,
          };
        }
        return { code: 1, stdout: "", stderr: "unexpected", timedOut: false };
      },
    });

    const out = await bridge.inspect(wt);
    expect(out.status).toEqual({ state: "ready", running: true, version: "0.0.81" });
    expect(out.agents).toEqual(["claude", "codex"]);
    expect(out.worktree).toEqual({ linked: true, branch: BRANCH, canActivate: true });

    const chatAgent = out.sessions.find((s) => s.id === "3540ecf3-47c3-4876-b825-81bf5d6b3595");
    const termAgent = out.sessions.find((s) => s.id === "8840ecf3-47c3-4876-b825-81bf5d6b9999");
    const worker = out.sessions.find((s) => s.id === "disp_1");
    expect(out.sessions.find((s) => s.id === "disp_other")).toBeUndefined();

    expect(chatAgent?.canStop).toBe(false);
    expect(chatAgent?.canSend).toBe(true);
    expect(chatAgent?.summary).toBe("Reproduzi o erro no carrinho");
    expect(chatAgent?.updatedAt).toBe(new Date(1766330000000).toISOString());

    expect(termAgent?.canSend).toBe(false);
    expect(termAgent?.canStop).toBe(false);

    expect(worker?.canStop).toBe(true);
    expect(worker?.canSend).toBe(false);
    expect(worker?.agent).toBe("codex");
    expect(worker?.model).toBe("gpt-6.3-astra");
    expect(worker?.state).toBe("working");

    expect(chatAgent).toBeDefined();
    const transcript = await bridge.readSession(wt, { id: chatAgent?.id ?? "", kind: "agent" }, 20);
    expect(transcript.text).toContain("[assistant] Checked <worktree>/src/frete.ts");
    expect(transcript.text).toContain("[tool bash: done]");
    expect(transcript.text).toContain("[tool edit: done]");
    expect(transcript.text).toContain("[question] Should we also cover R$ 150?");

    const launched = await bridge.launchAgent(wt, { agent: "claude", prompt: "Reproduce bug" });
    expect(launched).toEqual({ ok: true, id: "new_chat_1" });
  });
});

describe("handleDevBridge containment, passive peek, and T3 MCP flow", () => {
  test.skipIf(!canGit)(
    "passive status/inspect have zero side effects and path traversal/symlink are refused",
    async () => {
      const { folder, ws } = await makeMissionRepo();
      let startedOrCalled = 0;
      const fakeT3 = {
        peek: async () => ({ installed: true, running: false, version: "0.1.16", syncedCount: 1 }),
        callIfRunning: async () => null,
        call: async () => {
          startedOrCalled++;
          return { ok: true, tool: "t3_thread_list", syncedProviders: [] };
        },
        stop: async () => {
          startedOrCalled++;
          return { stopped: true };
        },
      } as unknown as T3CodeManager;
      const fakeOrca = new OrcaBridge({ findBinary: () => null, mode: () => "user" });

      const st = await handleDevBridge(
        { folder, agentId: AGENT.id, t3Code: fakeT3, orca: fakeOrca },
        { action: "status" },
      );
      expect(st.status?.t3).toEqual({ state: "ready", running: false, version: "0.1.16", syncedCount: 1 });
      expect(startedOrCalled).toBe(0);

      const ins = await handleDevBridge(
        { folder, agentId: AGENT.id, t3Code: fakeT3, orca: fakeOrca },
        { action: "inspect", path: WT },
      );
      expect(ins.inspect?.sessions).toEqual([]);
      expect(startedOrCalled).toBe(0);

      // Path traversal refused
      expect(
        await errorCode(() =>
          handleDevBridge(
            { folder, agentId: AGENT.id, t3Code: fakeT3, orca: fakeOrca },
            { action: "inspect", path: "../outside" },
          ),
        ),
      ).toBe("outside_workspace");

      // Symlink escape refused
      const outside = path.join(ws, "outside-repo");
      mkdirSync(outside, { recursive: true });
      symlinkSync(outside, path.join(folder, ".worktrees/escape"));
      expect(
        await errorCode(() =>
          handleDevBridge(
            { folder, agentId: AGENT.id, t3Code: fakeT3, orca: fakeOrca },
            { action: "inspect", path: ".worktrees/escape" },
          ),
        ),
      ).toBe("outside_workspace");
    },
  );

  test.skipIf(!canGit)(
    "start_t3 uses existing_worktree via MCP, read/stop revalidate session id, stop calls t3_thread_interrupt",
    async () => {
      const { folder, wtAbs, repoAbs } = await makeMissionRepo();
      const mcpCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];
      let running = false;
      let stopServerCalls = 0;

      const fakeT3 = {
        peek: async () => ({ installed: true, running, version: "0.1.16", syncedCount: 1 }),
        callIfRunning: async (_ctx: unknown, req: { tool: string; arguments?: Record<string, unknown> }) => {
          if (!running) return null;
          if (req.tool === "t3_project_list") {
            return {
              ok: true,
              tool: req.tool,
              data: { projects: [{ id: "proj_1", workspaceRoot: repoAbs, name: "loja" }] },
              syncedProviders: [],
            };
          }
          if (req.tool === "t3_thread_list") {
            return {
              ok: true,
              tool: req.tool,
              data: {
                threads: [
                  {
                    id: "th_1",
                    projectId: "proj_1",
                    worktreePath: wtAbs,
                    title: "Fix shipping",
                    workState: "working",
                    model: "gpt-6.3-astra",
                  },
                  {
                    id: "th_other",
                    projectId: "proj_1",
                    worktreePath: "/elsewhere/other",
                    title: "Other",
                    workState: "working",
                  },
                ],
              },
              syncedProviders: [],
            };
          }
          return { ok: true, tool: req.tool, data: {}, syncedProviders: [] };
        },
        call: async (_ctx: unknown, req: { tool: string; arguments?: Record<string, unknown> }) => {
          running = true;
          mcpCalls.push({ tool: req.tool, args: req.arguments ?? {} });
          if (req.tool === "t3_project_list")
            return { ok: true, tool: req.tool, data: { projects: [] }, syncedProviders: [] };
          if (req.tool === "t3_project_create") {
            return {
              ok: true,
              tool: req.tool,
              data: { project: { id: "proj_1", workspaceRoot: repoAbs } },
              syncedProviders: [],
            };
          }
          if (req.tool === "t3_thread_launch") {
            return {
              ok: true,
              tool: req.tool,
              data: {
                thread: {
                  id: "th_1",
                  projectId: "proj_1",
                  worktreePath: wtAbs,
                  title: "Fix shipping",
                  workState: "working",
                },
              },
              syncedProviders: [],
            };
          }
          if (req.tool === "t3_thread_read") {
            return { ok: true, tool: req.tool, text: `Edited ${wtAbs}/index.ts`, syncedProviders: [] };
          }
          return { ok: true, tool: req.tool, data: {}, syncedProviders: [] };
        },
        stop: async () => {
          stopServerCalls++;
          return { stopped: true };
        },
      } as unknown as T3CodeManager;

      const fakeOrca = new OrcaBridge({ findBinary: () => null, mode: () => "user" });
      const ctx = { folder, agentId: AGENT.id, t3Code: fakeT3, orca: fakeOrca };

      const started = await handleDevBridge(ctx, {
        action: "start_t3",
        path: WT,
        repoPath: "repos/loja",
        prompt: "Fix shipping",
        clientRequestId: "req-1",
        instanceId: "dougbot-codex-acc1",
      });
      expect(started.action?.ok).toBe(true);
      expect(mcpCalls.find((c) => c.tool === "t3_project_create")?.args).toEqual({
        workspaceRoot: repoAbs,
        title: "loja",
        createWorkspaceRootIfMissing: false,
      });
      const launchCall = mcpCalls.find((c) => c.tool === "t3_thread_launch")?.args;
      expect(launchCall).toMatchObject({
        projectId: "proj_1",
        title: "Fix shipping",
        clientRequestId: "req-1",
        workspaceStrategy: { type: "existing_worktree", worktreePath: wtAbs },
      });
      // Without `model`, `modelSelection` is omitted so live T3 MCP schema validation never rejects a partial object.
      expect(launchCall?.modelSelection).toBeUndefined();

      // Send uses mode: "auto" so it steers running turns and wakes idle threads.
      const sent = await handleDevBridge(ctx, {
        action: "send",
        path: WT,
        repoPath: "repos/loja",
        tool: "t3",
        sessionId: "th_1",
        message: "Run tests too",
      });
      expect(sent.action?.ok).toBe(true);
      expect(mcpCalls.find((c) => c.tool === "t3_thread_send")?.args).toMatchObject({
        threadId: "th_1",
        message: "Run tests too",
        mode: "auto",
      });

      // Foreign thread from another worktree is rejected by read/stop
      expect(
        await errorCode(() =>
          handleDevBridge(ctx, { action: "read", path: WT, repoPath: "repos/loja", tool: "t3", sessionId: "th_other" }),
        ),
      ).toBe("not_found");

      // Valid thread read scrubs host path
      const read = await handleDevBridge(ctx, {
        action: "read",
        path: WT,
        repoPath: "repos/loja",
        tool: "t3",
        sessionId: "th_1",
      });
      expect(read.read?.text).not.toContain(wtAbs);
      expect(read.read?.text).toContain("<worktree>/index.ts");

      // Stop calls t3_thread_interrupt, NEVER stopServer!
      const stopped = await handleDevBridge(ctx, {
        action: "stop",
        path: WT,
        repoPath: "repos/loja",
        tool: "t3",
        sessionId: "th_1",
      });
      expect(stopped.action?.ok).toBe(true);
      expect(mcpCalls.some((c) => c.tool === "t3_thread_interrupt" && c.args.threadId === "th_1")).toBe(true);
      expect(stopServerCalls).toBe(0);
    },
  );
});

describe("protocol 92 dev.bridge v2 (activate_t3, send modes, answer_pending, allowlist)", () => {
  test("protocol 92 constants and T3_CODE_ALLOWED_TOOLS safety boundary", () => {
    expect(DEV_BRIDGE_PROTOCOL).toBe(89);
    expect(DEV_BRIDGE_V2_PROTOCOL).toBe(92);
    expect(MACHINE_PROTOCOL_VERSION).toBeGreaterThanOrEqual(DEV_BRIDGE_V2_PROTOCOL);

    const allowed = new Set<string>(T3_CODE_ALLOWED_TOOLS);
    for (const tool of [
      "t3_queue",
      "t3_thread_group",
      "t3_thread_update",
      "t3_thread_handoff",
      "t3_worktree_status",
      "t3_attachment_prepare_upload",
      "t3_thread_send_attachments",
    ]) {
      expect(allowed.has(tool)).toBe(true);
    }
    for (const denied of [
      "pull_request_merge",
      "t3_project_delete",
      "request_secret",
      "t3_environment_preferences_update",
      "t3_theme_set",
    ]) {
      expect(allowed.has(denied)).toBe(false);
    }
  });

  test("parseServerFrame and parseDevBridgeInspect validate v2 actions and optional metadata", () => {
    expect(
      parseServerFrame(JSON.stringify({ type: "request", id: "1", op: "dev.bridge", action: "activate_t3", path: WT })),
    ).not.toBeNull();
    expect(
      parseServerFrame(
        JSON.stringify({
          type: "request",
          id: "1",
          op: "dev.bridge",
          action: "send",
          tool: "t3",
          sessionId: "th_1",
          message: "later",
          mode: "queue",
          path: WT,
        }),
      ),
    ).not.toBeNull();
    expect(
      parseServerFrame(
        JSON.stringify({
          type: "request",
          id: "1",
          op: "dev.bridge",
          action: "send",
          tool: "t3",
          sessionId: "th_1",
          message: "bad",
          mode: "restart",
          path: WT,
        }),
      ),
    ).toBeNull();
    expect(
      parseServerFrame(
        JSON.stringify({
          type: "request",
          id: "1",
          op: "dev.bridge",
          action: "answer_pending",
          tool: "t3",
          sessionId: "th_1",
          requestId: "req_1",
          answer: "Use PostgreSQL",
          path: WT,
        }),
      ),
    ).not.toBeNull();
    expect(
      parseServerFrame(
        JSON.stringify({
          type: "request",
          id: "1",
          op: "dev.bridge",
          action: "answer_pending",
          tool: "orca",
          sessionId: "o_1",
          requestId: "req_1",
          answer: "No",
          path: WT,
        }),
      ),
    ).toBeNull();

    const parsed = parseDevBridgeInspect({
      inspect: {
        orca: { state: "ready" },
        t3: { state: "ready" },
        worktree: { linked: false, canActivate: false },
        project: { linked: true, id: "proj_1" },
        sessions: [
          {
            id: "th_child",
            tool: "t3",
            kind: "thread",
            title: "Child thread",
            state: "waiting",
            canSend: true,
            canStop: true,
            pendingQuestion: "Which DB?",
            pendingRequestId: "req_42",
            parentThreadId: "th_parent",
          },
        ],
      },
    });
    expect(parsed?.sessions[0]).toMatchObject({
      pendingRequestId: "req_42",
      parentThreadId: "th_parent",
    });
  });

  test.skipIf(!canGit)("handleDevBridge runs activate_t3, send with mode queue, and answer_pending", async () => {
    const { folder, repoAbs, wtAbs } = await makeMissionRepo();
    const mcpCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const activated: string[] = [];
    const fakeT3 = {
      peek: async () => ({ installed: true, running: true, version: "0.2.0", syncedCount: 1 }),
      activateWorktree: async (wt: string) => {
        activated.push(wt);
        return { ok: true };
      },
      callIfRunning: async (_ctx: unknown, req: { tool: string }) => {
        if (req.tool === "t3_project_list") {
          return {
            ok: true,
            tool: "t3_project_list",
            data: { projects: [{ id: "proj_1", workspaceRoot: repoAbs, name: "loja" }] },
            syncedProviders: [],
          };
        }
        return {
          ok: true,
          tool: "t3_thread_list",
          data: {
            threads: [
              {
                id: "th_1",
                projectId: "proj_1",
                worktreePath: wtAbs,
                title: "Sub thread",
                workState: "waiting",
                hasPendingQuestion: true,
                pendingQuestion: "Run migrations?",
                pendingRequestId: "req_9",
                parentThreadId: "th_root",
              },
            ],
          },
          syncedProviders: [],
        };
      },
      call: async (_ctx: unknown, req: { tool: string; arguments?: Record<string, unknown> }) => {
        mcpCalls.push({ tool: req.tool, args: req.arguments ?? {} });
        if (req.tool === "t3_pending_request" && req.arguments?.action === "read") {
          return {
            ok: true,
            tool: "t3_pending_request",
            data: { requestId: "req_9", questions: [{ id: "q_mig", header: "DB", question: "Run migrations?" }] },
            syncedProviders: [],
          };
        }
        return { ok: true, tool: req.tool, data: { ok: true }, syncedProviders: [] };
      },
    } as unknown as T3CodeManager;
    const fakeOrca = new OrcaBridge({ findBinary: () => null, mode: () => "user" });
    const ctx = { folder, agentId: AGENT.id, t3Code: fakeT3, orca: fakeOrca };

    const act = await handleDevBridge(ctx, { action: "activate_t3", path: WT });
    expect(act.action?.ok).toBe(true);
    expect(activated).toEqual([wtAbs]);

    const sent = await handleDevBridge(ctx, {
      action: "send",
      path: WT,
      repoPath: "repos/loja",
      tool: "t3",
      sessionId: "th_1",
      message: "Follow up later",
      mode: "queue",
    });
    expect(sent.action?.ok).toBe(true);
    expect(mcpCalls.find((c) => c.tool === "t3_thread_send")?.args).toMatchObject({
      threadId: "th_1",
      message: "Follow up later",
      mode: "queue",
    });

    const ans = await handleDevBridge(ctx, {
      action: "answer_pending",
      path: WT,
      repoPath: "repos/loja",
      tool: "t3",
      sessionId: "th_1",
      requestId: "req_9",
      answer: "Yes, run them",
    });
    expect(ans.action?.ok).toBe(true);
    expect(mcpCalls.find((c) => c.tool === "t3_pending_request" && c.args.action === "respond")?.args).toEqual({
      action: "respond",
      threadId: "th_1",
      requestId: "req_9",
      answers: { q_mig: "Yes, run them" },
    });
  });

  test.skipIf(!canGit)(
    "answer_pending refuses non-user_input, resolved, and empty-question requests; parseT3Session filters pendingRequest",
    async () => {
      const { folder, repoAbs, wtAbs } = await makeMissionRepo();
      const fakeOrca = new OrcaBridge({ findBinary: () => null, mode: () => "user" });

      const cases: Array<{ label: string; readData: Record<string, unknown> }> = [
        {
          label: "permission request",
          readData: {
            requestId: "req_perm",
            kind: "permission",
            status: "pending",
            questions: [{ id: "q_1", question: "Allow rm?" }],
          },
        },
        {
          label: "already resolved request",
          readData: {
            requestId: "req_done",
            kind: "user_input",
            status: "resolved",
            questions: [{ id: "q_1", question: "Old question?" }],
          },
        },
        {
          label: "empty questions",
          readData: {
            requestId: "req_empty",
            kind: "user_input",
            status: "pending",
            questions: [],
          },
        },
      ];

      for (const tc of cases) {
        const respondCalls: unknown[] = [];
        const fakeT3 = {
          peek: async () => ({ installed: true, running: true, version: "0.2.0", syncedCount: 1 }),
          callIfRunning: async (_ctx: unknown, req: { tool: string }) => {
            if (req.tool === "t3_project_list") {
              return {
                ok: true,
                tool: "t3_project_list",
                data: { projects: [{ id: "proj_1", workspaceRoot: repoAbs, name: "loja" }] },
                syncedProviders: [],
              };
            }
            return {
              ok: true,
              tool: "t3_thread_list",
              data: {
                threads: [
                  {
                    id: "th_1",
                    projectId: "proj_1",
                    worktreePath: wtAbs,
                    title: tc.label,
                    workState: "waiting",
                    pendingRequest: { id: "ignored_perm", kind: "approval", status: "pending", question: "Approve?" },
                  },
                  {
                    id: "th_resolved",
                    projectId: "proj_1",
                    worktreePath: wtAbs,
                    title: "Resolved pending",
                    workState: "idle",
                    pendingRequest: { id: "ignored_done", kind: "user_input", status: "resolved", question: "Done?" },
                  },
                ],
              },
              syncedProviders: [],
            };
          },
          call: async (_ctx: unknown, req: { tool: string; arguments?: Record<string, unknown> }) => {
            if (req.tool === "t3_pending_request" && req.arguments?.action === "respond") {
              respondCalls.push(req.arguments);
            }
            return { ok: true, tool: req.tool, data: tc.readData, syncedProviders: [] };
          },
        } as unknown as T3CodeManager;
        const ctx = { folder, agentId: AGENT.id, t3Code: fakeT3, orca: fakeOrca };

        const inspected = await handleDevBridge(ctx, { action: "inspect", path: WT, repoPath: "repos/loja" });
        expect(inspected.inspect?.sessions.find((s) => s.id === "th_1")?.pendingRequestId).toBeUndefined();
        expect(inspected.inspect?.sessions.find((s) => s.id === "th_resolved")?.pendingRequestId).toBeUndefined();

        const res = await handleDevBridge(ctx, {
          action: "answer_pending",
          path: WT,
          repoPath: "repos/loja",
          tool: "t3",
          sessionId: "th_1",
          requestId: String(tc.readData.requestId),
          answer: "Yes",
        });
        expect(res.action?.ok).toBe(false);
        expect(respondCalls).toHaveLength(0);
      }
    },
  );
});
