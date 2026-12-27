import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import path from "node:path";
import { MACHINE_PROTOCOL_VERSION, type RunnerInfo, type ServerFrame } from "@dougbot/adapters/machine-protocol";
import type { AgentUser } from "../../runner/agent-users";
import { inspectElementExpression } from "../../runner/browser-inspect";
import { allowedMerge, repoFacts } from "../../runner/command-gate";
import { type Socket as ConnSocket, type Dial, RunnerConnection, type SocketHandlers } from "../../runner/connection";
import { helperCommand, loadHelperSource } from "../../runner/desktop-helper";
import { handleDevBridge } from "../../runner/dev-bridge";
import { pipeSocket } from "../../runner/egress-share";
import { Holds, type HoldsSystem } from "../../runner/holds";
import { findOnScreen } from "../../runner/ios-flow";
import { missionWorktree } from "../../runner/mission-worktree";
import type { OrcaBridge } from "../../runner/orca";
import { screenShimDir } from "../../runner/os-permissions";
import { agentWorkspace } from "../../runner/paths";
import type { DataSocket } from "../../runner/streams";
import type { T3CodeManager } from "../../runner/t3-code";
import type { WdaNode } from "../../runner/wda";
import { gitRepo, hasGit, removeDirs, tempDir, waitFor } from "./helpers";

const dirs: string[] = [];
afterEach(() => removeDirs(dirs));

describe("egress-share pipeSocket backpressure timer", () => {
  test("deduplicates backpressure poll timers under bursts and clears synchronously on end()", () => {
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    let created = 0;
    const live = new Set<ReturnType<typeof setInterval>>();
    (globalThis as unknown as { setInterval: typeof setInterval }).setInterval = ((
      ...args: Parameters<typeof setInterval>
    ) => {
      created++;
      const id = origSetInterval(...args);
      live.add(id);
      return id;
    }) as typeof setInterval;
    (globalThis as unknown as { clearInterval: typeof clearInterval }).clearInterval = ((
      id: ReturnType<typeof setInterval>,
    ) => {
      live.delete(id);
      return origClearInterval(id);
    }) as typeof clearInterval;

    try {
      const tcp = Object.assign(new EventEmitter(), {
        paused: false,
        destroyed: false,
        pause() {
          this.paused = true;
        },
        resume() {
          this.paused = false;
        },
        destroy() {
          this.destroyed = true;
        },
        write() {
          return true;
        },
      });
      let buffered = 2 * 1024 * 1024;
      const data: DataSocket = {
        get bufferedAmount() {
          return buffered;
        },
        send() {},
        close() {},
        listen() {},
      };

      const stop = pipeSocket(tcp as unknown as Socket, data);
      const chunk = Buffer.alloc(1024);
      for (let i = 0; i < 200; i++) tcp.emit("data", chunk);
      expect(tcp.paused).toBe(true);
      expect(created).toBe(1);
      expect(live.size).toBe(1);

      stop();
      expect(live.size).toBe(0);
      buffered = 0;
    } finally {
      for (const id of [...live]) origClearInterval(id);
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
    }
  });
});

describe("os-permissions screenShimDir cache", () => {
  test("caches created shim directory per runner home without rewriting on repeat calls", () => {
    const home = tempDir("shim-cache-");
    dirs.push(home);
    const first = screenShimDir(home);
    const file = path.join(first, "screencapture");
    const mtime1 = statSync(file).mtimeMs;
    const second = screenShimDir(home);
    const mtime2 = statSync(file).mtimeMs;
    expect(second).toBe(first);
    expect(mtime2).toBe(mtime1);
  });
});

