import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { AgentScope, MachineRequest } from "@dougbot/adapters/machine-protocol";
import { ACTIVE_POLL_MS, IDLE_POLL_MS, meetingPollIntervalMs } from "../../../deploy/meeting-bot/poll";
import { AccountBrains, type AccountBrainsOptions } from "../runner/account-brains";
import { type BrainManager, brainKey } from "../runner/brain";
import { BrowserManager } from "../runner/browser";
import { DEFAULT_LIMITS } from "../runner/daemon";
import { LOOK_SCRIPT, lookCommand, lookSettings } from "../runner/desktop-look";
import { type HandlerContext, handleRequest, type RequestScope } from "../runner/handlers";
import { McpBridge, McpIpcClient, type McpTaskInfo, McpToolCache, runMcpServer } from "../runner/mcp";
import { AndroidScreen, PhoneManager, waitForRecorder } from "../runner/phones";

const posix = process.platform !== "win32";
const REPO_ROOT = path.resolve(import.meta.dir, "..", "..", "..");
const SPEECH_DIR = path.join(REPO_ROOT, "deploy", "speech");
const FAKE_AGENT_BROWSER = path.join(import.meta.dir, "runner", "fake-agent-browser.mjs");

const dirs: string[] = [];
const closers: Array<() => Promise<unknown> | unknown> = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (closers.length > 0) {
    const close = closers.pop();
    try {
      await close?.();
    } catch {
      // ignore cleanup failures
    }
  }
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await Bun.sleep(10);
  }
}

/** Valid minimal 1280x800 JPEG header (SOI + SOF0). */
const SAMPLE_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x03, 0x20, 0x05, 0x00, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03,
  0x11, 0x01, 0xff, 0xd9,
]);

/** Valid minimal 1080x2400 PNG header (signature + IHDR). */
function samplePng(width = 1080, height = 2400): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(b);
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

