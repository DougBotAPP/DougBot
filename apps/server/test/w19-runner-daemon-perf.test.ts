import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AgentScope } from "@dougbot/adapters/machine-protocol";
import { createTerm } from "@dougbot/setup/src/term";
import { AccountBrains } from "../runner/account-brains";
import { digestOf, fileDigest, updateScript } from "../runner/auto-update";
import { keepAliveLine } from "../runner/brain-silence";
import { type DoctorPhone, type DoctorSources, runDoctor } from "../runner/doctor";
import { runningCompiled, selfCommand, thisRunner } from "../runner/launch";
import { LEGACY_NAMES } from "../runner/names";
import { orgLogoPath, syncOrgLogo } from "../runner/org-logo";
import { antigravityUsage, fetchPlanKeyUsage } from "../runner/plan-usage";
import {
  startLaunchAgent,
  startUserUnit,
  systemdBooted,
  systemdUnit,
  systemdUnitPath,
  toDougbotNames,
} from "../runner/service";
import { adoptStateDir, adoptStateDirsOn, forgetLookedFolders } from "../runner/state-dir";
import { RELAYED_FILE, RelayCount } from "../runner/streams";
import { type Pty, type SpawnPty, Terminals } from "../runner/terminal";
import { mayBeOurHook, TOOL_BATCH_HOOK, TOOL_SEARCH_HOOK } from "../runner/tool-search";
import { XcodeFixer } from "../runner/xcode-fix";
import { removeDirs, tempDir, waitFor } from "./runner/helpers";

const dirs: string[] = [];
const fixers: XcodeFixer[] = [];
afterEach(() => {
  for (const f of fixers.splice(0)) f.stop();
  forgetLookedFolders();
  removeDirs(dirs);
});

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");

describe("brain-silence & tool-search fast paths", () => {
  test("keepAliveLine rejects >512-byte lines without parsing while accepting valid compact keep-alives", () => {
    expect(keepAliveLine(JSON.stringify({ type: "keep_alive" }))).toBe(true);
    expect(keepAliveLine(JSON.stringify({ type: "stream_event", event: { type: "ping" }, session_id: "s" }))).toBe(
      true,
    );
    const hugeFalsePositive = JSON.stringify({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "a".repeat(20_000) } },
      meta: "ping",
    });
    expect(hugeFalsePositive.length).toBeGreaterThan(512);
    expect(keepAliveLine(hugeFalsePositive)).toBe(false);
    const hugeKeepAlive = JSON.stringify({ type: "keep_alive", pad: "x".repeat(600) });
    expect(keepAliveLine(hugeKeepAlive)).toBe(false);
  });

  test("mayBeOurHook scans single-pass and handles multiple dougbot_tool_ prefixes on one line", () => {
    expect(mayBeOurHook(`{"callback_id":"${TOOL_SEARCH_HOOK}"}`)).toBe(true);
    expect(mayBeOurHook(`{"callback_id":"${TOOL_BATCH_HOOK}"}`)).toBe(true);
    expect(mayBeOurHook(`dougbot_tool_other then ${TOOL_BATCH_HOOK}`)).toBe(true);
    expect(mayBeOurHook(`dougbot_tool_other and dougbot_tool_dougbot_tool_search`)).toBe(true);
    expect(mayBeOurHook(`dougbot_tool_other only`)).toBe(false);
    expect(mayBeOurHook(`{"type":"assistant","text":"hello world"}`)).toBe(false);
  });
});

