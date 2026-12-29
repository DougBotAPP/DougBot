import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { TASK_LIMITS } from "@dougbot/adapters/machine-protocol";
import { BrainManager, SESSION_SYSTEM_KEEP_MS } from "../../runner/brain";
import { CodexAppServers } from "../../runner/brain-codex-app";
import { KEEPER_STATE } from "../../runner/desktop-look";
import { DesktopSessions, type DesktopSystem, PARK_AFTER_MS, type ProcessStat } from "../../runner/desktop-session";
import { PhoneManager } from "../../runner/phones";
import { parseOutputLine, TaskManager } from "../../runner/tasks";

const tempDirs: string[] = [];
function makeTmp(prefix: string) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("DesktopSessions ProcessIndex, makeRoom, parkIdle, and sweep parity", () => {
  function buildFixture(count: number, opts: { parkDelayMs?: number } = {}) {
    const root = makeTmp("dougbot-ds-parity-");
    mkdirSync(path.join(root, "desktop"), { recursive: true });
    const stats: ProcessStat[] = [];
    const envs = new Map<number, Record<string, string>>();
    const cwds = new Map<number, string>();
    const alivePids = new Map<number, string[]>();
    const files = new Set<string>();
    const killedAt = new Map<number, number>();
    let procCalls = 0;
    const envCallsByPid = new Map<number, number>();
    let maxConcurrentEnds = 0;
    let activeEnds = 0;

    const agents = Array.from({ length: count }, (_, i) => ({
      id: `00000000-0000-7000-8000-${String(i + 1).padStart(12, "0")}`,
      handle: `bot${i}`,
    }));

    const sys: DesktopSystem = {
      platform: "linux",
      pty: true,
      runtime: "Bun 1.4.4",
      uid: 1000,
      which: (cmd) => `/usr/bin/${cmd}`,
      exists: (f) => files.has(f),
      spawn: () => ({ pid: 0, exited: Promise.resolve(0) }),
      cmdline: (pid) => {
        const k = killedAt.get(pid);
        if (k !== undefined) {
          if (!opts.parkDelayMs || Date.now() - k >= opts.parkDelayMs) {
            if (alivePids.has(pid)) {
              alivePids.delete(pid);
              activeEnds = Math.max(0, activeEnds - 1);
            }
            return null;
          }
        }
        return alivePids.get(pid) ?? null;
      },
      cwd: (pid) => cwds.get(pid) ?? null,
      environ: (pid) => {
        envCallsByPid.set(pid, (envCallsByPid.get(pid) ?? 0) + 1);
        return envs.get(pid) ?? null;
      },
      kill: (pid) => {
        if (!killedAt.has(pid) && alivePids.get(pid)?.[0] === "Xtigervnc") {
          activeEnds++;
          if (activeEnds > maxConcurrentEnds) maxConcurrentEnds = activeEnds;
        }
        killedAt.set(pid, Date.now());
      },
      processes: () => {
        procCalls++;
        return stats;
      },
      unixSockets: () => "",
    };

    let clock = 1_000_000;
    let freeBytes = 100 * 1024 * 1024;
    const logs: string[] = [];
    const ds = new DesktopSessions({
      home: root,
      log: (l) => logs.push(l),
      user: async (a) => ({
        prefix: [],
        env: { PATH: "/usr/bin" },
        home: path.join(root, "homes", a.handle),
        dir: path.join(root, "homes", a.handle, ".dougbot", "desktop"),
      }),
      system: sys,
      now: () => clock,
      memAvailable: () => freeBytes,
    });

    const desktops = (ds as unknown as { desktops: Map<string, Record<string, unknown>> }).desktops;
    const homes: string[] = [];
    for (let i = 0; i < count; i++) {
      const a = agents[i] as (typeof agents)[number];
      const display = 20 + i;
      const xvncPid = 1000 + i * 20;
      const dbusPid = xvncPid + 1;
      const sessPid = xvncPid + 2;
      const panelPid = xvncPid + 3;
      const termPid = xvncPid + 4;
      const shellPid = xvncPid + 5;
      const home = path.join(root, "homes", a.handle);
      homes.push(home);
      mkdirSync(path.join(home, ".dougbot", "desktop"), { recursive: true });
      const bus = path.join(home, ".dougbot", "desktop", "bus.sock");
      files.add(bus);
      const keeperFile = path.join(home, KEEPER_STATE);
      mkdirSync(path.dirname(keeperFile), { recursive: true });
      writeFileSync(keeperFile, JSON.stringify({ v: 1, browser: false, apps: [] }));

      alivePids.set(xvncPid, ["Xtigervnc", `:${display}`]);
      alivePids.set(dbusPid, ["dbus-launch", "xfce4-session"]);
      stats.push(
        { pid: dbusPid, ppid: 1, name: "dbus-launch", start: 10, cpu: 0 },
        { pid: sessPid, ppid: dbusPid, name: "xfce4-session", start: 11, cpu: 0.2 },
        { pid: panelPid, ppid: sessPid, name: "xfce4-panel", start: 12, cpu: 0.3 },
        { pid: termPid, ppid: 1, name: "xfce4-terminal", start: 20, cpu: 0.1 },
        { pid: shellPid, ppid: termPid, name: "bash", start: 21, cpu: 0.1 },
      );
      envs.set(sessPid, { DISPLAY: `:${display}`, DBUS_SESSION_BUS_ADDRESS: `unix:path=${bus},guid=01` });
      envs.set(panelPid, { DISPLAY: `:${display}` });
      envs.set(termPid, { DISPLAY: `:${display}` });
      cwds.set(shellPid, home);

      desktops.set(a.id, {
        agent: a,
        display,
        pid: xvncPid,
        sessionPid: dbusPid,
        home,
        socket: path.join(home, ".dougbot", "desktop", "vnc.sock"),
        xauthority: path.join(home, ".dougbot", "desktop", "Xauthority"),
        passwd: path.join(home, ".dougbot", "desktop", "passwd"),
        passwords: { full: "a", view: "b" },
        startedAt: 1000,
        lastUsed: 1000 + i * 1000,
        streams: 0,
        file: path.join(root, "desktop", `${i}.json`),
        refresh: { current: false, queued: false, params: true, look: true },
        untold: false,
      });
    }
    clock = 1000 + 2 * PARK_AFTER_MS;

    return {
      ds,
      agents,
      homes,
      stats,
      envs,
      files,
      logs,
      desktops,
      setFree: (b: number) => {
        freeBytes = b;
      },
      getProcCalls: () => procCalls,
      getEnvCallsByPid: () => envCallsByPid,
      getMaxConcurrentEnds: () => maxConcurrentEnds,
      resetCounts: () => {
        procCalls = 0;
        envCallsByPid.clear();
      },
    };
  }

  test("makeRoom picks oldest parkable desktop with 1 /proc scan per iteration and skips busy oldest", async () => {
    const f = buildFixture(6);
    // Oldest (bot0) runs a command in its terminal; 2nd oldest (bot1) has an editor open; bot2 is oldest parkable.
    f.stats.push({ pid: 9999, ppid: 1005, name: "node", start: 30, cpu: 2 });
    writeFileSync(
      path.join(f.homes[1] as string, KEEPER_STATE),
      JSON.stringify({ v: 1, browser: false, apps: [{ argv: ["mousepad", "a.txt"], cwd: f.homes[1] }] }),
    );
    // Free memory after 1 desktop is parked
    (f.ds as unknown as { opts: { memAvailable: () => number } }).opts.memAvailable = () =>
      f.desktops.size <= 5 ? 4 * 1024 ** 3 : 100;

    f.resetCounts();
    const agent = (i: number) => {
      const a = f.agents[i];
      if (!a) throw new Error(`missing agent ${i}`);
      return a;
    };
    expect(await f.ds.makeRoom("requester")).toBe(true);
    // bot0 and bot1 still running, bot2 parked, bot3..bot5 untouched
    expect(f.ds.status(agent(0)).running).toBe(true);
    expect(f.ds.status(agent(1)).running).toBe(true);
    expect(f.ds.status(agent(2)).running).toBe(false);
    expect(f.ds.status(agent(3)).running).toBe(true);
    // Exactly 1 /proc scan for the whole iteration (not 6 for filter + 1 for serial + 1 for end)
    expect(f.getProcCalls()).toBe(1);
    // Each xfce4-terminal environ read at most once
    for (const calls of f.getEnvCallsByPid().values()) expect(calls).toBe(1);
    f.ds.close();
  });

  test("parkIdle shares 1 /proc snapshot and parks eligible desktops concurrently while respecting holds", async () => {
    const f = buildFixture(5, { parkDelayMs: 60 });
    const agent = (i: number) => {
      const a = f.agents[i];
      if (!a) throw new Error(`missing agent ${i}`);
      return a;
    };
    // bot0 has a viewer, bot1 has a running terminal command -> only bot2, bot3, bot4 are parkable.
    const release = f.ds.hold(agent(0).id);
    f.stats.push({ pid: 9998, ppid: 1025, name: "vite", start: 30, cpu: 1 });
    f.resetCounts();

    const parked = await f.ds.parkIdle();
    release?.();
    expect(parked).toBe(3);
    expect(f.ds.status(agent(0)).running).toBe(true);
    expect(f.ds.status(agent(1)).running).toBe(true);
    expect(f.ds.status(agent(2)).running).toBe(false);
    expect(f.ds.status(agent(3)).running).toBe(false);
    expect(f.ds.status(agent(4)).running).toBe(false);
    expect(f.getProcCalls()).toBe(1);
    expect(f.getMaxConcurrentEnds()).toBeGreaterThanOrEqual(2);
    f.ds.close();
  });

  test("sweep reads each process environ at most once across all desktops while keeping brokenOf and open-folder parity", async () => {
    const f = buildFixture(6);
    // Remove panel for bot3 so brokenOf detects missing panel
    const panelIdx = f.stats.findIndex((p) => p.pid === 1000 + 3 * 20 + 3);
    f.stats.splice(panelIdx, 1);
    f.resetCounts();

    await f.ds.sweep();
    expect(f.getProcCalls()).toBe(1);
    for (const calls of f.getEnvCallsByPid().values()) expect(calls).toBe(1);
    const bot3 = f.desktops.get(f.agents[3]?.id ?? "") as { mend?: { why: string; seen: number } };
    expect(bot3.mend).toEqual({ why: "panel", seen: 1 });
    const bot0 = f.desktops.get(f.agents[0]?.id ?? "") as { mend?: unknown; recorded?: string };
    expect(bot0.mend).toBeUndefined();
    expect(JSON.parse(bot0.recorded ?? "{}")).toEqual({ terminals: [f.homes[0]] });
    f.ds.close();
  });
});