describe("W23 Speech ORT shared thread pool + arena shrinkage", () => {
  test.if(posix)(
    "session_options configures shared global thread pool + CPU arena + shrinkage (stdlib-shimmed)",
    () => {
      const script = `
import json, math, sys, types
sys.path.insert(0, ${JSON.stringify(SPEECH_DIR)})

# Inject stdlib-only shims when numpy / onnxruntime are absent (minimal Ubuntu CI runner)
if "numpy" not in sys.modules:
    try:
        import numpy  # noqa: F401
    except ImportError:
        np_mod = types.ModuleType("numpy")
        np_mod.float32 = float
        np_mod.float64 = float
        np_mod.int64 = int
        class _Arr(list):
            def astype(self, _): return self
            def max(self): return max(self)
            def sum(self): return sum(self)
            def tolist(self): return list(self)
            def __sub__(self, other): return _Arr([x - other for x in self])
            def __truediv__(self, other): return _Arr([x / other for x in self])
            def __getitem__(self, idx):
                if isinstance(idx, tuple):
                    if len(idx) == 2 and idx[0] is None:
                        return _Arr([self[idx[1]]])
                    if len(idx) == 3:
                        row = self[idx[0]][idx[1]]
                        return _Arr([row[i] for i in idx[2]])
                return super().__getitem__(idx)
            @property
            def shape(self):
                return (len(self), len(self[0])) if self and isinstance(self[0], list) else (len(self),)
        np_mod.array = lambda data, dtype=None: _Arr(data)
        np_mod.exp = lambda a: _Arr([math.exp(x) for x in a])
        sys.modules["numpy"] = np_mod

import server

pool_calls = []
class FakeSessionOptions:
    def __init__(self):
        self.use_per_session_threads = True
        self.enable_cpu_mem_arena = False
        self.intra_op_num_threads = 0
        self.inter_op_num_threads = 0
        self.entries = {}
    def add_session_config_entry(self, k, v):
        self.entries[k] = v

class FakeRunOptions:
    def __init__(self):
        self.entries = {}
    def add_run_config_entry(self, k, v):
        self.entries[k] = v

class FakeInferenceSession:
    def __init__(self, fn):
        self.fn = fn
        self.seen_run_options = []
    def run(self, names, feeds, run_options=None):
        self.seen_run_options.append(run_options)
        return [self.fn(names, feeds)]

class FakeRt:
    SessionOptions = FakeSessionOptions
    RunOptions = FakeRunOptions
    InferenceSession = FakeInferenceSession
    @staticmethod
    def set_global_thread_pool_sizes(intra, inter):
        if pool_calls:
            raise RuntimeError("already initialized")
        pool_calls.append((intra, inter))

# 1) Global pool + CPU arena + spinning + env allocators
so1 = server.session_options(FakeRt, 4)
# Second call must swallow "already initialized" cleanly
so2 = server.session_options(FakeRt, 4)
ro = server.shrink_run_options(FakeRt)

# 2) Fallback when set_global_thread_pool_sizes is absent
class LegacyRt:
    SessionOptions = FakeSessionOptions
legacy = server.session_options(LegacyRt, 3)

# 3) _attach_encoder_shrinkage wraps Parakeet encoder session
enc_sess = FakeInferenceSession(lambda n, f: "ok")
class FakeAsr:
    _encoder = enc_sess
class FakeParakeet:
    asr = FakeAsr()
server._attach_encoder_shrinkage(FakeParakeet(), FakeRt, ro)
enc_sess.run(["out"], {"in": 1})

# 4) Models.guess passes run_options when set
import numpy as np
models = server.Models.__new__(server.Models)
models.np = np
models.start = 10
models.ids = np.array([11, 12])
models.codes = ["pt", "ja"]
models.run_options = ro
models.features = lambda clip, lens: ("feat", lens)
w_enc = FakeInferenceSession(lambda n, f: "hid")
logits_row = [0.0] * 20
logits_row[11] = 4.0
logits_row[12] = 0.0
w_dec = FakeInferenceSession(lambda n, f: np.array([[logits_row]], np.float32))
models.encoder = w_enc
models.decoder = w_dec
shares = models.guess(np.array([0.1, 0.2], np.float32))

print(json.dumps({
    "pool_calls": pool_calls,
    "use_per_session_threads": so1.use_per_session_threads,
    "so2_use_per_session_threads": so2.use_per_session_threads,
    "enable_cpu_mem_arena": so1.enable_cpu_mem_arena,
    "entries": so1.entries,
    "shrink": ro.entries,
    "legacy_intra": legacy.intra_op_num_threads,
    "legacy_inter": legacy.inter_op_num_threads,
    "parakeet_enc_shrunk": enc_sess.seen_run_options[0] is ro,
    "whisper_enc_shrunk": w_enc.seen_run_options[0] is ro,
    "whisper_dec_shrunk": w_dec.seen_run_options[0] is ro,
    "pt_top": shares["pt"] > shares["ja"],
}))
`;
      const res = spawnSync("python3", ["-c", script], { encoding: "utf8", timeout: 15_000 });
      expect(res.status).toBe(0);
      const out = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
      expect(out.pool_calls).toEqual([[4, 1]]);
      expect(out.use_per_session_threads).toBe(false);
      expect(out.so2_use_per_session_threads).toBe(false);
      expect(out.enable_cpu_mem_arena).toBe(true);
      expect(out.entries).toEqual({
        "session.use_env_allocators": "1",
        "session.intra_op.allow_spinning": "1",
      });
      expect(out.shrink).toEqual({ "memory.enable_memory_arena_shrinkage": "cpu:0" });
      expect(out.legacy_intra).toBe(3);
      expect(out.legacy_inter).toBe(1);
      expect(out.parakeet_enc_shrunk).toBe(true);
      expect(out.whisper_enc_shrunk).toBe(true);
      expect(out.whisper_dec_shrunk).toBe(true);
      expect(out.pt_top).toBe(true);
    },
  );
});