describe("service.ts install hygiene & capped backoff", () => {
  test("startUserUnit omits --now so user installs never double-start then SIGTERM mid-boot", () => {
    const calls: string[] = [];
    const lines: string[] = [];
    const home = tempDir("svc-unit-");
    dirs.push(home);
    const prevHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const res = startUserUnit("dougbot-runner", "[Unit]\nDescription=test\n", {
        print: (l) => lines.push(l),
        run: (cmd, args) => {
          calls.push(`${cmd} ${args.join(" ")}`);
          return { code: 0, output: "" };
        },
      });
      expect(res).toBe("started");
      expect(calls).toEqual([
        "systemctl --user daemon-reload",
        "systemctl --user enable dougbot-runner",
        "systemctl --user restart dougbot-runner",
      ]);
      expect(calls.some((c) => c.includes("--now"))).toBe(false);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  });

  test("startLaunchAgent and toDougbotNames use capped exponential backoff", () => {
    const home = tempDir("svc-mac-");
    dirs.push(home);
    const prevHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const bootoutSleeps: number[] = [];
      const bootstrapSleeps: number[] = [];
      let phase: "bootout" | "bootstrap" = "bootout";
      const ok = startLaunchAgent(
        {
          unit: "dougbot-runner",
          label: "app.dougbot.runner",
          description: "test",
          program: ["/usr/bin/bun", "/tmp/r.mjs"],
          args: ["start"],
          env: [],
          finalExits: [0],
        },
        {
          print: () => {},
          sleep: (ms) => {
            if (phase === "bootout") bootoutSleeps.push(ms);
            else bootstrapSleeps.push(ms);
          },
          run: (_cmd, args) => {
            if (args[0] === "bootout") return { code: 0, output: "" };
            if (args[0] === "print") return { code: 0, output: "still loaded" };
            phase = "bootstrap";
            if (args[0] === "bootstrap") return { code: 1, output: "busy" };
            return { code: 0, output: "" };
          },
        },
      );
      expect(ok).toBe(true);
      expect(bootoutSleeps.slice(0, 5)).toEqual([50, 100, 200, 400, 500]);
      expect(bootoutSleeps.reduce((a, b) => a + b, 0)).toBe(5_000);
      expect(bootoutSleeps.length).toBeLessThan(20);
      expect(bootstrapSleeps).toEqual([200, 400, 800, 1000, 1000]);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }

    // toDougbotNames backoff
    const osHome = tempDir("svc-move-backoff-");
    dirs.push(osHome);
    const from = path.join(osHome, ".agentes-runner");
    mkdirSync(from, { recursive: true });
    const script = path.join(from, "agentes-runner.mjs");
    writeFileSync(script, "// runner");
    const launch = { runtime: "/usr/bin/bun", script, home: from };
    const unitFile = systemdUnitPath(osHome, LEGACY_NAMES.command);
    mkdirSync(path.dirname(unitFile), { recursive: true });
    writeFileSync(unitFile, systemdUnit(launch, ["start"], LEGACY_NAMES));
    const sleeps: number[] = [];
    toDougbotNames({
      launch,
      print: () => {},
      platform: "linux",
      osHome,
      uid: 1000,
      run: () => ({ code: 0, output: "" }),
      sleep: (ms) => sleeps.push(ms),
      busy: () => "a runner still runs from home (pid 9)",
    });
    expect(sleeps.slice(0, 6)).toEqual([50, 100, 200, 400, 800, 1000]);
    expect(sleeps.reduce((a, b) => a + b, 0)).toBe(15_000);
    expect(sleeps.length).toBeLessThan(30);

    // Memoized systemdBooted returns consistent boolean
    expect(systemdBooted()).toBe(systemdBooted());
  });
});

describe("terminal.ts drain interval cleanup on dial failure", () => {
  test("clears drain interval when early output overflows bufferMax and dial rejects", async () => {
    const dev: AgentScope = { id: "01a142cb-489d-7000-87a3-efb5adb382ca", handle: "dev", name: "Dev" };
    const created: ReturnType<typeof setInterval>[] = [];
    const cleared = new Set<unknown>();
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
      const id = origSetInterval(...args);
      created.push(id);
      return id;
    }) as typeof setInterval;
    globalThis.clearInterval = ((id: Parameters<typeof clearInterval>[0]) => {
      cleared.add(id);
      return origClearInterval(id);
    }) as typeof clearInterval;

    try {
      const spawn: SpawnPty = (_argv, opts) => {
        const pty: Pty = {
          write: () => {},
          resize: () => {},
          hangup: () => {},
          kill: () => {},
          exited: new Promise(() => {}),
        };
        // Overflow bufferMax before dial() settles.
        opts.data(new Uint8Array(64));
        opts.data(new Uint8Array(64));
        return pty;
      };
      const terminals = new Terminals({
        user: async () => ({
          prefix: [],
          env: { HOME: "/tmp", USER: "dev", PATH: "/usr/bin:/bin", SHELL: "/bin/sh" },
          cwd: "/tmp",
        }),
        log: () => {},
        spawn,
        system: { platform: "linux", pty: true, runtime: "Bun 1.4.4", uid: 1000 },
        limits: { bufferMax: 16 },
      });
      await expect(
        terminals.open(dev, { cols: 80, rows: 24 }, async () => {
          throw new Error("dial failed");
        }),
      ).rejects.toThrow("dial failed");
      expect(created.length).toBe(1);
      expect(cleared.has(created[0])).toBe(true);
    } finally {
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
    }
  });
});