describe("BrainManager.sessionSystem throttling and single-file expiry parity", () => {
  type SessionSystemFn = (file: string, resume: boolean, fresh: () => string) => { text: string; kept: boolean };

  test("throttles full directory prune while still expiring resumed target file and honoring live sessions", () => {
    const root = makeTmp("dougbot-brain-sys-");
    const sessionsDir = path.join(root, "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    const mgr = new BrainManager({ root });
    const sessionSystem = (mgr as unknown as { sessionSystem: SessionSystemFn }).sessionSystem.bind(mgr);

    const f1 = path.join(sessionsDir, "s1.txt");
    const f2 = path.join(sessionsDir, "s2.txt");
    const f3 = path.join(sessionsDir, "s3.txt");
    // Initial call runs the initial prune sweep.
    expect(sessionSystem(f1, false, () => "first-1")).toEqual({ text: "first-1", kept: false });
    expect(sessionSystem(f2, false, () => "first-2")).toEqual({ text: "first-2", kept: false });
    expect(sessionSystem(f3, false, () => "first-3")).toEqual({ text: "first-3", kept: false });

    // Age all three files + a compacted mark for f1 past SESSION_SYSTEM_KEEP_MS within the 5-min prune window.
    const old = new Date(Date.now() - SESSION_SYSTEM_KEEP_MS - 60_000);
    const f1Mark = path.join(sessionsDir, "s1.compacted");
    writeFileSync(f1Mark, "");
    for (const f of [f1, f1Mark, f2, f3]) utimesSync(f, old, old);

    // Mark f3 as belonging to a currently live warm process.
    const live = (mgr as unknown as { live: Map<string, { keptSystem: string }> }).live;
    live.set("a:s3", { keptSystem: f3 });

    // Resuming f1 immediately detects f1 is expired, replaces it, cleans up expired compacted mark,
    // and does NOT prune unrelated f2 because the 5-min full-directory sweep is throttled.
    expect(sessionSystem(f1, true, () => "fresh-1")).toEqual({ text: "fresh-1", kept: false });
    expect(readFileSync(f1, "utf8")).toBe("fresh-1");
    expect(existsSync(f1Mark)).toBe(false);
    expect(existsSync(f2)).toBe(true);

    // Resuming f3 keeps its old file because it is in `live`.
    expect(sessionSystem(f3, true, () => "fresh-3")).toEqual({ text: "first-3", kept: true });

    // External deletion of the sessions directory is recovered cleanly on write.
    rmSync(sessionsDir, { recursive: true, force: true });
    expect(sessionSystem(f1, false, () => "recreated")).toEqual({ text: "recreated", kept: false });
    expect(readFileSync(f1, "utf8")).toBe("recreated");
  });
});

describe("TaskManager.output reverse-scan parity", () => {
  function referenceOutput(
    stdoutText: string,
    stderrText: string,
    executor: "shell" | "claude" | "codex",
    cwd: string,
    n: number,
    redact: (s: string) => string,
    maxBytes = 512 * 1024,
  ) {
    const sliceTail = (raw: string) => {
      const buf = Buffer.from(raw, "utf8");
      if (buf.length <= maxBytes) return { text: raw, truncated: false };
      let text = buf.subarray(buf.length - maxBytes).toString("utf8");
      text = text.slice(text.indexOf("\n") + 1);
      return { text, truncated: true };
    };
    const out = sliceTail(stdoutText);
    const err = sliceTail(stderrText);
    const lines: string[] = [];
    for (const raw of out.text.split("\n")) {
      const p = parseOutputLine(raw, executor, cwd);
      if (p.line) lines.push(redact(p.line).slice(0, TASK_LIMITS.line));
    }
    for (const raw of err.text.split("\n")) {
      const p = parseOutputLine(raw, "shell", cwd);
      if (p.line) lines.push(redact(p.line).slice(0, TASK_LIMITS.line));
    }
    return { lines: lines.slice(-n), truncated: out.truncated || err.truncated || lines.length > n };
  }

  test("matches forward scan byte-for-byte across blank lines, JSON non-lines, stderr>n, exact-n, CRLF, and >512KB logs", async () => {
    const root = makeTmp("dougbot-tasks-parity-");
    const ws = path.join(root, "ws");
    mkdirSync(ws, { recursive: true });
    const redact = (s: string) => s.replaceAll("SECRET", "[redacted]");
    const agent = { id: "agent-1", handle: "dev" };

    const cases: Array<{
      name: string;
      executor: "shell" | "claude";
      stdout: string;
      stderr: string;
      tails: number[];
    }> = [
      {
        name: "claude JSON with skipped user/system events + stderr + CRLF + redaction",
        executor: "claude",
        stdout: [
          JSON.stringify({ type: "system", subtype: "init", session_id: "s1" }),
          JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "out-1 SECRET" }] } }),
          "",
          JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "ok" }] } }),
          JSON.stringify({
            type: "assistant",
            message: { content: [{ type: "text", text: `out-2 ${"x".repeat(600)}` }] },
          }),
          JSON.stringify({ type: "result", result: "out-3 final" }),
          "",
        ].join("\n"),
        stderr: "\r\nerr-1\r\n   \r\nerr-2 SECRET\r\n",
        tails: [1, 2, 3, 4, 5, 6, 10],
      },
      {
        name: "stderr alone has > n lines (skips stdout)",
        executor: "shell",
        stdout: "s1\ns2\ns3\n",
        stderr: "e1\ne2\ne3\ne4\ne5\n",
        tails: [1, 2, 3, 4, 5, 8],
      },
      {
        name: "stderr has exact n lines and stdout has only whitespace/non-lines vs 1 real line",
        executor: "claude",
        stdout: `\n   \n${JSON.stringify({ type: "system", session_id: "s1" })}\n`,
        stderr: "e1\ne2\n",
        tails: [1, 2, 3],
      },
      {
        name: "stderr has exact n lines and stdout has 1 real line",
        executor: "shell",
        stdout: "only-one\n",
        stderr: "e1\ne2\n",
        tails: [1, 2, 3],
      },
      {
        name: "stdout exceeds 512KB window while stderr has exact n lines",
        executor: "shell",
        stdout: `${"long-stdout-line-1234567890\n".repeat(25_000)}`,
        stderr: "e1\ne2\n",
        tails: [1, 2, 5],
      },
      {
        name: "empty logs and trailing line without newline",
        executor: "shell",
        stdout: "no-trailing-nl",
        stderr: "",
        tails: [1, 2],
      },
    ];

    const journalTasks = cases.map((c, idx) => ({
      taskId: `task-parity-${String(idx).padStart(4, "0")}`,
      agentId: agent.id,
      agentHandle: agent.handle,
      executor: c.executor,
      command: c.name,
      cwd: ws,
      cwdRel: ".",
      status: "done" as const,
      startedAt: new Date().toISOString(),
      maxSeconds: 3600,
      files: [],
    }));
    writeFileSync(path.join(root, "journal.json"), JSON.stringify({ tasks: journalTasks }));
    for (let i = 0; i < cases.length; i++) {
      const c = cases[i];
      const jt = journalTasks[i];
      if (!c || !jt) continue;
      const dir = path.join(root, jt.taskId);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "stdout.log"), c.stdout);
      writeFileSync(path.join(dir, "stderr.log"), c.stderr);
    }

    const tm = new TaskManager({
      root,
      workspaceReal: ws,
      agentFolder: async () => ws,
      secrets: async () => ({ env: {}, redact }),
    });
    await tm.init();

    for (let i = 0; i < cases.length; i++) {
      const c = cases[i];
      const jt = journalTasks[i];
      if (!c || !jt) continue;
      for (const tail of c.tails) {
        const got = await tm.output(agent, jt.taskId, tail);
        const want = referenceOutput(c.stdout, c.stderr, c.executor, ws, tail, redact);
        expect(got).toEqual(want);
      }
    }
  });
});