describe("W23 AccountBrains prewarm routing, hotSpare, Codex ownHome, brainMaxProcesses", () => {
  const ANA: AgentScope = { id: "a1b2c3d4-0000-7000-8000-000000000001", handle: "ana" };
  const BIA: AgentScope = { id: "b2c3d4e5-0000-7000-8000-000000000002", handle: "bia" };
  const SESSION_1 = "0193aaaa-0000-7000-8000-000000000001";
  const SHARED_ACC = "acc-shared-claude";

  function makeScope(): RequestScope {
    return { signal: new AbortController().signal, output: () => {} };
  }

  test("DEFAULT_LIMITS raises brainMaxProcesses on Linux/macOS where MemoryPressureMonitor manages RAM", () => {
    const expected = process.platform === "linux" || process.platform === "darwin" ? 3 : 1;
    expect(DEFAULT_LIMITS.brainMaxProcesses).toBe(expected);
  });

  test("AccountBrains enables hotSpare, handles brain.prewarm on root without forwarding to worker (no double-spawn), and reports warm hits", async () => {
    const root = tempDir("acct-brains-");
    const workerCalls: MachineRequest[] = [];
    const preparedUsers: string[] = [];
    const preparedRooms: Array<[string, number | "probe"]> = [];
    const preparedBridges: string[] = [];

    const opts: AccountBrainsOptions = {
      root,
      accounts: {
        isCliShared: (kind, id) => kind === "claude_code" && id === SHARED_ACC,
        cliSharedState: () => "ready",
        sharedCommand: (prefix) => [...prefix],
        noteRateLimit: () => {},
      },
      users: {
        ensure: (id) => {
          preparedUsers.push(id);
          return { id, user: "agc-shared", uid: 30001, gid: 998 };
        },
        room: (signIn, uid) => {
          preparedRooms.push([signIn.id, uid]);
        },
        bridge: (signIn, agent) => {
          preparedBridges.push(`${signIn.id}:${agent.uid}`);
          return "/tmp/bridge.sock";
        },
        carry: () => {},
      },
      workers: {
        agentReady: async (agent) => ({ id: agent.id, user: `ag-${agent.handle}`, uid: 20001 }),
        turnContext: async () => ({ cwd: root, folder: root }),
        bridge: async () => {},
        tell: () => {},
        hold: () => () => {},
        reclaimBrains: async () => false,
      },
      grants: async () => [],
      agentAccount: (agentId) => (agentId === ANA.id ? SHARED_ACC : null),
      relay: ["/usr/bin/true"],
      shared: () => undefined,
    };

    const hosted = new AccountBrains(opts);
    closers.push(() => hosted.brains.close());

    // hotSpare enabled on AccountBrains' BrainManager
    const managerOpts = (hosted.brains as unknown as { opts: { hotSpare?: boolean } }).opts;
    expect(managerOpts.hotSpare).toBe(true);
    expect(hosted.usesSharedLogin(ANA.id)).toBe(true);
    expect(hosted.usesSharedLogin(BIA.id)).toBe(false);

    const ctx: HandlerContext = {
      workspaceReal: root,
      exec: true,
      token: "tok",
      systemMode: () => true,
      accountBrains: hosted,
      workers: {
        run: async (req) => {
          workerCalls.push(req);
          return { status: "started" };
        },
      },
    };

    // 1) Shared-login agent (ANA) with `first` prewarm MUST NOT forward to worker (prevents 200-400 MB duplicate CLI!)
    const coldRes = await handleRequest(
      ctx,
      { op: "brain.prewarm", agent: ANA, session: SESSION_1, first: { mode: "work" } },
      makeScope(),
    );
    expect(coldRes).toEqual({ status: "unknown" });
    expect(workerCalls).toHaveLength(0);
    // Worker + sign-in user/room/bridge were warmed ahead of the turn
    expect(preparedUsers).toEqual([SHARED_ACC]);
    expect(preparedRooms).toEqual([[SHARED_ACC, 20001]]);
    expect(preparedBridges).toEqual([`${SHARED_ACC}:20001`]);

    // 2) When AccountBrains already holds a warm CLI for the session, prewarm reports `{ status: "warm" }` immediately
    const origWarm = hosted.brains.warm.bind(hosted.brains);
    (hosted.brains as unknown as { warm: BrainManager["warm"] }).warm = (key: string) =>
      key === brainKey(ANA.id, SESSION_1) ? true : origWarm(key);
    const warmRes = await handleRequest(ctx, { op: "brain.prewarm", agent: ANA, session: SESSION_1 }, makeScope());
    expect(warmRes).toEqual({ status: "warm" });
    expect(workerCalls).toHaveLength(0);

    // 3) Non-shared agent (BIA) still forwards to its worker normally
    const otherRes = await handleRequest(
      ctx,
      { op: "brain.prewarm", agent: BIA, session: SESSION_1, first: { mode: "work" } },
      makeScope(),
    );
    expect(otherRes).toEqual({ status: "started" });
    expect(workerCalls).toHaveLength(1);
    expect(workerCalls[0]).toMatchObject({ op: "brain.prewarm", agent: BIA, session: SESSION_1 });
  });

  test("Codex brain.prewarm runs inside system-mode workers even when ctx.ownHome is set", async () => {
    const ws = tempDir("codex-prewarm-ws-");
    const prewarmCalls: Array<{ agentId: string; session: string; cwd: string; contextTokens?: number }> = [];
    const fakeCodexApp = {
      prewarm: async (agentId: string, session: string, cwd: string, _opts: unknown, contextTokens?: number) => {
        prewarmCalls.push({ agentId, session, cwd, contextTokens });
        return "started" as const;
      },
    };

    const ctx: HandlerContext = {
      workspaceReal: ws,
      ownHome: ws, // Set on 100% of system-mode workers!
      exec: true,
      token: "tok",
      codex: {
        runnerHome: ws,
        runs: new Map(),
        app: fakeCodexApp as unknown as NonNullable<HandlerContext["codex"]>["app"],
      },
    };

    const reply = await handleRequest(
      ctx,
      { op: "brain.prewarm", agent: ANA, session: SESSION_1, codex: { contextTokens: 128_000 } },
      makeScope(),
    );
    expect(reply).toEqual({ status: "started" });
    expect(prewarmCalls).toHaveLength(1);
    expect(prewarmCalls[0]?.agentId).toBe(ANA.id);
    expect(prewarmCalls[0]?.session).toBe(SESSION_1);
    expect(prewarmCalls[0]?.cwd).toContain("ana-a1b2c3d4");
    expect(prewarmCalls[0]?.contextTokens).toBe(128_000);
  });
});