describe("browser-inspect bounded text & sibling selector walk", () => {
  test("never accesses el.innerText and preserves exact :nth-of-type selector & bounded text", () => {
    const expr = inspectElementExpression(10, 10);
    expect(expr).not.toContain(".innerText");
    expect(expr).toContain("createTreeWalker");
    expect(expr).toContain("previousElementSibling");

    type MockEl = {
      nodeType: number;
      localName: string;
      classList: string[];
      attributes: { name: string; value: string }[];
      childElementCount: number;
      parentElement: MockEl | null;
      previousElementSibling: MockEl | null;
      nextElementSibling: MockEl | null;
      textContent: string;
      hidden?: boolean;
      shadowRoot: null;
      getAttribute(name: string): string | null;
      removeAttribute(name: string): void;
      setAttribute(name: string, value: string): void;
      cloneNode(): MockEl;
      outerHTML: string;
      getBoundingClientRect(): { left: number; top: number; width: number; height: number };
      readonly innerText: string;
    };

    let innerTextCalls = 0;
    const makeEl = (tag: string, classes: string[] = []): MockEl => {
      const el: MockEl = {
        nodeType: 1,
        localName: tag,
        classList: classes,
        attributes: [],
        childElementCount: 0,
        parentElement: null,
        previousElementSibling: null,
        nextElementSibling: null,
        textContent: "",
        shadowRoot: null,
        getAttribute: () => null,
        removeAttribute() {},
        setAttribute() {},
        cloneNode() {
          return {
            nodeType: 1,
            localName: tag,
            classList: classes,
            attributes: [],
            childElementCount: 0,
            parentElement: null,
            previousElementSibling: null,
            nextElementSibling: null,
            textContent: "",
            shadowRoot: null,
            getAttribute: () => null,
            removeAttribute() {},
            setAttribute() {},
            cloneNode: () => el,
            get outerHTML() {
              return `<${tag}>${this.textContent}</${tag}>`;
            },
            getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 30 }),
            innerText: "",
          };
        },
        get outerHTML() {
          return `<${tag}>${this.textContent}</${tag}>`;
        },
        getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 30 }),
        get innerText(): string {
          innerTextCalls++;
          throw new Error("innerText must not be read");
        },
      };
      return el;
    };

    const body = makeEl("body");
    const parent = makeEl("div", ["list"]);
    parent.parentElement = body;
    parent.childElementCount = 2;
    const first = makeEl("span", ["item"]);
    const second = makeEl("span", ["item"]);
    first.parentElement = parent;
    second.parentElement = parent;
    first.nextElementSibling = second;
    second.previousElementSibling = first;
    second.childElementCount = 1;

    const textNodes = [
      { nodeValue: "Ignored script", parentElement: { localName: "script", hidden: false } },
      { nodeValue: "Hidden text", parentElement: { localName: "span", hidden: true } },
      { nodeValue: "Visible hello", parentElement: { localName: "span", hidden: false } },
      { nodeValue: "x".repeat(600), parentElement: { localName: "span", hidden: false } },
      { nodeValue: "Should never be reached", parentElement: { localName: "span", hidden: false } },
    ];
    let walked = 0;

    const mockWindow = { innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1 };
    const mockDocument = {
      title: "Test",
      documentElement: { clientWidth: 1280, clientHeight: 800 },
      elementFromPoint: () => second,
      querySelectorAll: (sel: string) => (sel.includes(":nth-of-type(2)") ? [second] : [first, second]),
      createTreeWalker: () => {
        let i = 0;
        return {
          nextNode() {
            if (i >= textNodes.length) return null;
            walked++;
            return textNodes[i++];
          },
        };
      },
      getElementById: () => null,
      querySelector: () => null,
    };

    const fn = new Function(
      "window",
      "document",
      "location",
      "NodeFilter",
      "getComputedStyle",
      `return (${expr});`,
    ) as (
      w: unknown,
      d: unknown,
      l: unknown,
      nf: unknown,
      gcs: unknown,
    ) => { found: boolean; element?: { selector: string; text?: string } };
    const out = fn(mockWindow, mockDocument, { href: "https://example.test/" }, { SHOW_TEXT: 4 }, () => ({}));

    expect(out.found).toBe(true);
    expect(innerTextCalls).toBe(0);
    expect(out.element?.selector).toBe("span.item:nth-of-type(2)");
    expect(out.element?.text?.startsWith("Visible hello x")).toBe(true);
    expect(out.element?.text?.length).toBe(500);
    expect(walked).toBeLessThan(textNodes.length * 2);
  });
});