describe("CodexAppServers concurrent releaseQuietHeld and releaseAllIdle with race guards", () => {
  test("probes candidates concurrently and respects busy/dropped/hasHandoff changes during in-flight RPCs", async () => {
    const clock = 10_000_000;
    const handoffs = new Set<string>();
    const mgr = new CodexAppServers({
      runs: new Map(),
      now: () => clock,
      hasHandoff: (id: string) => handoffs.has(id),
    } as unknown as ConstructorParameters<typeof CodexAppServers>[0]);

    const live = (mgr as unknown as { live: Map<string, Record<string, unknown>> }).live;
    let inFlight = 0;
    let peakInFlight = 0;
    const resolvers = new Map<string, () => void>();
    const closed: string[] = [];

    const add = (id: string, terms: string[], quietHeld: boolean) => {
      let exited = false;
      const entry = {
        key: `${id}:s`,
        id,
        agentId: id,
        sessionId: `sess-${id}`,
        threadId: `thr-${id}`,
        tier: "default",
        lastUsed: clock - 20 * 60_000,
        busy: false,
        dropped: false,
        idleTimer: null,
        bridge: null,
        workHold: {
          active: false,
          update(active: boolean) {
            this.active = active;
          },
          isHeld() {
            return quietHeld && this.active;
          },
          clear() {
            this.active = false;
          },
        },
        client: {
          get exited() {
            return exited;
          },
          async listBackgroundTerminals() {
            inFlight++;
            peakInFlight = Math.max(peakInFlight, inFlight);
            await new Promise<void>((resolve) => {
              resolvers.set(id, resolve);
            });
            inFlight--;
            return terms;
          },
          async unsubscribeThread() {},
          close() {
            exited = true;
            closed.push(id);
          },
          onExit(cb: () => void) {
            if (exited) cb();
          },
        },
      };
      live.set(entry.key, entry);
      return entry;
    };

    const a = add("a", ["t1"], false);
    const b = add("b", ["t2"], false);
    add("c", ["t3"], false);
    add("d", ["t4"], false);

    const p1 = mgr.releaseQuietHeld();
    // All 4 RPCs should be in flight concurrently before any resolves!
    await new Promise((r) => setTimeout(r, 10));
    expect(peakInFlight).toBe(4);
    // Resolve a, b, c first; then mutate their state while d is still pending!
    resolvers.get("a")?.();
    resolvers.get("b")?.();
    resolvers.get("c")?.();
    await new Promise((r) => setTimeout(r, 10));
    a.busy = true;
    b.dropped = true;
    handoffs.add("c");
    resolvers.get("d")?.();

    expect(await p1).toBe(1);
    expect(closed).toEqual(["d"]);

    // Now test releaseAllIdle concurrency + post-await guard.
    closed.length = 0;
    live.clear();
    resolvers.clear();
    peakInFlight = 0;
    handoffs.clear();

    const e1 = add("e1", [], false);
    add("e2", [], false);
    add("e3", ["still-active"], true);

    const p2 = mgr.releaseAllIdle();
    await new Promise((r) => setTimeout(r, 10));
    expect(peakInFlight).toBe(3);
    resolvers.get("e1")?.();
    await new Promise((r) => setTimeout(r, 10));
    e1.busy = true;
    resolvers.get("e2")?.();
    resolvers.get("e3")?.();

    expect(await p2).toBe(1);
    expect(closed).toEqual(["e2"]);
  });
});