describe("W23 MCP persistent Unix socket + integer version check + server push", () => {
  const TASK = "0193aaaa-0000-7000-8000-0000000000aa";
  const TOKEN = "tok-persistent-mcp";
  const SERVER_TOKEN = `agr_${"a".repeat(26)}`;

  test.if(posix)(
    "McpIpcClient reuses 1 Unix socket across many calls, skips full catalog on matching version, and auto-reconnects",
    async () => {
      const dir = tempDir("mcp-persist-");
      const socketPath = path.join(dir, "mcp.sock");
      const info: McpTaskInfo = {
        token: TOKEN,
        missionId: "",
        running: true,
        runId: "0193aaaa-0000-7000-8000-0000000000bb",
        serverToken: SERVER_TOKEN,
      };
      const bridge = new McpBridge({
        socketPath,
        task: (id) => (id === TASK ? info : null),
        callTimeoutMs: 5000,
      });
      closers.push(() => bridge.close());
      await bridge.listen();

      // Realistic 48-tool catalog (~40+ KB JSON)
      const catalog = Array.from({ length: 48 }, (_, i) => ({
        name: `tool_${i}`,
        description: `Description for tool ${i} `.repeat(15),
        inputSchema: {
          type: "object",
          properties: { query: { type: "string", description: "Search query parameter" } },
        },
      }));
      let serverListCalls = 0;
      bridge.attach((frame) => {
        if (frame.type === "mcp.list") {
          serverListCalls++;
          queueMicrotask(() => bridge.tools({ type: "mcp.tools", callId: frame.callId, ok: true, tools: catalog }));
        } else if (frame.type === "mcp.call") {
          queueMicrotask(() =>
            bridge.result({ type: "mcp.result", callId: frame.callId, ok: true, text: `ok:${frame.tool}` }),
          );
        }
      });

      const client = new McpIpcClient(socketPath);
      closers.push(() => client.close());

      // First list returns full catalog + monotonic integer version
      const first = await client.call({ taskId: TASK, token: TOKEN, tool: "", args: {}, kind: "list" });
      expect(first.ok).toBe(true);
      if (!first.ok) throw new Error("expected ok");
      expect(first.tools).toHaveLength(48);
      expect(typeof first.version).toBe("number");
      const version = first.version as number;

      // Subsequent 50 version checks reuse the SAME socket and return tiny `{ unchanged: true }` without full catalog
      for (let i = 0; i < 50; i++) {
        const check = await client.call({
          taskId: TASK,
          token: TOKEN,
          tool: "",
          args: {},
          kind: "list",
          sinceVersion: version,
        });
        expect(check).toEqual({ ok: true, text: "", memo: true, version, unchanged: true });
      }
      // Tool calls also multiplex over the exact same single connection
      const toolReply = await client.call({ taskId: TASK, token: TOKEN, tool: "tool_0", args: { query: "hi" } });
      expect(toolReply).toEqual({ ok: true, text: "ok:tool_0" });
      expect(client.connections).toBe(1);
      expect(serverListCalls).toBe(1);

      // Auto-reconnect after daemon restart
      await bridge.close();
      await bridge.listen();
      bridge.attach((frame) => {
        if (frame.type === "mcp.call") {
          queueMicrotask(() =>
            bridge.result({ type: "mcp.result", callId: frame.callId, ok: true, text: "after-restart" }),
          );
        }
      });
      const afterReconnect = await client.call({ taskId: TASK, token: TOKEN, tool: "get_context", args: {} }, 5000, 10);
      expect(afterReconnect).toEqual({ ok: true, text: "after-restart" });
      expect(client.connections).toBeGreaterThanOrEqual(2);
    },
  );

  test.if(posix)("McpBridge.notifyToolsChanged pushes tools_changed immediately with zero idle polling", async () => {
    const dir = tempDir("mcp-push-");
    const socketPath = path.join(dir, "mcp.sock");
    const info: McpTaskInfo = {
      token: TOKEN,
      missionId: "",
      running: true,
      runId: "0193aaaa-0000-7000-8000-0000000000c1",
      serverToken: SERVER_TOKEN,
    };
    const bridge = new McpBridge({
      socketPath,
      task: (id) => (id === TASK ? info : null),
      callTimeoutMs: 5000,
    });
    closers.push(() => bridge.close());
    await bridge.listen();

    let tools = [{ name: "find_tools", description: "Find", inputSchema: { type: "object", properties: {} } }];
    let listRequests = 0;
    bridge.attach((frame) => {
      if (frame.type === "mcp.list") {
        listRequests++;
        queueMicrotask(() => bridge.tools({ type: "mcp.tools", callId: frame.callId, ok: true, tools }));
      }
    });

    const input = new PassThrough();
    const output = new PassThrough();
    const lines: Record<string, unknown>[] = [];
    output.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString().split("\n").filter(Boolean)) lines.push(JSON.parse(line));
    });

    // Huge pollMs and refreshMs prove notification arrives purely via server push, never via polling!
    const server = runMcpServer({
      taskId: TASK,
      socketPath,
      token: TOKEN,
      input,
      output,
      pollMs: 60_000,
      refreshMs: 60_000,
    });

    const send = (msg: Record<string, unknown>) => input.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
    send({ id: 1, method: "initialize", params: {} });
    send({ id: 2, method: "tools/list" });
    await waitFor(() => lines.some((l) => l.id === 2));
    expect(listRequests).toBe(1);

    // Wait briefly while idle: ZERO extra list polls should fire
    await Bun.sleep(60);
    expect(listRequests).toBe(1);

    // Push a tool catalog change from the bridge: arrives immediately over the persistent socket
    tools = [...tools, { name: "crm_lookup", description: "CRM", inputSchema: { type: "object", properties: {} } }];
    bridge.notifyToolsChanged(TASK);
    await waitFor(() => lines.some((l) => l.method === "notifications/tools/list_changed"), 2000);

    send({ id: 3, method: "tools/list" });
    await waitFor(() => lines.some((l) => l.id === 3));
    const reply3 = lines.find((l) => l.id === 3) as { result: { tools: { name: string }[] } };
    expect(reply3.result.tools.map((t) => t.name)).toEqual(["find_tools", "crm_lookup"]);
    expect(listRequests).toBe(2);

    input.end();
    expect(await server).toBe(0);
  });

  test("McpToolCache skips JSON.stringify and preserves cached list on `{ unchanged: true }`", async () => {
    const tools = [{ name: "alpha", description: "A", inputSchema: { type: "object" } }];
    const seenVersions: Array<number | undefined> = [];
    let announced = 0;
    let callNum = 0;
    const cache = new McpToolCache(
      async (sinceVersion) => {
        seenVersions.push(sinceVersion);
        callNum++;
        if (callNum === 1) return { ok: true, text: "", tools, memo: true, version: 7 };
        return { ok: true, text: "", memo: true, version: 7, unchanged: true };
      },
      { onChange: () => announced++ },
    );

    expect((await cache.get()).map((t) => t.name)).toEqual(["alpha"]);
    expect(await cache.refresh()).toBe(false);
    expect(seenVersions).toEqual([undefined, 7]);
    expect(announced).toBe(0);
    expect((await cache.get()).map((t) => t.name)).toEqual(["alpha"]);
  });
});