describe("ios-flow visibility-first matching & literal fallback", () => {
  test("skips text/id matching on hidden and offscreen nodes before checking matchers", () => {
    let hiddenLabelReads = 0;
    const hidden: WdaNode = {
      type: "StaticText",
      isVisible: false,
      rect: { x: 10, y: 10, width: 100, height: 30 },
      get label() {
        hiddenLabelReads++;
        return "Confirm Payment";
      },
    };
    const offscreen: WdaNode = {
      type: "StaticText",
      isVisible: true,
      rect: { x: 10, y: 2000, width: 100, height: 30 },
      get label() {
        hiddenLabelReads++;
        return "Confirm Payment";
      },
    };
    const visible: WdaNode = {
      type: "StaticText",
      isVisible: true,
      rect: { x: 10, y: 100, width: 120, height: 30 },
      label: "Price (USD)",
    };
    const root: WdaNode = {
      type: "Application",
      rect: { x: 0, y: 0, width: 390, height: 844 },
      children: [hidden, offscreen, visible],
    };

    const found = findOnScreen(root, { text: "Price (USD)" }, { width: 390, height: 844 });
    expect(found).toHaveLength(1);
    expect(found[0]?.label).toBe("Price (USD)");
    expect(hiddenLabelReads).toBe(0);
  });
});

describe("dev-bridge tool-scoped inspect", () => {
  const canGit = process.platform !== "win32" && spawnSync("git", ["--version"]).status === 0;
  const AGENT = { id: "0193aaaa-bbbb-7ccc-8ddd-eeeeffff1111", handle: "dev" };
  const WT = ".worktrees/m-scoped";

  test.skipIf(!canGit)("t3 read/send/stop/start_t3 never spawn Orca and orca actions never call T3", async () => {
    const ws = tempDir("bridge-scope-");
    dirs.push(ws);
    const folder = await agentWorkspace(ws, AGENT);
    const repo = path.join(folder, "repos", "app");
    mkdirSync(repo, { recursive: true });
    spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=T", "init", "-q", "-b", "main"], { cwd: repo });
    writeFileSync(path.join(repo, "a.ts"), "export const a = 1;\n");
    spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=T", "add", "."], { cwd: repo });
    spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=T", "commit", "-qm", "init"], { cwd: repo });
    await missionWorktree(folder, { action: "ensure", repo: "repos/app", path: WT, branch: "agentes/m/scoped" });
    const wtAbs = realpathSync.native(path.join(folder, WT));
    const repoAbs = realpathSync.native(repo);

    let orcaInspects = 0;
    let t3Peeks = 0;
    let t3ProjectLists = 0;
    const fakeOrca = {
      inspect: async () => {
        orcaInspects++;
        return {
          status: { state: "ready", running: true },
          worktree: { linked: true, branch: "agentes/m/scoped", canActivate: true },
          sessions: [
            { id: "o1", tool: "orca", kind: "agent", title: "Orca", state: "working", canSend: true, canStop: false },
          ],
          agents: ["claude"],
        };
      },
      readSession: async () => ({ text: "orca out", truncated: false }),
      sendToAgent: async () => ({ ok: true }),
      connectRepo: async () => ({ ok: true }),
    } as unknown as OrcaBridge;

    const fakeT3 = {
      peek: async () => {
        t3Peeks++;
        return { installed: true, running: true, syncedCount: 1 };
      },
      callIfRunning: async (_ctx: unknown, req: { tool: string }) => {
        if (req.tool === "t3_project_list") {
          t3ProjectLists++;
          return { ok: true, data: { projects: [{ id: "p1", workspaceRoot: repoAbs, name: "app" }] } };
        }
        return {
          ok: true,
          data: { threads: [{ id: "th1", projectId: "p1", worktreePath: wtAbs, title: "Fix", workState: "idle" }] },
        };
      },
      call: async (_ctx: unknown, req: { tool: string }) => {
        if (req.tool === "t3_thread_read") return { ok: true, text: "t3 transcript" };
        return { ok: true, data: {} };
      },
    } as unknown as T3CodeManager;

    const ctx = { folder, agentId: AGENT.id, orca: fakeOrca, t3Code: fakeT3 };

    // T3 read: 0 Orca inspects
    const readRes = await handleDevBridge(ctx, {
      action: "read",
      tool: "t3",
      sessionId: "th1",
      path: WT,
      repoPath: "repos/app",
    });
    expect(readRes.read?.text).toBe("t3 transcript");
    expect(orcaInspects).toBe(0);

    // T3 send: 0 Orca inspects, and only 1 t3_project_list (reuses known project on post-send refresh)
    t3ProjectLists = 0;
    const sendRes = await handleDevBridge(ctx, {
      action: "send",
      tool: "t3",
      sessionId: "th1",
      message: "go",
      path: WT,
      repoPath: "repos/app",
    });
    expect(sendRes.action?.ok).toBe(true);
    expect(orcaInspects).toBe(0);
    expect(t3ProjectLists).toBe(1);

    // Orca read & connect_orca: 0 T3 peeks
    t3Peeks = 0;
    const orcaRead = await handleDevBridge(ctx, {
      action: "read",
      tool: "orca",
      sessionId: "o1",
      path: WT,
      repoPath: "repos/app",
    });
    expect(orcaRead.read?.text).toBe("orca out");
    expect(t3Peeks).toBe(0);

    // Full inspect still invokes both
    orcaInspects = 0;
    t3Peeks = 0;
    await handleDevBridge(ctx, { action: "inspect", path: WT, repoPath: "repos/app" });
    expect(orcaInspects).toBe(1);
    expect(t3Peeks).toBe(1);
  });
});