describe("PhoneManager parallel scan, reconnect, and devicectlJson temp-file isolation", () => {
  test("concurrent lockState probes use distinct temp filenames and parallel scanAndroid preserves USB-over-WiFi tie-breaking", async () => {
    const dir = makeTmp("dougbot-phones-parity-");
    const bin = path.join(dir, "bin");
    const logFile = path.join(dir, "calls.jsonl");
    mkdirSync(bin, { recursive: true });
    const fakeScript = path.join(dir, "fake-cli.mjs");
    writeFileSync(
      fakeScript,
      `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from "node:fs";
const [tool, ...args] = process.argv.slice(2);
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify([tool, ...args]) + "\\n");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
if (tool === "xcode-select") { console.log("/Applications/Xcode.app/Contents/Developer"); process.exit(0); }
if (tool === "adb") {
  let serial = null;
  if (args[0] === "-s") serial = args.splice(0, 2)[1];
  const cmd = args[0];
  if (cmd === "devices") {
    // Wi-Fi entry listed BEFORE USB entry for the same physical serial (PIXEL1), plus a second phone PIXEL2.
    console.log([
      "List of devices attached",
      "192.168.1.50:41235 device model:Pixel_8",
      "PIXEL1 device model:Pixel_8",
      "PIXEL2 device model:Pixel_9",
    ].join("\\n"));
  } else if (cmd === "shell") {
    // Make Wi-Fi finish faster than USB to verify keep() order doesn't depend on probe completion order.
    await wait(serial === "PIXEL1" ? 40 : 10);
    const own = serial === "192.168.1.50:41235" ? "PIXEL1" : serial;
    console.log(\`model=\${own}\\nrelease=15\\nsdk=35\\nboot=1\\nabi=arm64-v8a\\nserialno=\${own}\`);
  } else if (cmd === "mdns") {
    console.log([
      "List of discovered mdns services",
      "adb-WIFIA-abc _adb-tls-connect._tcp 192.168.1.60:5555",
      "adb-WIFIB-def _adb-tls-connect._tcp 192.168.1.61:5555",
    ].join("\\n"));
  } else if (cmd === "connect") {
    await wait(25);
    console.log(\`connected to \${args[1]}\`);
  }
  process.exit(0);
}
if (tool === "xcrun") {
  const line = args.join(" ");
  const outIdx = args.indexOf("--json-output");
  const json = outIdx >= 0 ? args[outIdx + 1] : null;
  if (line === "--sdk iphoneos --show-sdk-version") { console.log("26.2"); process.exit(0); }
  if (line.startsWith("simctl list devices")) { await wait(20); console.log(JSON.stringify({ devices: {} })); process.exit(0); }
  if (line.startsWith("devicectl list devices")) {
    await wait(20);
    const devices = ["IPHONE-A", "IPHONE-B", "IPHONE-C"].map((udid, i) => ({
      identifier: \`id-\${i}\`,
      hardwareProperties: { udid, marketingName: \`iPhone \${i}\`, platform: "iOS", productType: "iPhone16,1" },
      deviceProperties: { name: \`Phone \${i}\`, osVersionNumber: "26.2", developerModeStatus: "enabled", ddiServicesAvailable: true },
      connectionProperties: { pairingState: "paired", transportType: "wired", tunnelState: "connected" },
    }));
    writeFileSync(json, JSON.stringify({ result: { devices } }));
    process.exit(0);
  }
  if (line.startsWith("devicectl device info lockState")) {
    await wait(35);
    const dev = args[args.indexOf("--device") + 1];
    // IPHONE-A and IPHONE-C locked, IPHONE-B unlocked
    writeFileSync(json, JSON.stringify({ result: { passcodeRequired: dev !== "IPHONE-B" } }));
    process.exit(0);
  }
  process.exit(0);
}
`,
    );
    for (const name of ["adb", "xcrun", "xcode-select"]) {
      const wrapper = path.join(bin, name);
      writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "${name}" "$@"\n`);
      chmodSync(wrapper, 0o755);
    }

    const logs: string[] = [];
    const pm = new PhoneManager({
      home: dir,
      lockDir: path.join(dir, "locks"),
      platform: "darwin",
      env: { PATH: bin, HOME: dir },
      dirs: [],
      adbServer: async () => null,
      ios: null,
      iosScreen: null,
      caffeinate: false,
      readOnly: true,
      onChange: () => {},
      log: (l) => logs.push(l),
    });
    const locked = (pm as unknown as { locked: Set<string> }).locked;
    locked.add("ios:IPHONE-A");
    locked.add("ios:IPHONE-B");
    locked.add("ios:IPHONE-C");
    const wifiKnown = (pm as unknown as { wifiKnown: Set<string> }).wifiKnown;
    wifiKnown.add("WIFIA");
    wifiKnown.add("WIFIB");

    await pm.poll();
    // Wait for background reconnect to finish
    await (pm as unknown as { reconnecting: Promise<void> | null }).reconnecting;

    const list = pm.list();
    // USB transport wins over Wi-Fi for PIXEL1 even though Wi-Fi finished faster and was listed first
    const pixel1 = list.find((p) => p.platform === "android" && p.serial === "PIXEL1");
    expect(pixel1?.transport).toBe("usb");
    expect(list.find((p) => p.platform === "android" && p.serial === "PIXEL2")?.state).toBe("ready");

    // Distinct lock results for all 3 concurrently-probed iPhones (no temp file collision!)
    expect(list.find((p) => p.serial === "IPHONE-A")?.reason).toBe("locked");
    expect(list.find((p) => p.serial === "IPHONE-B")?.state).toBe("ready");
    expect(list.find((p) => p.serial === "IPHONE-C")?.reason).toBe("locked");

    // Verify all devicectl --json-output paths in the same tick were unique
    const calls = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as string[]);
    const jsonPaths = calls
      .filter((c) => c[0] === "xcrun" && c.includes("--json-output"))
      .map((c) => c[c.indexOf("--json-output") + 1]);
    expect(jsonPaths.length).toBe(4); // 1 list + 3 lockState
    expect(new Set(jsonPaths).size).toBe(4);

    // Verify both missing Wi-Fi phones received adb connect
    const connects = calls.filter((c) => c[0] === "adb" && c[1] === "connect").map((c) => c[2]);
    expect(connects.sort()).toEqual(["192.168.1.60:5555", "192.168.1.61:5555"]);
    await pm.stop();
  });
});