describe("auto-update.ts digest cache & async updateScript", () => {
  test("caches fileDigest while unchanged, invalidates on updateScript rename, and drains failed fetch", async () => {
    const dir = tempDir("auto-upd-");
    dirs.push(dir);
    const file = path.join(dir, "dougbot-runner.mjs");
    const v1 = "#!/usr/bin/env bun\n// dougbot-runner v1\n";
    const v2 = "#!/usr/bin/env bun\n// dougbot-runner v2\n";
    writeFileSync(file, v1, { mode: 0o755 });
    expect(fileDigest(file)).toBe(digestOf(v1));
    expect(fileDigest(file)).toBe(digestOf(v1));

    let canceled = 0;
    const errStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("err"));
      },
      cancel() {
        canceled++;
      },
    });
    const failed = await updateScript({
      server: "https://x.test",
      script: file,
      fetch: (async () => new Response(errStream, { status: 503 })) as unknown as typeof fetch,
    });
    expect(failed).toEqual({ kind: "failed", why: "the server answered 503" });
    expect(canceled).toBe(1);

    // Same-length replacement via atomic rename updates file and invalidates cache
    const updated = await updateScript({
      server: "https://x.test",
      script: file,
      fetch: (async () => new Response(v2, { status: 200 })) as unknown as typeof fetch,
    });
    expect(updated).toEqual({ kind: "updated", digest: digestOf(v2) });
    expect(fileDigest(file)).toBe(digestOf(v2));
  });
});

describe("streams.ts RelayCount async write, counter comparison, and in-flight guard", () => {
  test("skips write when counters unchanged and coalesces concurrent saves", async () => {
    const dir = tempDir("relay-count-");
    dirs.push(dir);
    const file = path.join(dir, RELAYED_FILE);
    const rc = new RelayCount();
    rc.desktop.up = 123;
    const p1 = rc.save(file);
    const p2 = rc.save(file);
    expect(p2).toBe(p1);
    await p1;
    expect(JSON.parse(readFileSync(file, "utf8")).desktop.up).toBe(123);
    expect(statSync(file).mode & 0o777).toBe(0o600);

    const mtime = statSync(file).mtimeMs;
    await Bun.sleep(15);
    await rc.save(file);
    expect(statSync(file).mtimeMs).toBe(mtime);

    rc.terminal.down = 77;
    await rc.save(file);
    expect(JSON.parse(readFileSync(file, "utf8")).terminal.down).toBe(77);
  });
});

describe("state-dir.ts fast path & bounded looked cache", () => {
  test("skips non-.dougbot paths and bounds looked set at 4096 entries", () => {
    const root = tempDir("state-bound-");
    dirs.push(root);
    // Path without .dougbot is ignored
    adoptStateDirsOn(root, "src/app/index.ts");
    // Fill > 4096 entries so first entry gets evicted
    const first = path.join(root, "dir-0");
    mkdirSync(first, { recursive: true });
    adoptStateDir(first);
    for (let i = 1; i <= 4_100; i++) adoptStateDir(path.join(root, `missing-${i}`));
    // Now create .agentes in `first`: because `first` was evicted from the 4096 cap, adopting it succeeds
    mkdirSync(path.join(first, ".agentes"), { recursive: true });
    adoptStateDir(first);
    expect(existsSync(path.join(first, ".dougbot"))).toBe(true);
    expect(existsSync(path.join(first, ".agentes"))).toBe(false);
  });
});