describe("W23 BrowserManager.capture() direct HTTP relay & direct CDP fast paths", () => {
  const DEV: AgentScope = { id: "01a142cb-489d-7000-87a3-efb5adb382ca", handle: "dev" };

  function makeFakeBrowserSetup(over: {
    fetch?: typeof fetch;
    connectPage?: (url: string) => unknown;
    fixedPorts?: { cdp: number; stream: number };
  }) {
    const ws = tempDir("br-ws-");
    const home = tempDir("br-home-");
    const logFile = path.join(home, "ab.log");
    const stateFile = path.join(home, "ab-state.json");
    const prevLog = process.env.FAKE_AB_LOG;
    const prevState = process.env.FAKE_AB_STATE;
    process.env.FAKE_AB_LOG = logFile;
    process.env.FAKE_AB_STATE = stateFile;
    closers.push(() => {
      if (prevLog === undefined) delete process.env.FAKE_AB_LOG;
      else process.env.FAKE_AB_LOG = prevLog;
      if (prevState === undefined) delete process.env.FAKE_AB_STATE;
      else process.env.FAKE_AB_STATE = prevState;
    });
    writeFileSync(stateFile, JSON.stringify({ open: true, url: "https://shop.example.com" }));

    const manager = new BrowserManager({
      home,
      secret: async () => null,
      command: [process.execPath, FAKE_AGENT_BROWSER],
      chrome: () => "/opt/google/chrome/chrome",
      chromeVersion: () => "156.0.0.0",
      startChrome: async () => {
        const done = Promise.withResolvers<void>();
        return {
          pid: 45001,
          port: over.fixedPorts?.cdp ?? 19333,
          kill: () => done.resolve(),
          exited: done.promise,
        };
      },
      send: () => true,
      log: () => {},
      ...(over.fetch ? { fetch: over.fetch } : {}),
      ...(over.connectPage ? { connectPage: over.connectPage as never } : {}),
      ...(over.fixedPorts ? { fixedPorts: over.fixedPorts } : {}),
    });
    closers.push(() => manager.close());
    const logged = () =>
      existsSync(logFile)
        ? readFileSync(logFile, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l) as { args: string[] })
        : [];
    return { ws, manager, logged };
  }

  test.if(posix)(
    "capture() uses direct HTTP relay (0 CLI spawns, 0 temp files) when relay endpoint answers",
    async () => {
      const relayCommands: Array<Record<string, unknown>> = [];
      const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/command")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          relayCommands.push(body);
          if (body.action === "screenshot") {
            return new Response(
              JSON.stringify({
                success: true,
                data: {
                  base64: SAMPLE_JPEG.toString("base64"),
                  annotations: [
                    {
                      ref: "e1",
                      number: 1,
                      role: "button",
                      name: "Checkout",
                      box: { x: 5, y: 10, width: 90, height: 32 },
                    },
                  ],
                },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          if (body.action === "evaluate") {
            return new Response(
              JSON.stringify({ success: true, data: { result: [1280, 800, "https://shop.example.com/cart"] } }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const t = makeFakeBrowserSetup({ fetch: fakeFetch, fixedPorts: { cdp: 19334, stream: 41234 } });
      await t.manager.act(DEV, t.ws, {
        op: "browser.act",
        command: "open",
        args: ["https://shop.example.com"],
        timeoutSeconds: 10,
      });
      const spawnsBefore = t.logged().length;
      relayCommands.length = 0;

      const shot = await t.manager.capture(DEV, t.ws);
      expect(shot).toMatchObject({
        width: 1280,
        height: 800,
        viewport: { width: 1280, height: 800 },
        url: "https://shop.example.com/cart",
        marks: [
          { ref: "e1", number: 1, role: "button", name: "Checkout", box: { x: 5, y: 10, width: 90, height: 32 } },
        ],
      });
      expect(Buffer.from(shot.data, "base64").equals(SAMPLE_JPEG)).toBe(true);
      // ZERO CLI spawns during capture() and ZERO temp capture directory created!
      expect(t.logged().length).toBe(spawnsBefore);
      expect(existsSync(path.join(t.ws, ".dougbot", "captures"))).toBe(false);
      expect(relayCommands.map((c) => c.action)).toEqual(["screenshot", "evaluate"]);
    },
  );

  test.if(posix)(
    "capture() uses direct CDP WebSocket (0 CLI spawns, 0 temp files, cleans overlay) when CDP endpoint is available",
    async () => {
      const cdpMethods: string[] = [];
      const fakeFetch = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/json/list")) {
          return new Response(
            JSON.stringify([
              {
                id: "TARGET-1",
                type: "page",
                url: "https://shop.example.com",
                webSocketDebuggerUrl: "ws://127.0.0.1:19335/devtools/page/TARGET-1",
              },
            ]),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      let closedSocket = false;
      const connectPage = () => {
        const sock = {
          onopen: null as null | (() => void),
          onmessage: null as null | ((e: { data: string }) => void),
          onerror: null as null | (() => void),
          onclose: null as null | (() => void),
          send(raw: string) {
            const msg = JSON.parse(raw) as { id: number; method: string; params?: Record<string, unknown> };
            cdpMethods.push(msg.method);
            let result: Record<string, unknown> = {};
            if (msg.method === "Runtime.evaluate") {
              const expr = String(msg.params?.expression ?? "");
              result =
                expr.includes("__agentes_capture_overlay") && expr.includes("annotations")
                  ? {
                      result: {
                        type: "object",
                        value: {
                          viewport: [1024, 768],
                          url: "https://shop.example.com/cdp",
                          annotations: [
                            {
                              ref: "e1",
                              number: 1,
                              role: "link",
                              name: "Home",
                              box: { x: 1, y: 2, width: 50, height: 20 },
                            },
                          ],
                        },
                      },
                    }
                  : { result: { type: "boolean", value: true } };
            } else if (msg.method === "Page.captureScreenshot") {
              result = { data: SAMPLE_JPEG.toString("base64") };
            }
            queueMicrotask(() => sock.onmessage?.({ data: JSON.stringify({ id: msg.id, result }) }));
          },
          close() {
            closedSocket = true;
          },
        };
        queueMicrotask(() => sock.onopen?.());
        return sock;
      };

      const t = makeFakeBrowserSetup({ fetch: fakeFetch, connectPage, fixedPorts: { cdp: 19335, stream: 41235 } });
      await t.manager.act(DEV, t.ws, {
        op: "browser.act",
        command: "open",
        args: ["https://shop.example.com"],
        timeoutSeconds: 10,
      });
      const spawnsBefore = t.logged().length;

      const shot = await t.manager.capture(DEV, t.ws);
      expect(shot).toMatchObject({
        width: 1280,
        height: 800,
        viewport: { width: 1024, height: 768 },
        url: "https://shop.example.com/cdp",
        marks: [{ ref: "e1", number: 1, role: "link", name: "Home", box: { x: 1, y: 2, width: 50, height: 20 } }],
      });
      expect(t.logged().length).toBe(spawnsBefore);
      expect(cdpMethods).toEqual(["Runtime.evaluate", "Page.captureScreenshot", "Runtime.evaluate"]);
      expect(closedSocket).toBe(true);
    },
  );
});

describe("W23 Phones JPEG frame option + poll-ready replacing blind sleeps", () => {
  test.if(posix)(
    "AndroidScreen supports JPEG frame option while preserving device pixel dimensions for input mapping",
    async () => {
      const dir = tempDir("phone-jpeg-");
      const fakeAdb = path.join(dir, "adb");
      const pngHex = samplePng(1080, 2400).toString("hex");
      writeFileSync(
        fakeAdb,
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} -e 'process.stdout.write(Buffer.from("${pngHex}", "hex"))'\n`,
        { mode: 0o755 },
      );

      // JPEG option encodes via jpegEncoder and keeps full device coordinate dimensions (1080x2400)
      const jpegDriver = new AndroidScreen(fakeAdb, "PIXEL-1", process.env, {
        format: "jpeg",
        jpegEncoder: async (png) => {
          expect(png.length).toBe(33);
          return SAMPLE_JPEG;
        },
      });
      const jpegFrame = await jpegDriver.frame(new AbortController().signal);
      expect(jpegFrame.jpeg).toBeDefined();
      expect(jpegFrame.png).toBeUndefined();
      expect(jpegFrame.width).toBe(1080);
      expect(jpegFrame.height).toBe(2400);

      // Graceful fallback to PNG if encoder returns null
      const fallbackDriver = new AndroidScreen(fakeAdb, "PIXEL-1", process.env, {
        format: "jpeg",
        jpegEncoder: async () => null,
      });
      const pngFrame = await fallbackDriver.frame(new AbortController().signal);
      expect(pngFrame.png).toBeDefined();
      expect(pngFrame.jpeg).toBeUndefined();
      expect(pngFrame.width).toBe(1080);
      expect(pngFrame.height).toBe(2400);
    },
  );

  test("waitForRecorder returns promptly when recorder output appears instead of sleeping full 1500 ms", async () => {
    const dir = tempDir("phone-rec-");
    const file = path.join(dir, "flow.mp4");
    const timer = setTimeout(() => writeFileSync(file, "MP4HEADER"), 40);
    try {
      const t0 = performance.now();
      await waitForRecorder(file, 1500, undefined, 20);
      const elapsed = performance.now() - t0;
      expect(elapsed).toBeLessThan(1200);
    } finally {
      clearTimeout(timer);
    }
  });

  test.if(posix)(
    "PhoneManager.unlock polls keyguard readiness instead of blind 700 ms sleep when unlocked or dismissing",
    async () => {
      const dir = tempDir("phone-unlock-");
      const bin = path.join(dir, "bin");
      mkdirSync(bin);
      const countFile = path.join(dir, "kg-count");
      writeFileSync(countFile, "0");
      // Fake adb: returns locked on first KEYGUARD_SHELL check, unlocked on second (simulates fast swipe-lock dismissal)
      const fakeAdbScript = path.join(dir, "fake-adb.cjs");
      writeFileSync(
        fakeAdbScript,
        [
          'const fs = require("node:fs");',
          "const args = process.argv.slice(2);",
          'if (args[0] === "devices") { process.stdout.write("List of devices attached\\nPIX1\\tdevice model:Pixel_8\\n"); process.exit(0); }',
          'if (args[0] === "version") { process.stdout.write("Android Debug Bridge version 1.0.41\\n"); process.exit(0); }',
          'const line = args.slice(3).join(" ");',
          'if (line.includes("echo \\"model=")) { process.stdout.write("model=Pixel 8\\nrelease=15\\nsdk=35\\nboot=1\\n"); process.exit(0); }',
          `if (line.includes("dumpsys window")) { const n = Number(fs.readFileSync(${JSON.stringify(countFile)}, "utf8")) + 1; fs.writeFileSync(${JSON.stringify(countFile)}, String(n)); process.stdout.write(n === 1 ? "mShowingLockscreen=true\\n" : "mShowingLockscreen=false\\n"); process.exit(0); }`,
          'if (line.startsWith("monkey")) { process.stdout.write("Events injected: 1\\n"); process.exit(0); }',
          'process.stdout.write("");',
        ].join("\n"),
      );
      const fakeAdb = path.join(bin, "adb");
      writeFileSync(
        fakeAdb,
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeAdbScript)} "$@"\n`,
        {
          mode: 0o755,
        },
      );
      chmodSync(fakeAdb, 0o755);

      const mgr = new PhoneManager({
        log: () => {},
        onChange: () => {},
        lockDir: path.join(dir, "locks"),
        home: dir,
        platform: "linux",
        env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir },
        adbServer: async () => null,
        // Explicitly omit settleMs so default 700 ms ceiling is exercised via polling!
      });
      closers.push(() => mgr.stop());
      await mgr.poll();

      const out = await mgr.handle(
        {
          op: "phone.launch",
          platform: "android",
          serial: "PIX1",
          app: "com.acme.app",
          holder: { runId: "r1", agentId: "a1", userId: null, since: new Date().toISOString() },
        },
        { folder: dir, resolve: async (p) => p, signal: new AbortController().signal },
      );
      expect(out).toEqual({ output: "Events injected: 1" });
      // Polled keyguard twice (locked -> unlocked) and succeeded immediately without throwing!
      expect(Number(readFileSync(countFile, "utf8"))).toBe(2);
    },
  );
});

describe("W23 desktop-look batched xfconf-query + meeting-bot idle backoff", () => {
  test.if(posix)(
    "LOOK_SCRIPT batches xfconf settings through a single Python invocation without per-setting base64/xargs forks",
    () => {
      expect(LOOK_SCRIPT).toContain("python3 -I -c");
      const root = tempDir("look-batch-");
      const bin = path.join(root, "bin");
      const proc = path.join(root, "proc");
      const calls = path.join(root, "calls");
      const home = path.join(root, "home");
      mkdirSync(bin);
      mkdirSync(path.join(proc, "41"), { recursive: true });
      writeFileSync(path.join(proc, "41", "comm"), "xfce4-session\n");
      writeFileSync(path.join(proc, "41", "environ"), "DISPLAY=:77\0DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/no-bus\0");

      // Spy on xfconf-query AND fail if xargs is ever called in the batched path!
      writeFileSync(
        path.join(bin, "xfconf-query"),
        '#!/bin/sh\n{ printf "%s" "$DBUS_SESSION_BUS_ADDRESS"; for a; do printf " [%s]" "$a"; done; echo; } >> "$CALLS"\n',
        { mode: 0o755 },
      );
      writeFileSync(
        path.join(bin, "xargs"),
        '#!/bin/sh\necho "xargs should not be called when python3 is available" >&2\nexit 99\n',
        { mode: 0o755 },
      );
      writeFileSync(path.join(bin, "setsid"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

      const lookOpts = {
        theme: "stock" as const,
        dock: "docklike" as const,
        agent: { handle: "ada", name: "Ada" },
        shell: "/bin/bash",
        browser: ["/usr/bin/true"],
      };
      const { argv, input } = lookCommand(home, lookOpts, true);
      const run = spawnSync(argv[0] as string, [...argv.slice(1, -1), proc], {
        env: { PATH: `${bin}:/usr/bin:/bin`, DISPLAY: ":77", CALLS: calls },
        input,
        timeout: 10_000,
      });
      expect(run.status).toBe(0);
      const recorded = readFileSync(calls, "utf8").split("\n").filter(Boolean);
      expect(recorded).toHaveLength(lookSettings(home, lookOpts).length);
    },
  );

  test("meetingPollIntervalMs stays 200 ms when active and backs off smoothly to 1000 ms when idle", () => {
    expect(meetingPollIntervalMs({ hasMedia: false, mediaActive: false, idlePolls: 0 })).toBe(IDLE_POLL_MS);
    expect(meetingPollIntervalMs({ hasMedia: true, mediaActive: true, idlePolls: 0 })).toBe(ACTIVE_POLL_MS);
    expect(meetingPollIntervalMs({ hasMedia: true, mediaActive: true, idlePolls: 10 })).toBe(ACTIVE_POLL_MS);
    // Smooth exponential backoff: 200 -> 400 -> 800 -> 1000 -> 1000
    expect(meetingPollIntervalMs({ hasMedia: true, mediaActive: false, idlePolls: 0 })).toBe(200);
    expect(meetingPollIntervalMs({ hasMedia: true, mediaActive: false, idlePolls: 1 })).toBe(400);
    expect(meetingPollIntervalMs({ hasMedia: true, mediaActive: false, idlePolls: 2 })).toBe(800);
    expect(meetingPollIntervalMs({ hasMedia: true, mediaActive: false, idlePolls: 3 })).toBe(1000);
    expect(meetingPollIntervalMs({ hasMedia: true, mediaActive: false, idlePolls: 20 })).toBe(1000);
  });
});
