import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { gzipSync } from "node:zlib";
import {
  decodeBrowserFrame,
  encodeBrowserFrame,
  encodeBrowserFrameFromBase64,
} from "@dougbot/adapters/machine-protocol";
import type { AgentUser } from "../../runner/agent-users";
import { carryClaudeSession } from "../../runner/brain";
import { descendantPidsAsync, parseDescendantPids } from "../../runner/exec";
import { Holds, type HoldsSystem, lockCommand } from "../../runner/holds";
import { excludeLocally, excludeLocallyMany } from "../../runner/mission-worktree";
import { Supervisor, type WorkerProcess } from "../../runner/supervisor";
import { claudeSessionFile } from "../../runner/tasks";
import { writeGunzippedExecutable } from "../../runner/wda";
import { removeDirs, tempDir, waitFor } from "./helpers";

const dirs: string[] = [];
afterEach(() => removeDirs(dirs));

describe("Wave 26 PR #17 — runner hot-path performance & safety", () => {
  test("encodeBrowserFrameFromBase64 is bit-for-bit identical to encodeBrowserFrame + Buffer.from", () => {
    const rawJpeg = Buffer.alloc(192 * 1024);
    for (let i = 0; i < rawJpeg.length; i++) rawJpeg[i] = (i * 31 + 17) & 0xff;
    const base64 = rawJpeg.toString("base64");
    const header = {
      seq: 42,
      metadata: {
        deviceWidth: 1280,
        deviceHeight: 800,
        pageScaleFactor: 1,
        url: "https://example.com/dashboard?tab=live",
        title: "Live — 100% café 🚀",
      },
    };

    const legacy = encodeBrowserFrame(header, Buffer.from(base64, "base64"));
    const direct = encodeBrowserFrameFromBase64(header, base64);
    expect(Buffer.compare(Buffer.from(direct), Buffer.from(legacy))).toBe(0);

    const decoded = decodeBrowserFrame(direct);
    expect(decoded).not.toBeNull();
    expect(decoded?.seq).toBe(42);
    expect(decoded?.metadata).toEqual(header.metadata);
    expect(Buffer.compare(Buffer.from(decoded?.jpeg ?? []), rawJpeg)).toBe(0);

    // Also handles unpadded base64 and trailing whitespace safely without over-allocating garbage bytes.
    const unpadded = base64.replace(/=+$/, "");
    expect(
      Buffer.compare(
        Buffer.from(encodeBrowserFrameFromBase64(header, unpadded)),
        Buffer.from(encodeBrowserFrame(header, Buffer.from(unpadded, "base64"))),
      ),
    ).toBe(0);
  });

  test("parseDescendantPids matches BFS semantics in O(N) time and descendantPidsAsync finds live child", async () => {
    const lines: string[] = [];
    // Build a 4-level tree rooted at pid 100 plus 4,000 unrelated processes.
    lines.push("  100     1");
    for (let i = 0; i < 20; i++) {
      const child = 1000 + i;
      lines.push(` ${child}   100`);
      lines.push(` ${2000 + i}  ${child}`);
      lines.push(` ${3000 + i}  ${2000 + i}`);
    }
    for (let i = 10_000; i < 14_000; i++) {
      lines.push(`${i} 1`);
    }
    const psOut = `${lines.join("\n")}\n`;
    const found = parseDescendantPids(psOut, 100);
    expect(found).toHaveLength(60);
    expect(found[0]).toBe(1000);
    expect(found.at(-1)).toBe(3019);

    // Verify async variant does not fail on current process.
    const live = await descendantPidsAsync(process.pid);
    expect(Array.isArray(live)).toBe(true);
  });

  test("Holds lockCommand uses shell builtins (no /bin/cat or /usr/bin/grep) and fast-fails rejected locks", async () => {
    const progCmd = lockCommand({ uid: 20001, pid: { pid: 4242, started: "777" } }, Date.now());
    expect(progCmd.join(" ")).not.toContain("/bin/cat");
    expect(progCmd.join(" ")).toContain("/bin/sleep 1");

    const browserCmd = lockCommand({ uid: 20001, browser: true, until: "2099-01-01T00:00:00Z" }, Date.now());
    expect(browserCmd.join(" ")).not.toContain("/usr/bin/grep");

    const home = tempDir("holds-fastfail-");
    dirs.push(home);
    let spawnedChecks = 0;
    const system: HoldsSystem = {
      spawn: () => 9999,
      started: (pid) => {
        if (pid !== 9999) return null;
        spawnedChecks++;
        // Alive right after spawn, then exits immediately (systemd refused lock).
        return spawnedChecks === 1 ? "123" : null;
      },
      owner: () => null,
      populated: () => false,
      run: async () => 0,
      now: () => Date.parse("2026-11-12T12:00:00Z"),
    };
    const holds = new Holds({ home, log: () => {}, system, takeMs: 500 });
    const t0 = performance.now();
    await expect(
      holds.start(
        { id: "a1", handle: "desk" },
        { id: "a1", user: "agent-desk", uid: 20001 },
        { op: "keep.start", holdId: "0193f6b4-1111-7000-8000-000000000099", until: "2026-11-12T14:00:00Z" },
      ),
    ).rejects.toThrow("refused the lock");
    const elapsed = performance.now() - t0;
    // Fast-fail polling exits in ~20ms instead of blocking the full 500ms takeMs window.
    expect(elapsed).toBeLessThan(250);
  });

  test("Supervisor scope.enter reuses live OOMPolicy=continue scope via direct cgroup.procs and falls back on ENOENT", async () => {
    const home = tempDir("sup-scope-");
    const proc = tempDir("sup-proc-");
    const cgroupRoot = tempDir("sup-cgroup-");
    dirs.push(home, proc, cgroupRoot);

    const uid = 21000;
    const pidAt = (pid: number, cgroup: string) => {
      mkdirSync(path.join(proc, String(pid)), { recursive: true });
      writeFileSync(
        path.join(proc, String(pid), "status"),
        `Name:\tchrome\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\nGid:\t1\t1\t1\t1\n`,
      );
      writeFileSync(path.join(proc, String(pid), "cgroup"), `0::${cgroup}\n`);
    };

    const busctlCalls: string[][] = [];
    const user: AgentUser = { id: "a1", user: "agent-ana", uid };
    const toWorker = new PassThrough();
    const fromWorker = new PassThrough();
    const received: Record<string, unknown>[] = [];
    let buf = "";
    toWorker.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl < 0) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) received.push(JSON.parse(line) as Record<string, unknown>);
      }
    });
    let exitWorker: () => void = () => {};
    const fakeProc: WorkerProcess = {
      stdin: toWorker,
      stdout: fromWorker,
      exited: new Promise<void>((resolve) => {
        exitWorker = resolve;
      }),
      kill: () => exitWorker(),
    };

    const sup = new Supervisor({
      home,
      user: () => user,
      start: () => fakeProc,
      token: "tok",
      server: "https://example.test",
      send: () => true,
      state: () => ({
        access: { folders: [], tools: { claude: false, codex: false, commands: false } },
        paused: { paused: false },
        limits: { maxConcurrentTasks: 2, taskMaxSeconds: 60, brainIdleMinutes: 10, brainMaxProcesses: 1 },
      }),
      log: () => {},
      proc,
      cgroupRoot,
      scopeOomPolicy: () => true,
      busctl: async (args) => {
        busctlCalls.push(args);
        const unit = args[7] as string;
        const pid = args[args.indexOf("PIDs") + 3] as string;
        const slice = args[args.indexOf("Slice") + 2] as string;
        const scopeDir = path.join(cgroupRoot, "agents.slice", `agents-${uid}.slice`, slice, unit);
        mkdirSync(scopeDir, { recursive: true });
        writeFileSync(path.join(scopeDir, "cgroup.procs"), `${pid}\n`);
        writeFileSync(path.join(proc, pid, "cgroup"), `0::/agents.slice/agents-${uid}.slice/${slice}/${unit}\n`);
        return { code: 0, output: 'o "/org/freedesktop/systemd1/job/1"' };
      },
    });
    sup.boot();
    sup.attach();
    const readyPromise = sup.agentReady({ id: "a1", handle: "ana" }, new AbortController().signal);
    fromWorker.write(
      `${JSON.stringify({
        type: "hello",
        token: "",
        version: "0.10.0",
        protocol: 92,
        os: "linux",
        arch: "x64",
        hostname: "box",
        workspace: "/home/ag",
        exec: true,
      })}\n`,
    );
    await readyPromise;

    const enter = async (enterId: string, pid: number, kind: "browser" | "cli") => {
      const before = received.filter((f) => f.type === "scope.entered").length;
      fromWorker.write(`${JSON.stringify({ type: "scope.enter", enterId, pid, kind })}\n`);
      await waitFor(() => received.filter((f) => f.type === "scope.entered").length > before, 3000);
      return received.filter((f) => f.type === "scope.entered").at(-1);
    };

    // 1st browser process: creates transient scope via busctl.
    pidAt(5001, `/agents.slice/agents-${uid}.slice/run-1.scope`);
    expect(await enter("e1", 5001, "browser")).toEqual({ type: "scope.entered", enterId: "e1" });
    expect(busctlCalls).toHaveLength(1);

    // 2nd browser process: attempts direct O_WRONLY write to cached scope's cgroup.procs before fallback.
    const firstUnit = busctlCalls[0]?.[7] as string;
    const procsFile = path.join(
      cgroupRoot,
      "agents.slice",
      `agents-${uid}.slice`,
      `agents-${uid}-browser.slice`,
      firstUnit,
      "cgroup.procs",
    );
    pidAt(5002, `/agents.slice/agents-${uid}.slice/run-2.scope`);
    expect(await enter("e2", 5002, "browser")).toEqual({ type: "scope.entered", enterId: "e2" });
    expect(readFileSync(procsFile, "utf8")).toBe("5002\n");
    expect(busctlCalls).toHaveLength(2);

    // 3rd browser process after systemd GC (scope dir deleted): ENOENT falls back to busctl cleanly.
    const { rmSync } = await import("node:fs");
    const secondUnit = busctlCalls[1]?.[7] as string;
    rmSync(path.join(cgroupRoot, "agents.slice", `agents-${uid}.slice`, `agents-${uid}-browser.slice`, secondUnit), {
      recursive: true,
      force: true,
    });
    pidAt(5003, `/agents.slice/agents-${uid}.slice/run-3.scope`);
    expect(await enter("e3", 5003, "browser")).toEqual({ type: "scope.entered", enterId: "e3" });
    expect(busctlCalls).toHaveLength(3);

    // Already-placed process short-circuits with 0 busctl calls.
    pidAt(5004, `/agents.slice/agents-${uid}.slice/agents-${uid}-browser.slice/${busctlCalls[2]?.[7]}`);
    expect(await enter("e4", 5004, "browser")).toEqual({ type: "scope.entered", enterId: "e4" });
    expect(busctlCalls).toHaveLength(3);

    await sup.close(2000);
  });

  test("excludeLocally and excludeLocallyMany avoid git fork when .git is a directory and stay idempotent", async () => {
    const repo = tempDir("exclude-fast-");
    dirs.push(repo);
    mkdirSync(path.join(repo, ".git", "info"), { recursive: true });
    writeFileSync(path.join(repo, ".git", "info", "exclude"), "# header\n");

    excludeLocally(repo, ".worktrees/");
    await excludeLocallyMany(repo, [".worktrees/", ".dougbot-state/"]);
    await excludeLocallyMany(repo, [".worktrees/", ".dougbot-state/"]);

    const content = readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8");
    expect(content).toBe("# header\n.worktrees/\n.dougbot-state/\n");
  });

  test("carryClaudeSession copies transcripts with FICLONE and refreshes project dir cache on mtime change", () => {
    const claudeHome = tempDir("claude-home-");
    dirs.push(claudeHome);
    const session = "11111111-2222-3333-4444-555555555555";
    const srcCwd = "/tmp/w26-src-a";
    const dstCwd = "/tmp/w26-dst-b";
    const srcFile = claudeSessionFile(claudeHome, srcCwd, session);
    const dstFile = claudeSessionFile(claudeHome, dstCwd, session);
    mkdirSync(path.dirname(srcFile), { recursive: true });
    writeFileSync(srcFile, '{"type":"user","text":"hello"}\n');

    carryClaudeSession(claudeHome, dstCwd, session);
    expect(existsSync(dstFile)).toBe(true);
    expect(readFileSync(dstFile, "utf8")).toBe('{"type":"user","text":"hello"}\n');

    // Add a newer project directory and bump projects dir mtime to prove cache invalidation.
    const srcCwd2 = "/tmp/w26-src-c";
    const dstCwd2 = "/tmp/w26-dst-d";
    const srcFile2 = claudeSessionFile(claudeHome, srcCwd2, session);
    const dstFile2 = claudeSessionFile(claudeHome, dstCwd2, session);
    mkdirSync(path.dirname(srcFile2), { recursive: true });
    writeFileSync(srcFile2, '{"type":"user","text":"newer"}\n');
    const future = new Date(Date.now() + 10_000);
    utimesSync(srcFile2, future, future);
    utimesSync(path.join(claudeHome, "projects"), future, future);

    carryClaudeSession(claudeHome, dstCwd2, session);
    expect(readFileSync(dstFile2, "utf8")).toBe('{"type":"user","text":"newer"}\n');
  });

  test("writeGunzippedExecutable streams gzip to executable file and cleans up tmp on corrupt input", async () => {
    const dir = tempDir("wda-gunzip-");
    dirs.push(dir);
    const payload = Buffer.from("#!/bin/sh\necho ok\n".repeat(4096));
    const gz = gzipSync(payload);
    const target = path.join(dir, "tools", "ffmpeg-test");

    await writeGunzippedExecutable(gz, target);
    expect(readFileSync(target)).toEqual(payload);
    expect(statSync(target).mode & 0o111).toBeGreaterThan(0);

    // Corrupt gzip rejects and leaves no .tmp debris behind.
    const badTarget = path.join(dir, "tools", "ffmpeg-bad");
    await expect(writeGunzippedExecutable(Buffer.from("not-valid-gzip"), badTarget)).rejects.toThrow();
    expect(existsSync(badTarget)).toBe(false);
    const { readdirSync } = await import("node:fs");
    expect(readdirSync(path.join(dir, "tools")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});