describe("launch.ts single resolve & memoization", () => {
  test("selfCommand resolves argv1 once instead of twice and thisRunner returns defensive copy", () => {
    const seen: string[] = [];
    const cmd = selfCommand({ execPath: "/usr/bin/bun", argv1: "/opt/runner.mjs" }, (p) => {
      seen.push(p);
      return p;
    });
    expect(cmd).toEqual(["/usr/bin/bun", "/opt/runner.mjs"]);
    expect(seen).toEqual(["/opt/runner.mjs", "/usr/bin/bun"]);

    const a = thisRunner();
    const b = thisRunner();
    expect(a).toEqual(b);
    a.push("--mutated");
    expect(thisRunner()).toEqual(b);
    expect(runningCompiled()).toBe(b.length === 1);
  });
});

describe("account-brains.ts abort-aware refreshOver", () => {
  test("refreshOver returns promptly when signal aborts while lock file exists", async () => {
    const root = tempDir("acct-refresh-");
    dirs.push(root);
    const lockFile = path.join(root, "refresh.lock");
    writeFileSync(lockFile, "locked");
    const brains = new AccountBrains({
      root,
      accounts: {
        isCliShared: () => true,
        cliSharedState: () => "ready",
        sharedCommand: (p) => [...p],
        noteRateLimit: () => {},
      },
      users: {
        ensure: () => ({ uid: 1000, gid: 1000, name: "u", home: root }) as never,
        room: () => {},
        bridge: () => path.join(root, "b.sock"),
        carry: () => {},
      },
      workers: {
        agentReady: async () => ({ uid: 1000, gid: 1000, name: "a", home: root }) as never,
        turnContext: async () => ({ folder: root, cwd: root }),
        bridge: async () => {},
        tell: () => {},
        hold: () => () => {},
        reclaimBrains: async () => false,
      },
      grants: async () => [],
      relay: ["bun", "r.mjs"],
      shared: () => ({ refresh: "B", refreshLock: "refresh.lock" }) as never,
    });
    const ac = new AbortController();
    const wait = (brains as unknown as { refreshOver(dir: string, signal: AbortSignal): Promise<void> }).refreshOver(
      root,
      ac.signal,
    );
    setTimeout(() => ac.abort(), 15);
    await wait;
    expect(ac.signal.aborted).toBe(true);
  });
});

describe("doctor.ts cached linger & targeted wait-loop polling", () => {
  test("caches linger outside wait loop and only re-polls sources with waitable items", async () => {
    let lingerCalls = 0;
    let connCalls = 0;
    let phoneCalls = 0;
    const phoneNeeds: DoctorPhone = {
      platform: "ios",
      serial: "s1",
      kind: "device",
      model: "iPhone 16",
      osVersion: "27.1",
      transport: "usb",
      state: "needs_you",
      reason: "untrusted",
    };
    const phoneReady: DoctorPhone = { ...phoneNeeds, state: "ready", reason: undefined };
    const sources: DoctorSources = {
      platform: "linux",
      system: "Linux",
      user: "sam",
      linger: () => {
        lingerCalls++;
        return true;
      },
      connections: () => {
        connCalls++;
        return [
          {
            home: "/h",
            name: "box",
            server: "https://x.test",
            org: "Acme",
            running: true,
            system: false,
            commands: true,
          },
        ];
      },
      apps: async () => ({}),
      toolchains: async () => ({}),
      phones: async () => (++phoneCalls >= 3 ? [phoneReady] : [phoneNeeds]),
    };
    const term = createTerm({ env: {}, platform: "linux", out: { isTTY: false, write: () => {} } });
    const code = await runDoctor({ term, sources, wait: true, pollMs: 1 });
    expect(code).toBe(0);
    expect(lingerCalls).toBe(1);
    expect(connCalls).toBe(1);
    expect(phoneCalls).toBe(3);

    // Now wait ONLY on a stopped connection: phones() must NOT be re-polled in the wait loop.
    let conn2 = 0;
    let phones2 = 0;
    let linger2 = 0;
    const code2 = await runDoctor({
      term,
      wait: true,
      pollMs: 1,
      sources: {
        ...sources,
        linger: () => {
          linger2++;
          return true;
        },
        connections: () => [
          {
            home: "/h",
            name: "box",
            server: "https://x.test",
            org: "Acme",
            running: ++conn2 >= 3,
            system: false,
            commands: true,
          },
        ],
        phones: async () => {
          phones2++;
          return [];
        },
      },
    });
    expect(code2).toBe(0);
    expect(linger2).toBe(1);
    expect(conn2).toBe(3);
    expect(phones2).toBe(1);
  });
});