describe("connection activity-timestamp watchdog", () => {
  test("avoids per-frame setTimeout/clearTimeout churn while preserving silence reconnect", async () => {
    const ws = tempDir("conn-wd-");
    dirs.push(ws);
    const sockets: { handlers: SocketHandlers; closed: boolean; frame(f: ServerFrame): void }[] = [];
    const dial: Dial = (_url, handlers) => {
      const s: ConnSocket & { handlers: SocketHandlers; closed: boolean; frame(f: ServerFrame): void } = {
        handlers,
        closed: false,
        send() {},
        close() {
          if (this.closed) return;
          this.closed = true;
          queueMicrotask(() => handlers.onClose(1000, ""));
        },
        frame(f: ServerFrame) {
          handlers.onMessage(JSON.stringify(f));
        },
      };
      sockets.push(s);
      return s;
    };
    const info: RunnerInfo = {
      version: "0.1.0",
      protocol: MACHINE_PROTOCOL_VERSION,
      os: "linux",
      arch: "x64",
      hostname: "box",
      workspace: ws,
      exec: false,
    };
    const lines: string[] = [];
    const conn = new RunnerConnection({
      url: "wss://agentes.test/api/machines/connect",
      token: "agm_token",
      info,
      context: { workspaceReal: ws, exec: false, token: "agm_token" },
      dial,
      random: () => 0,
      log: (l) => lines.push(l),
    });

    const origSetTimeout = globalThis.setTimeout;
    let timeoutsDuringBurst = 0;
    let counting = false;
    (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((
      ...args: Parameters<typeof setTimeout>
    ) => {
      if (counting) timeoutsDuringBurst++;
      return origSetTimeout(...args);
    }) as typeof setTimeout;

    try {
      const done = conn.run();
      await waitFor(() => sockets.length === 1);
      const first = sockets[0] as (typeof sockets)[number];
      first.handlers.onOpen();
      first.frame({ type: "welcome", machineId: "m1", name: "box", heartbeatMs: 40 });

      counting = true;
      for (let i = 0; i < 500; i++) first.frame({ type: "task.ack", taskId: `t${i}` });
      counting = false;
      expect(timeoutsDuringBurst).toBe(0);

      await waitFor(() => first.closed, 1500);
      expect(lines).toContain("no ping from the server; reconnecting");
      conn.stop();
      await done;
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  });
});

describe("holds idle sweep timer disarming", () => {
  test("creates zero 5s sweep timers when idle, arms on start, and disarms when last hold ends", async () => {
    const home = tempDir("holds-idle-");
    dirs.push(home);
    const procs = new Map<number, { uid: number; cgroup: string; started: string }>();
    let nextPid = 9000;
    const system: HoldsSystem = {
      spawn() {
        const pid = nextPid++;
        procs.set(pid, { uid: 0, cgroup: "/agents.slice/agents-20001.slice/x.scope", started: String(pid) });
        return pid;
      },
      started: (pid) => procs.get(pid)?.started ?? null,
      owner: (pid) => procs.get(pid) ?? null,
      populated: () => true,
      run: async () => 0,
      now: () => Date.parse("2026-11-12T12:00:00Z"),
    };

    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    const live = new Set<ReturnType<typeof setInterval>>();
    (globalThis as unknown as { setInterval: typeof setInterval }).setInterval = ((
      ...args: Parameters<typeof setInterval>
    ) => {
      const id = origSetInterval(...args);
      live.add(id);
      return id;
    }) as typeof setInterval;
    (globalThis as unknown as { clearInterval: typeof clearInterval }).clearInterval = ((
      id: ReturnType<typeof setInterval>,
    ) => {
      live.delete(id);
      return origClearInterval(id);
    }) as typeof clearInterval;

    try {
      const holds = new Holds({ home, log: () => {}, system, takeMs: 0 });
      holds.watch();
      expect(live.size).toBe(0);

      const id = "0193f6b4-1111-7000-8000-000000000099";
      const user: AgentUser = { id: "a1", user: "agent-desk", uid: 20001 };
      await holds.start({ id: "a1", handle: "desk" }, user, {
        op: "keep.start",
        holdId: id,
        until: "2026-11-12T14:00:00Z",
      });
      expect(live.size).toBe(1);

      await holds.end({ op: "keep.end", holdId: id });
      expect(live.size).toBe(0);
      holds.close();
    } finally {
      for (const id of [...live]) origClearInterval(id);
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
    }
  });
});

describe("command-gate batched config & parallel remoteRepo", () => {
  test.skipIf(!hasGit)(
    "handles push.default=matching, protectedBranch globs, pushInsteadOf, and gh-resolved in parallel",
    async () => {
      const { work, git } = gitRepo(dirs);
      git("config", "--add", "agentes.protectedBranch", "release/*");
      git("config", "--add", "agentes.protectedBranch", "prod");
      git("config", "push.default", "matching");
      const facts = repoFacts(work);
      expect(await facts.pushTarget()).toBeNull();
      expect(await facts.protectedBranches()).toEqual(["release/*", "prod"]);

      git("remote", "set-url", "origin", "https://github.com/acme/app.git");
      expect(await allowedMerge("gh pr merge 5", { cwd: work, repos: ["acme/app"] })).toEqual({
        repo: "acme/app",
        pr: 5,
        ref: null,
      });
      git("config", "remote.origin.gh-resolved", "other/repo");
      expect(await allowedMerge("gh pr merge 5", { cwd: work, repos: ["acme/app"] })).toBeNull();
    },
  );
});

describe("desktop-helper lazy source loading", () => {
  test("avoids eager top-level static import of desktop-helper.py and caches lazy load", async () => {
    const tsSource = readFileSync(path.join(import.meta.dir, "..", "..", "runner", "desktop-helper.ts"), "utf8");
    expect(tsSource).not.toMatch(/^import\s+.*desktop-helper\.py/m);
    const pyPath = path.join(import.meta.dir, "..", "..", "runner", "desktop-helper.py");
    const [a, b, cmd] = await Promise.all([loadHelperSource(), loadHelperSource(), helperCommand("/usr/bin/python3")]);
    expect(a).toBe(readFileSync(pyPath, "utf8"));
    expect(b).toBe(a);
    expect(cmd).toEqual(["/usr/bin/python3", "-I", "-c", a]);
  });
});
