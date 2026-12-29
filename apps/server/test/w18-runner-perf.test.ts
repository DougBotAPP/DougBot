import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { accountSelfCheck, type SelfCheck } from "../runner/account-check";
import { PROBE_EXITS, probeScript } from "../runner/box-plan";
import { type CodexBrainEvent, CodexThreads } from "../runner/brain-codex";
import { devinConfig, runDevinTurn } from "../runner/brain-devin";
import { computerNow } from "../runner/computer-now";
import { heldFolders, heldNames } from "../runner/held-folders";
import {
  expiredLinkScript,
  expiredLinkScriptPowerShell,
  installScript,
  installScriptPowerShell,
  psQuote,
  psText,
} from "../runner/install-script";
import { readJson } from "../runner/json-file";
import { nativeControls } from "../runner/linux-app-identity";
import { localVoice, uniqueButton } from "../runner/local-voice";
import { askPark, takePark } from "../runner/park";
import type { Spawn } from "../runner/scope-gate";
import { ackStandby, askStandby, readStandby, STANDBY_POLL_MS, standbyOn, watchStandby } from "../runner/standby";
import { prepareStartPage, startPageHtml } from "../runner/start-page";
import { WifiPairer } from "../runner/wifi-pair";
import { removeDirs, tempDir, waitFor } from "./runner/helpers";

const dirs: string[] = [];
afterEach(() => removeDirs(dirs));