describe("xcode-fix.ts selective timer arming", () => {
  test("update kind arms only runMs timeout (no 500ms readStep interval and no askMs timeout)", async () => {
    const root = tempDir("xcode-upd-");
    dirs.push(root);
    const bin = path.join(root, "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "xcrun"), "#!/bin/sh\nsleep 0.08\n", { mode: 0o755 });
    const fixer = new XcodeFixer({
      log: () => {},
      platform: "darwin",
      uid: 501,
      env: { PATH: "/usr/bin:/bin" },
      bin: (name) => path.join(bin, name),
      askMs: 10,
      runMs: 5_000,
    });
    fixers.push(fixer);
    expect(fixer.start("update")).toEqual({ kind: "update", state: "running", step: 0 });
    expect((fixer as unknown as { timers: unknown[] }).timers).toHaveLength(1);
    await waitFor(() => fixer.state()?.state === "done");
    expect(fixer.state()).toEqual({ kind: "update", state: "done", step: 0 });
  });
});

describe("plan-usage.ts body draining & whole-JSON fast path", () => {
  test("fetchPlanKeyUsage cancels response body on 429 and non-OK responses", async () => {
    for (const [status, expected] of [
      [429, "backoff"],
      [500, null],
    ] as const) {
      let canceled = 0;
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode("err"));
        },
        cancel() {
          canceled++;
        },
      });
      const res = await fetchPlanKeyUsage("zai", "key-123", {
        fetch: (async () => new Response(stream, { status })) as unknown as typeof fetch,
      });
      expect(res).toBe(expected);
      expect(canceled).toBe(1);
    }
  });

  test("antigravityUsage parses direct JSON and multi-line prefixed JSON identically", () => {
    const now = Date.parse("2030-01-01T12:00:00.000Z");
    const json = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0.4 }],
            },
          ],
        },
      },
    });
    expect(antigravityUsage(json, "probe", now)?.windows).toEqual([{ kind: "five_hour", usedPercent: 60 }]);
    expect(antigravityUsage(`warning line\n${json}\n`, "probe", now)?.windows).toEqual([
      { kind: "five_hour", usedPercent: 60 },
    ]);
  });
});

describe("org-logo.ts async write & 304 drain", () => {
  test("cancels response body on 304 and writes cached logo asynchronously on 200", async () => {
    const home = tempDir("org-logo-");
    dirs.push(home);
    let canceled = 0;
    const stream304 = new ReadableStream<Uint8Array>({
      cancel() {
        canceled++;
      },
    });
    const cached = { etag: '"e1"', contentType: "image/png", base64: "AAAA" };
    const kept = await syncOrgLogo({
      home,
      server: "https://doug.test",
      token: "tok",
      cached,
      fetch: (async () => new Response(stream304, { status: 304 })) as unknown as typeof fetch,
    });
    expect(kept).toBe(cached);
    expect(canceled).toBe(1);

    const png = new Uint8Array([137, 80, 78, 71]);
    const saved = await syncOrgLogo({
      home,
      server: "https://doug.test",
      token: "tok",
      cached: null,
      fetch: (async () =>
        new Response(png, {
          status: 200,
          headers: { "content-type": "image/png", etag: '"e2"' },
        })) as unknown as typeof fetch,
    });
    expect(saved).toEqual({ etag: '"e2"', contentType: "image/png", base64: Buffer.from(png).toString("base64") });
    expect(JSON.parse(readFileSync(orgLogoPath(home), "utf8"))).toEqual(saved);
    expect(statSync(orgLogoPath(home)).mode & 0o777).toBe(0o600);
  });
});

describe("deploy/publish-image.sh", () => {
  test("passes bash syntax check and supports opt-in BUILDX_CACHE_REF", () => {
    const scriptPath = path.join(REPO_ROOT, "deploy/publish-image.sh");
    const check = Bun.spawnSync(["bash", "-n", scriptPath]);
    expect(check.exitCode).toBe(0);
    const text = readFileSync(scriptPath, "utf8");
    expect(text).toContain("BUILDX_CACHE_REF");
    expect(text).toContain("--cache-from");
    expect(text).toContain("--cache-to");
  });
});