describe("runner hot paths", () => {
  test("computer-now returns immediately without sleeping when /proc/stat is missing", async () => {
    const missing = path.join(tempDir("cn-missing-"), "none");
    dirs.push(path.dirname(missing));
    let slept = 0;
    const t0 = performance.now();
    const out = await computerNow({
      cgroup: missing,
      proc: missing,
      etc: missing,
      cpus: 8,
      totalBytes: 16 * 2 ** 30,
      sampleMs: 1000,
      sleep: async () => {
        slept++;
      },
    });
    const elapsed = performance.now() - t0;
    expect(out).toBe("This computer: 8 CPUs and 16.0 GB of memory.");
    expect(slept).toBe(0);
    expect(elapsed).toBeLessThan(100);
  });

  test("computer-now uses Set lookups for org groups and listed active agents", async () => {
    const root = tempDir("cn-sets-");
    dirs.push(root);
    const cgroup = path.join(root, "agents.slice");
    const proc = path.join(root, "proc");
    const etc = path.join(root, "etc");
    for (const d of [cgroup, proc, etc]) mkdirSync(d, { recursive: true });
    const gib = 2 ** 30;
    writeFileSync(path.join(proc, "stat"), "cpu  1000 0 0 9000 0 0 0 0 0 0\n");
    writeFileSync(path.join(proc, "meminfo"), "MemTotal: 16000000 kB\nMemAvailable: 8000000 kB\nSwapTotal: 0 kB\n");
    writeFileSync(path.join(cgroup, "memory.current"), `${4 * gib}\n`);
    writeFileSync(path.join(cgroup, "memory.stat"), "inactive_file 0\n");
    writeFileSync(path.join(cgroup, "memory.max"), "max\n");
    const passwdLines: string[] = [];
    const groupMembers: string[] = [];
    for (let i = 0; i < 14; i++) {
      const uid = 20000 + i;
      const user = `ag-${String(i).padStart(8, "0")}`;
      passwdLines.push(`${user}:x:${uid}:${uid}:Agent${i}:/home/${user}:/bin/bash`);
      if (i < 12) groupMembers.push(user);
      const slice = path.join(cgroup, `agents-${uid}.slice`);
      mkdirSync(slice, { recursive: true });
      writeFileSync(path.join(slice, "memory.current"), `${Math.round((0.2 + i * 0.05) * gib)}\n`);
      writeFileSync(path.join(slice, "memory.stat"), "inactive_file 0\n");
      writeFileSync(path.join(slice, "memory.swap.current"), "0\n");
      writeFileSync(path.join(slice, "cpu.stat"), "usage_usec 1000\n");
    }
    writeFileSync(path.join(etc, "passwd"), passwdLines.join("\n"));
    writeFileSync(path.join(etc, "group"), `agentes-sh-org1:x:996:${groupMembers.join(",")}\n`);
    const out = await computerNow({
      cgroup,
      proc,
      etc,
      uid: 20000,
      groups: [20000, 996],
      cpus: 4,
      totalBytes: 16 * gib,
      sleep: async () => {},
    });
    expect(out).toContain("Using the most now:");
    expect(out).toContain("- Agent11:");
    expect(out).toContain("- Other agents:");
  });

  test.if(process.platform !== "win32")(
    "account-check skips --version when healthy, fetches lazily on failure, and stays async without custom run",
    async () => {
      const home = tempDir("ac-perf-");
      dirs.push(home);
      const fakeClaude = path.join(import.meta.dir, "runner", "fake-claude.mjs");
      const rootOwned = (() => ({
        uid: 0,
        mode: 0o755,
        isSymbolicLink: () => false,
        isFile: () => true,
        isDirectory: () => true,
      })) as unknown as NonNullable<SelfCheck["stat"]>;

      let versionCalls = 0;
      const makeCheck = (failPgrep: boolean): SelfCheck => ({
        config: { mode: "system", claudeSharedLogin: { refresh: "A" }, server: "https://app.example.com" },
        users: {
          ensure: (id) => ({ id, user: "agc-00000000", uid: 30000, gid: 30000 }),
          room: () => {},
        },
        home,
        relay: [process.execPath],
        cli: ["/usr/bin/env", process.execPath, fakeClaude],
        systemd: true,
        run: (file, args) => {
          if (args.includes("--version")) {
            versionCalls++;
            return { code: 0, output: "2.1.310 (Claude Code)" };
          }
          if (file === "pgrep") return failPgrep ? { code: 1, output: "" } : { code: 0, output: "4242" };
          if (file === "/usr/bin/setpriv") return { code: 0, output: "" };
          return { code: 1, output: "" };
        },
        stat: rootOwned,
        launcher: () => ({ prefix: [], env: { PATH: process.env.PATH ?? "" }, home }),
      });

      expect(await accountSelfCheck(makeCheck(false))).toBeNull();
      expect(versionCalls).toBe(0);

      expect(await accountSelfCheck(makeCheck(true))).toBe(
        "The Claude CLI's process wasn't found (Claude CLI 2.1.310)",
      );
      expect(versionCalls).toBe(1);

      // Default async runner (no c.run injected): a slow --version helper must not block event-loop timers.
      const slowCli = path.join(home, "slow-cli");
      writeFileSync(
        slowCli,
        '#!/bin/sh\nif [ "$1" = "--version" ]; then sleep 0.12; echo "3.4.5 (Claude Code)"; exit 0; fi\nexit 1\n',
        { mode: 0o755 },
      );
      let timerTicks = 0;
      const ticker = setInterval(() => {
        timerTicks++;
      }, 15);
      try {
        const res = await accountSelfCheck({
          config: { mode: "system", claudeSharedLogin: { refresh: "A" }, server: "https://app.example.com" },
          users: {
            ensure: (id) => ({ id, user: "agc-00000000", uid: 30000, gid: 30000 }),
            room: () => {},
          },
          home,
          relay: [process.execPath],
          cli: [slowCli],
          systemd: true,
          stat: rootOwned,
          launcher: () => ({ prefix: [], env: { PATH: process.env.PATH ?? "" }, home }),
        });
        expect(res).toBe("The Claude CLI didn't start as the sign-in's user (Claude CLI 3.4.5)");
        expect(timerTicks).toBeGreaterThanOrEqual(3);
      } finally {
        clearInterval(ticker);
      }
    },
  );

  test("install-script memoizes no-link scripts, hoists expired scripts, and keeps psText linear", () => {
    const a1 = installScript("https://app.example.com/");
    const a2 = installScript("https://app.example.com");
    expect(a1).toBe(a2);
    expect(a1).toContain("SERVER='https://app.example.com'\nLINK=''\n");

    const withLink = installScript("https://app.example.com", { link: "7KQ2-M9XD" });
    expect(withLink).toContain("SERVER='https://app.example.com'\nLINK='7KQ2-M9XD'\n");

    const p1 = installScriptPowerShell("https://app.example.com/");
    const p2 = installScriptPowerShell("https://app.example.com");
    expect(p1).toBe(p2);
    expect(p1).toContain("$Server = 'https://app.example.com'\n  $Link = ''\n");

    const psLink = installScriptPowerShell("https://app.example.com", { link: "7KQ2-M9XD" });
    expect(psLink).toContain("$Server = 'https://app.example.com'\n  $Link = '7KQ2-M9XD'\n");

    expect(expiredLinkScript()).toBe(expiredLinkScript());
    expect(expiredLinkScriptPowerShell()).toBe(expiredLinkScriptPowerShell());

    // psText parity with reference algorithm on ASCII, quotes, and non-ASCII.
    const psTextBefore = (text: string) =>
      [...text]
        .map((c) => (c.charCodeAt(0) < 128 ? psQuote(c) : `[char]0x${c.charCodeAt(0).toString(16).padStart(4, "0")}`))
        .reduce<string[]>((parts, part) => {
          const last = parts.at(-1);
          if (last?.startsWith("'") && part.startsWith("'"))
            parts[parts.length - 1] = `${last.slice(0, -1)}${part.slice(1)}`;
          else parts.push(part);
          return parts;
        }, [])
        .join(" + ");

    for (const sample of ["", "plain", "it's ok", "Settings › Devices", "›", "'", "a'b › c'd"]) {
      expect(psText(sample)).toBe(psTextBefore(sample));
    }

    const longInput = "Settings › Devices — it's fast. ".repeat(150);
    const tBefore0 = performance.now();
    const expected = psTextBefore(longInput);
    const beforeMs = performance.now() - tBefore0;
    const tAfter0 = performance.now();
    const actual = psText(longInput);
    const afterMs = performance.now() - tAfter0;
    expect(actual).toBe(expected);
    expect(afterMs).toBeLessThan(Math.max(beforeMs * 2, 200));
  });

  test("start-page precomputes static template parts and skips unchanged disk reads/writes", () => {
    const root = tempDir("sp-perf-");
    dirs.push(root);
    const dir = path.join(root, "start");
    const agent = { name: "Ada", handle: "ada" };
    const data = { locale: "pt-BR", egress: { ip: "1.2.3.4", country: "BR" } };

    const file = prepareStartPage(dir, agent, data);
    const html = readFileSync(file, "utf8");
    expect(html).toBe(startPageHtml(agent, data));
    const mtime1 = statSync(file).mtimeMs;

    const t0 = performance.now();
    for (let i = 0; i < 200; i++) prepareStartPage(dir, agent, data);
    const cachedMs = performance.now() - t0;
    expect(statSync(file).mtimeMs).toBe(mtime1);
    expect(cachedMs).toBeLessThan(2000);

    // External modification invalidates the stat fingerprint and rewrites the file.
    writeFileSync(file, "tampered");
    prepareStartPage(dir, agent, data);
    expect(readFileSync(file, "utf8")).toBe(html);

    // Security check still enforced on cached directories.
    if (process.platform !== "win32") {
      chmodSync(dir, 0o777);
      try {
        expect(() => prepareStartPage(dir, agent, data)).toThrow("Unsafe start page folder");
      } finally {
        chmodSync(dir, 0o755);
      }
    }
  });

  test("held-folders caches realpath resolutions across repeated commands", async () => {
    const root = tempDir("hf-perf-");
    dirs.push(root);
    const folders: string[] = [];
    for (let i = 0; i < 20; i++) {
      const real = path.join(root, `real-${i}`);
      mkdirSync(real);
      const link = path.join(root, `link-${i}`);
      symlinkSync(real, link);
      folders.push(link);
    }
    const req = { agent: { id: "a", handle: "a", readOnlyFolders: folders } };
    const resolved = await heldFolders(req);
    expect(resolved).toHaveLength(20);
    expect(resolved[0]).toContain("real-0");
    const names = await heldNames(req);
    expect(names).toHaveLength(40);

    const t0 = performance.now();
    for (let i = 0; i < 200; i++) {
      expect((await heldNames(req)).length).toBe(40);
    }
    expect(performance.now() - t0).toBeLessThan(2000);
  });

  test("json-file avoids ENOENT throw churn, readStandby caches unchanged stat, and watchStandby watches park.json", async () => {
    const home = tempDir("jf-standby-");
    dirs.push(home);
    const missing = path.join(home, "missing.json");

    const beforeReadJson = (file: string) => {
      try {
        return JSON.parse(readFileSync(file, "utf8"));
      } catch {
        return null;
      }
    };
    const N = 1000;
    const tBefore = performance.now();
    for (let i = 0; i < N; i++) expect(beforeReadJson(missing)).toBeNull();
    const beforeMs = performance.now() - tBefore;

    const tAfter = performance.now();
    for (let i = 0; i < N; i++) expect(readJson(missing)).toBeNull();
    const afterMs = performance.now() - tAfter;
    expect(afterMs).toBeLessThan(Math.max(beforeMs * 2, 200));

    // standby cache hit + invalidation on rewrite & deletion
    expect(readStandby(home)).toBeNull();
    expect(standbyOn(null)).toBe(false);
    const ask1 = askStandby(home, 5, 1000);
    expect(readStandby(home)).toEqual(ask1);
    expect(readStandby(home)).toEqual(ask1);
    const ask2 = askStandby(home, 10, 1000);
    expect(readStandby(home)).toEqual(ask2);
    rmSync(path.join(home, "standby.json"));
    expect(readStandby(home)).toBeNull();

    // takePark missing fast path
    expect(takePark(home)).toBeNull();

    // watchStandby triggers for both standby.json and park.json while ignoring ack files
    let seen = 0;
    const stop = watchStandby(home, () => seen++);
    try {
      ackStandby(home, "ignore-me");
      await Bun.sleep(40);
      expect(seen).toBe(0);
      askPark(home);
      await waitFor(() => seen > 0, STANDBY_POLL_MS / 2);
      expect(seen).toBeGreaterThan(0);
    } finally {
      stop();
    }
  });

  test("box-plan probeScript runs reach, tools, and server concurrently while keeping exit priority", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let releaseBarrier!: () => void;
    const bothArrived = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch() {
        inFlight++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        if (inFlight >= 2) releaseBarrier();
        // Hold the first arrival briefly until the concurrent probe also arrives (fails fast if sequential).
        await Promise.race([bothArrived, Bun.sleep(1500)]);
        inFlight--;
        return Response.json({ ok: true });
      },
    });
    try {
      const script = probeScript({
        server: `http://127.0.0.1:${server.port}`,
        reach: [["127.0.0.1", server.port ?? 0]],
        tools: [
          {
            name: process.execPath,
            args: ["-e", `const r = await fetch("http://127.0.0.1:${server.port}/tool"); process.exit(r.ok ? 0 : 1);`],
          },
        ],
      });
      const proc = Bun.spawn([process.execPath, "-e", script], {
        env: { ...process.env, DOUGBOT_RUNNER_CONTAINED: "1" },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(await proc.exited).toBe(0);
      // Deterministically proves server probe and tool probe overlapped in flight without wall-clock flakiness.
      expect(maxInFlight).toBeGreaterThanOrEqual(2);
    } finally {
      server.stop(true);
    }

    // Priority check: reach (42) beats tools (43) beats server (41).
    const badAll = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        probeScript({
          server: "http://127.0.0.1:9",
          reach: [["127.0.0.1", 9]],
          tools: [{ name: "no-such-program-w18-probe", args: [] }],
        }),
      ],
      { env: { ...process.env, DOUGBOT_RUNNER_CONTAINED: "1" }, stdout: "pipe", stderr: "pipe" },
    );
    expect(badAll.exitCode).toBe(PROBE_EXITS.reach);

    const badToolsAndServer = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        probeScript({
          server: "http://127.0.0.1:9",
          reach: [],
          tools: [{ name: "no-such-program-w18-probe", args: [] }],
        }),
      ],
      { env: { ...process.env, DOUGBOT_RUNNER_CONTAINED: "1" }, stdout: "pipe", stderr: "pipe" },
    );
    expect(badToolsAndServer.exitCode).toBe(PROBE_EXITS.tools);
  });

  test.if(process.platform !== "win32")(
    "brain-devin caches written config variants and updates when switching profile/chat",
    async () => {
      const root = tempDir("bd-perf-");
      dirs.push(root);
      const ws = path.join(root, "ws");
      const home = path.join(root, "home");
      const account = path.join(root, "account");
      for (const d of [ws, home, account]) mkdirSync(d, { recursive: true });
      const fake = path.join(import.meta.dir, "runner", "fake-devin.mjs");
      const fakeSpawn: Spawn = ((_file, args, options) => spawn(process.execPath, [fake, ...args], options)) as Spawn;
      const sessions = new CodexThreads(path.join(root, "sessions.json"));
      const events: CodexBrainEvent[] = [];
      const baseInput = {
        runId: "0193aaaa-0000-7000-8000-0000000000e1",
        sessionId: "0193cccc-0000-7000-8000-0000000000e1",
        cwd: ws,
        system: "You are Dev.",
        prompt: "hi",
        mcp: { token: "t" },
        account: { id: "0193eeee-0000-7000-8000-0000000000e1", home: account },
      };
      const opts = {
        sessions,
        emit: (e: CodexBrainEvent) => events.push(e),
        signal: new AbortController().signal,
        runnerHome: home,
        spawn: fakeSpawn,
        exitGraceMs: 200,
      };
      const cfgPath = path.join(account, "config", "devin", "config.json");
      await runDevinTurn(baseInput, opts);
      expect(JSON.parse(readFileSync(cfgPath, "utf8"))).toEqual(devinConfig("work", false));
      const mtime1 = statSync(cfgPath).mtimeMs;
      await Bun.sleep(15);
      // Same variant: config file is not rewritten.
      await runDevinTurn({ ...baseInput, prompt: "again" }, opts);
      expect(statSync(cfgPath).mtimeMs).toBe(mtime1);
      // Different variant: config file is rewritten to plan config.
      await runDevinTurn({ ...baseInput, sessionId: "0193cccc-0000-7000-8000-0000000000e2", profile: "plan" }, opts);
      expect(JSON.parse(readFileSync(cfgPath, "utf8"))).toEqual(devinConfig("plan", false));
    },
    20_000,
  );

  test("local-voice uses one self-rescheduling watchdog timer and fast uniqueButton lookup", async () => {
    let setCalls = 0;
    let clearCalls = 0;
    const origSet = globalThis.setTimeout;
    const origClear = globalThis.clearTimeout;
    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      setCalls++;
      return origSet(...args);
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((...args: Parameters<typeof clearTimeout>) => {
      clearCalls++;
      return origClear(...args);
    }) as typeof clearTimeout;
    try {
      const voice = localVoice({
        app: "app",
        agent: { id: "a", handle: "a" },
        org: "o",
        allowed: () => true,
        recognize: async () => "",
        report: () => {},
        apps: {
          warmNavigation() {},
          async run() {
            return { ok: true, data: {} };
          },
        },
      });
      const frame = new Uint8Array(960);
      for (let i = 0; i < 300; i++) expect(voice.push(frame)).toBe(true);
      expect(setCalls).toBe(1);
      expect(clearCalls).toBe(0);
      voice.stop();
      expect(clearCalls).toBe(1);
    } finally {
      globalThis.setTimeout = origSet;
      globalThis.clearTimeout = origClear;
    }

    // uniqueButton handles disabled states case-insensitively and preserves NFC/NFKC rules.
    const tree = {
      complete: true,
      tree: {
        children: [
          { role: "button", name: "Other", ref_id: "@s1:e1", states: ["ENABLED", "VISIBLE"] },
          { role: "button", name: "Pesquisar", ref_id: "@s1:e2", states: ["ENABLED"] },
        ],
      },
    };
    expect(uniqueButton(tree, "pesquisar")).toBe("@s1:e2");
    expect(
      uniqueButton(
        {
          complete: true,
          tree: { children: [{ role: "button", name: "Pesquisar", ref_id: "@s1:e2", states: ["HIDDEN"] }] },
        },
        "pesquisar",
      ),
    ).toBeUndefined();
  });

  test("wifi-pair skips mdns services when !mdns and overlaps devices+services when mdns is enabled", async () => {
    let mdnsServiceCalls = 0;
    let clock = 1000;
    const pairOff = new WifiPairer({
      adb: async () => "adb",
      run: async (_bin, args) => {
        if (args[0] === "mdns" && args[1] === "check")
          return { code: 1, stdout: Buffer.from(""), stderr: "disabled", timedOut: false };
        if (args[0] === "pair")
          return {
            code: 0,
            stdout: Buffer.from("Successfully paired to 192.168.1.20:37099 [guid=adb-PIX-abc]\n"),
            stderr: "",
            timedOut: false,
          };
        if (args[0] === "devices") {
          clock += 5000;
          return { code: 0, stdout: Buffer.from("List of devices attached\n"), stderr: "", timedOut: false };
        }
        if (args[0] === "mdns" && args[1] === "services") {
          mdnsServiceCalls++;
          return { code: 0, stdout: Buffer.from(""), stderr: "", timedOut: false };
        }
        return { code: 0, stdout: Buffer.from(""), stderr: "", timedOut: false };
      },
      connected: async () => {},
      refused: () => {},
      log: () => {},
      env: {},
      now: () => clock,
      pollMs: 1,
    });
    const started = (await pairOff.handle({
      op: "phone.pair.code",
      address: "192.168.1.20:37099",
      code: "123456",
    })) as { id: string };
    await waitFor(() => !pairOff.busy);
    expect(mdnsServiceCalls).toBe(0);
    expect(await pairOff.handle({ op: "phone.pair.status", pairingId: started.id })).toMatchObject({
      state: "failed",
      reason: "mdns_off",
    });

    // When mdns is on, devices and mdns services overlap concurrently.
    let inFlight = 0;
    let maxInFlight = 0;
    let connected = false;
    const pairOn = new WifiPairer({
      adb: async () => "adb",
      run: async (_bin, args) => {
        if (args[0] === "mdns" && args[1] === "check")
          return { code: 0, stdout: Buffer.from("mdns daemon version [Openscreen]\n"), stderr: "", timedOut: false };
        if (args[0] === "pair")
          return {
            code: 0,
            stdout: Buffer.from("Successfully paired to 192.168.1.20:37099 [guid=adb-PIX-abc]\n"),
            stderr: "",
            timedOut: false,
          };
        if (args[0] === "devices" || (args[0] === "mdns" && args[1] === "services")) {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await Bun.sleep(30);
          inFlight--;
          if (args[0] === "devices") {
            return {
              code: 0,
              stdout: Buffer.from(
                connected
                  ? "List of devices attached\n192.168.1.20:41235 device model:Pixel_8\n"
                  : "List of devices attached\n",
              ),
              stderr: "",
              timedOut: false,
            };
          }
          return {
            code: 0,
            stdout: Buffer.from("adb-PIX-abc\t_adb-tls-connect._tcp\t192.168.1.20:41235\n"),
            stderr: "",
            timedOut: false,
          };
        }
        if (args[0] === "connect") {
          connected = true;
          return { code: 0, stdout: Buffer.from("connected\n"), stderr: "", timedOut: false };
        }
        if (args[0] === "-s")
          return {
            code: 0,
            stdout: Buffer.from("sdk=36\nserialno=PIX\npatch=2026-06-05\nmodel=Pixel\n"),
            stderr: "",
            timedOut: false,
          };
        return { code: 0, stdout: Buffer.from(""), stderr: "", timedOut: false };
      },
      connected: async () => {},
      refused: () => {},
      log: () => {},
      env: {},
      now: () => 1000,
      pollMs: 1,
    });
    await pairOn.handle({ op: "phone.pair.code", address: "192.168.1.20:37099", code: "123456" });
    await waitFor(() => !pairOn.busy);
    expect(maxInFlight).toBe(2);
  });

  test("linux-app-identity nativeControls reuses mutable path, caps fields before hashing, and memoizes digests", () => {
    const deepTree = {
      children: Array.from({ length: 10 }, (_, i) => ({
        children: Array.from({ length: 10 }, (_, j) => ({
          role: j < 2 ? "button" : "textfield",
          name: j < 2 ? `Button ${j}` : `Field ${i}-${j}`,
          ref_id: `@s1:e${i}_${j}`,
        })),
      })),
    };
    const controls = nativeControls(deepTree);
    expect(controls).toHaveLength(24);
    expect(controls.slice(0, 20).every((c) => c.role === "button")).toBe(true);
    expect(controls.slice(20).every((c) => c.role === "textfield")).toBe(true);
    // Distinct path clones (no aliasing from the reusable traversal path array).
    expect(controls[0]?.path).toEqual([0, 0]);
    expect(controls[1]?.path).toEqual([0, 1]);
    expect(controls[2]?.path).toEqual([1, 0]);
    expect(controls[0]?.path).not.toBe(controls[1]?.path);
    expect(controls[0]?.digest).toBe(createHash("sha256").update("Button 0").digest("hex"));
    expect(controls[20]?.digest).toBe(createHash("sha256").update("Field 0-2").digest("hex"));

    // Warm pass benefits from digest memoization & zero traversal path clones.
    const t0 = performance.now();
    for (let i = 0; i < 500; i++) expect(nativeControls(deepTree)).toHaveLength(24);
    expect(performance.now() - t0).toBeLessThan(100);
  });
});
