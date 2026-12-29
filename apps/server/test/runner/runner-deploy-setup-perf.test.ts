import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, type Stats, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { RunnerFrame } from "@dougbot/adapters/machine-protocol";
import { BrowserManager, NAME_CONTROLS, type OwnChrome, type StreamSocket } from "../../runner/browser";
import { writeConfig } from "../../runner/config";
import { RunnerDaemon } from "../../runner/daemon";
import { STAT_CONCURRENCY, sortPathsByMtime } from "../../runner/delegated-tools";
import { cachedCodexVersion, detectExecutors } from "../../runner/executors";
import { agentWorkspace } from "../../runner/paths";
import { removeDirs, tempDir, waitFor } from "./helpers";

const posix = process.platform !== "win32";
const ROOT = path.resolve(import.meta.dir, "../../../..");
const FAKE_AB = path.join(import.meta.dir, "fake-agent-browser.mjs");
const DEV = { id: "01a142cb-489d-7000-87a3-efb5adb382ca", handle: "dev" };

const dirs: string[] = [];
afterEach(() => removeDirs(dirs));

class FakeSocket implements StreamSocket {
  sent: Record<string, unknown>[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {}
  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  push(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  close() {
    this.closed = true;
  }
}

class FakePageSocket extends FakeSocket {
  calls: { method: string; params: Record<string, unknown> }[] = [];
  override send(data: string) {
    const msg = JSON.parse(data) as { id: number; method: string; params: Record<string, unknown> };
    this.calls.push({ method: msg.method, params: msg.params });
    const result =
      msg.method === "Page.captureScreenshot"
        ? { data: Buffer.from("jpeg-cdp").toString("base64") }
        : msg.method === "Page.getLayoutMetrics"
          ? { cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 1024, clientHeight: 768 } }
          : {};
    queueMicrotask(() => this.push({ id: msg.id, result }));
  }
}

function makeChrome(): OwnChrome {
  let quit = () => {};
  const exited = new Promise<void>((resolve) => {
    quit = resolve;
  });
  return {
    pid: 41001,
    port: 9411,
    kill: () => quit(),
    exited,
  };
}

describe("BrowserManager watch-mode CDP firstFrame and single-batch snapshot", () => {
  test.if(posix)(
    "watch mode uses direct CDP PageLink for firstFrame (0 CLI spawns, unblocked by queue) and closes ephemeral link",
    async () => {
      const ws = tempDir();
      const home = tempDir("runner-home-");
      dirs.push(ws, home);
      const log = path.join(home, "ab.log");
      const stateFile = path.join(home, "ab-state.json");
      process.env.FAKE_AB_LOG = log;
      process.env.FAKE_AB_STATE = stateFile;

      const frames: RunnerFrame[] = [];
      const streamSockets: FakeSocket[] = [];
      const pageSockets: FakePageSocket[] = [];

      const manager = new BrowserManager({
        home,
        log: () => {},
        send: (f) => {
          frames.push(f);
          return true;
        },
        secret: async () => null,
        command: [process.execPath, FAKE_AB],
        chrome: () => "/opt/google/chrome/chrome",
        chromeVersion: () => "156.0.8078.79",
        userHome: home,
        startChrome: async () => makeChrome(),
        isOurChrome: async () => false,
        firstFrameMs: 5,
        connectStream: (url) => {
          const s = new FakeSocket(url);
          streamSockets.push(s);
          queueMicrotask(() => s.onopen?.());
          return s;
        },
        connectPage: (url) => {
          const p = new FakePageSocket(url);
          pageSockets.push(p);
          queueMicrotask(() => p.onopen?.());
          return p;
        },
      });
      try {
        const folder = await agentWorkspace(ws, DEV);
        await manager.act(DEV, folder, {
          op: "browser.act",
          command: "open",
          args: ["https://shop.example.com"],
          timeoutSeconds: 30,
        });
        const logged = () =>
          existsSync(log)
            ? readFileSync(log, "utf8")
                .trim()
                .split("\n")
                .filter(Boolean)
                .map((l) => JSON.parse(l) as { args: string[]; stdin: string })
                .filter((c) => c.args.at(-1) !== "document.visibilityState")
            : [];

        // Hold the session queue with a slow command to verify watch-mode firstFrame bypasses queue contention.
        writeFileSync(
          stateFile,
          JSON.stringify({ open: true, url: "https://shop.example.com", hang: { command: "wait", ms: 250 } }),
        );
        const busyAct = manager.act(DEV, folder, {
          op: "browser.act",
          command: "wait",
          args: ["10"],
          timeoutSeconds: 30,
        });

        await manager.streamStart(DEV, "watch");
        const beforeFrame = logged().length;
        const t0 = performance.now();
        const stream = streamSockets[0] as FakeSocket;
        stream.push({ type: "status", connected: true, viewportWidth: 1280, viewportHeight: 720 });
        stream.push({
          type: "tabs",
          tabs: [{ targetId: "AB12CD34", url: "https://shop.example.com/", title: "Shop", active: true }],
        });

        await waitFor(() => frames.some((f) => f.type === "browser.frame" && f.seq === 0));
        const elapsedMs = performance.now() - t0;

        const firstFrame = frames.find((f) => f.type === "browser.frame" && f.seq === 0);
        expect(firstFrame).toMatchObject({
          type: "browser.frame",
          agentId: DEV.id,
          seq: 0,
          data: Buffer.from("jpeg-cdp").toString("base64"),
          metadata: { deviceWidth: 1024, deviceHeight: 768, url: "https://shop.example.com/", title: "Shop" },
        });
        // Captured over CDP well before the 250 ms queued wait command finished.
        expect(elapsedMs).toBeLessThan(150);
        // Zero CLI screenshot/eval spawns were used for firstFrame.
        const afterCalls = logged()
          .slice(beforeFrame)
          .filter((c) => c.args.includes("screenshot") || c.args.includes("eval"));
        expect(afterCalls).toHaveLength(0);
        // Ephemeral watch-mode PageLink is closed once the frame is sent.
        expect(pageSockets).toHaveLength(1);
        expect(pageSockets[0]?.calls.map((c) => c.method).sort()).toEqual([
          "Page.captureScreenshot",
          "Page.getLayoutMetrics",
        ]);
        expect(pageSockets[0]?.closed).toBe(true);

        await busyAct;
        await manager.streamStop(DEV);
      } finally {
        await manager.close();
      }
    },
  );

  test.if(posix)("watch mode falls back to queued CLI screenshot when CDP PageLink cannot connect", async () => {
    const ws = tempDir();
    const home = tempDir("runner-home-");
    dirs.push(ws, home);
    const log = path.join(home, "ab.log");
    const stateFile = path.join(home, "ab-state.json");
    process.env.FAKE_AB_LOG = log;
    process.env.FAKE_AB_STATE = stateFile;

    const frames: RunnerFrame[] = [];
    const streamSockets: FakeSocket[] = [];

    const manager = new BrowserManager({
      home,
      log: () => {},
      send: (f) => {
        frames.push(f);
        return true;
      },
      secret: async () => null,
      command: [process.execPath, FAKE_AB],
      chrome: () => "/opt/google/chrome/chrome",
      chromeVersion: () => "156.0.8078.79",
      userHome: home,
      startChrome: async () => makeChrome(),
      isOurChrome: async () => false,
      firstFrameMs: 5,
      connectStream: (url) => {
        const s = new FakeSocket(url);
        streamSockets.push(s);
        queueMicrotask(() => s.onopen?.());
        return s;
      },
      connectPage: (url) => {
        const p = new FakePageSocket(url);
        queueMicrotask(() => p.onerror?.());
        return p;
      },
    });
    try {
      const folder = await agentWorkspace(ws, DEV);
      await manager.act(DEV, folder, {
        op: "browser.act",
        command: "open",
        args: ["https://shop.example.com"],
        timeoutSeconds: 30,
      });
      await manager.streamStart(DEV, "watch");
      const stream = streamSockets[0] as FakeSocket;
      stream.push({ type: "status", connected: true, viewportWidth: 1280, viewportHeight: 720 });
      stream.push({
        type: "tabs",
        tabs: [{ targetId: "AB12CD34", url: "https://shop.example.com/", title: "Shop", active: true }],
      });
      await waitFor(() => frames.some((f) => f.type === "browser.frame" && f.seq === 0));
      expect(frames[0]).toMatchObject({
        type: "browser.frame",
        seq: 0,
        metadata: { deviceWidth: 1280, deviceHeight: 800 },
      });
      await manager.streamStop(DEV);
    } finally {
      await manager.close();
    }
  });

  test.if(posix)(
    "standalone snapshot uses 1 batch spawn and falls back cleanly when batch output is unusable",
    async () => {
      const ws = tempDir();
      const home = tempDir("runner-home-");
      dirs.push(ws, home);
      const log = path.join(home, "ab.log");
      const stateFile = path.join(home, "ab-state.json");
      process.env.FAKE_AB_LOG = log;
      process.env.FAKE_AB_STATE = stateFile;

      // Custom wrapper around fake-agent-browser that can simulate an older CLI rejecting `batch --omit-command`.
      const wrapper = path.join(home, "ab-wrapper.mjs");
      writeFileSync(
        wrapper,
        `import { appendFileSync, existsSync } from "node:fs";
const argv = process.argv.slice(2);
if (process.env.REJECT_BATCH && argv.includes("batch")) {
  if (process.env.FAKE_AB_LOG) appendFileSync(process.env.FAKE_AB_LOG, JSON.stringify({ args: argv, stdin: "" }) + "\\n");
  process.stdout.write(JSON.stringify({ success: false, error: "unknown option --omit-command" }) + "\\n");
  process.exit(1);
}
await import(${JSON.stringify(FAKE_AB)});
`,
      );

      const manager = new BrowserManager({
        home,
        log: () => {},
        send: () => true,
        secret: async () => null,
        command: [process.execPath, wrapper],
        chrome: () => "/opt/google/chrome/chrome",
        chromeVersion: () => "156.0.8078.79",
        userHome: home,
        startChrome: async () => makeChrome(),
        isOurChrome: async () => false,
      });
      const logged = () =>
        existsSync(log)
          ? readFileSync(log, "utf8")
              .trim()
              .split("\n")
              .filter(Boolean)
              .map((l) => JSON.parse(l) as { args: string[]; stdin: string })
              .filter((c) => c.args.at(-1) !== "document.visibilityState")
          : [];
      try {
        const folder = await agentWorkspace(ws, DEV);
        await manager.act(DEV, folder, {
          op: "browser.act",
          command: "open",
          args: ["https://shop.example.com"],
          timeoutSeconds: 30,
        });

        // Fast path: 1 batch spawn containing eval NAME_CONTROLS + snapshot -i.
        const beforeFast = logged().length;
        const fast = await manager.act(DEV, folder, {
          op: "browser.act",
          command: "snapshot",
          args: ["-i"],
          timeoutSeconds: 30,
        });
        expect(fast).toMatchObject({ success: true, data: { snapshot: '- button "Go" [ref=e1]' } });
        const fastCalls = logged().slice(beforeFast);
        expect(fastCalls).toHaveLength(1);
        expect(fastCalls[0]?.args.slice(-3)).toEqual(["batch", "--json", "--omit-command"]);
        expect(JSON.parse(fastCalls[0]?.stdin ?? "[]")).toEqual([
          ["eval", NAME_CONTROLS],
          ["snapshot", "-i"],
        ]);

        // Fallback path when batch isn't usable: runs eval NAME_CONTROLS then snapshot sequentially.
        process.env.REJECT_BATCH = "1";
        try {
          const beforeFallback = logged().length;
          const fallback = await manager.act(DEV, folder, {
            op: "browser.act",
            command: "snapshot",
            args: ["-c"],
            timeoutSeconds: 30,
          });
          expect(fallback).toMatchObject({ success: true, data: { snapshot: '- button "Go" [ref=e1]' } });
          const fallbackCalls = logged().slice(beforeFallback);
          expect(fallbackCalls.map((c) => c.args.slice(-2))).toEqual([
            ["--json", "--omit-command"],
            ["eval", NAME_CONTROLS],
            ["snapshot", "-c"],
          ]);
        } finally {
          delete process.env.REJECT_BATCH;
        }
      } finally {
        await manager.close();
      }
    },
  );
});

describe("executors: cachedCodexVersion and parallel Claude detect", () => {
  test("cachedCodexVersion skips discarded `codex login status` spawn (1 spawn vs 2)", async () => {
    const seen: { cmd: string; args: string[] }[] = [];
    const run = async (cmd: string, args: string[]) => {
      seen.push({ cmd, args });
      if (args[0] === "--version") return { status: 0, stdout: "codex-cli 0.170.0\n" };
      if (args[0] === "login") return { status: 0, stdout: "", stderr: "Logged in using ChatGPT\n" };
      return { status: null, stdout: "", error: Object.assign(new Error("ENOENT"), { code: "ENOENT" }) };
    };

    const getVersion = cachedCodexVersion(run, Date.now, () => ["/usr/local/bin/codex"]);
    expect(await getVersion()).toBe("codex-cli 0.170.0");
    expect(seen).toEqual([{ cmd: "/usr/local/bin/codex", args: ["--version"] }]);

    // Full detectExecutors still checks `codex login status`.
    seen.length = 0;
    const detected = await detectExecutors(run, {}, {}, undefined, () => ["/usr/local/bin/codex"]);
    expect(detected.found.codex).toEqual({
      version: "codex-cli 0.170.0",
      path: "/usr/local/bin/codex",
      loggedIn: true,
    });
    expect(seen.some((c) => c.cmd === "/usr/local/bin/codex" && c.args[0] === "login")).toBe(true);
  });

  test("detectExecutors runs claude --version and claude auth status in parallel and discards auth when version fails", async () => {
    let inFlight = 0;
    let peakInFlight = 0;
    const parallelRun = async (cmd: string, args: string[]) => {
      if (cmd !== "claude") {
        return { status: null, stdout: "", error: Object.assign(new Error("ENOENT"), { code: "ENOENT" }) };
      }
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await Bun.sleep(40);
      inFlight--;
      if (args[0] === "--version") return { status: 0, stdout: "2.1.300 (Claude Code)\n" };
      return { status: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: "oauth" }) };
    };

    const t0 = performance.now();
    const res = await detectExecutors(parallelRun);
    const ms = performance.now() - t0;
    expect(peakInFlight).toBe(2);
    expect(ms).toBeLessThan(75);
    expect(res.found.claude).toMatchObject({ version: "2.1.300 (Claude Code)", loggedIn: true, authMethod: "oauth" });

    // When --version fails, auth output is ignored and broken/missing semantics are preserved.
    const failingVersion = async (cmd: string, args: string[]) => {
      if (cmd !== "claude") {
        return { status: null, stdout: "", error: Object.assign(new Error("ENOENT"), { code: "ENOENT" }) };
      }
      if (args[0] === "--version") return { status: 1, stdout: "", stderr: "broken claude\n" };
      return { status: 0, stdout: JSON.stringify({ loggedIn: true }) };
    };
    const failed = await detectExecutors(failingVersion);
    expect(failed.found.claude).toBeUndefined();
    expect(failed.found.broken).toEqual({ claude: "broken claude" });
  });
});

describe("DelegatedTools grep stat concurrency pool and 1-file skip", () => {
  test("short-circuits 0-1 files with 0 stat() calls and bounds concurrent stat() calls to STAT_CONCURRENCY", async () => {
    let statCalls = 0;
    const countingStat = async (): Promise<Stats | null> => {
      statCalls++;
      return { mtimeMs: 100 } as Stats;
    };
    expect(await sortPathsByMtime([], "/tmp", countingStat)).toEqual([]);
    expect(await sortPathsByMtime(["only.ts"], "/tmp", countingStat)).toEqual(["only.ts"]);
    expect(statCalls).toBe(0);

    // 200 files must never exceed STAT_CONCURRENCY (64) concurrent stat calls and must sort descending by mtime.
    const files = Array.from({ length: 200 }, (_, i) => `file-${i}.ts`);
    let active = 0;
    let peak = 0;
    const boundedStat = async (fullPath: string): Promise<Stats | null> => {
      active++;
      peak = Math.max(peak, active);
      await Bun.sleep(1);
      active--;
      const id = Number(path.basename(fullPath).replace("file-", "").replace(".ts", ""));
      return { mtimeMs: id * 1000 } as Stats;
    };
    const sorted = await sortPathsByMtime(files, "/tmp", boundedStat, STAT_CONCURRENCY);
    expect(STAT_CONCURRENCY).toBe(64);
    expect(peak).toBeLessThanOrEqual(STAT_CONCURRENCY);
    expect(peak).toBeGreaterThan(1);
    expect(sorted[0]).toBe("file-199.ts");
    expect(sorted.at(-1)).toBe("file-0.ts");
  });
});

describe("RunnerDaemon.sampleEgress() gates updateStartPages() on change", () => {
  test("unchanged egress samples trigger 0 updateStartPages() calls; actual changes still update", async () => {
    const home = tempDir("daemon-egress-");
    const ws = tempDir("daemon-ws-");
    dirs.push(home, ws);
    writeConfig(
      {
        server: "http://127.0.0.1:1",
        machineId: "m1",
        name: "box",
        token: "agm_test_egress_gate",
        workspace: ws,
        exec: false,
        mode: "system",
        agentUidRange: [21000, 21099],
      },
      home,
    );
    let ip = "8.8.8.8";
    const pageUpdates = spyOn(BrowserManager.prototype, "updateStartPages");
    const sockets: { handlers: { onOpen: () => void; onMessage: (raw: string) => void }; sent: string[] }[] = [];
    const daemon = new RunnerDaemon({
      home,
      mode: "start",
      log: () => {},
      watch: false,
      executors: () => ({}),
      caffeinate: false,
      self: { command: ["/opt/agentes-runner/agentes-runner"], compiled: true },
      fetch: async () => new Response("", { status: 404 }),
      probeEgress: async () => ({ ip, country: "US" }),
      workers: {
        user: () => ({
          id: DEV.id,
          user: "doug_dev",
          uid: 21001,
          gid: 21001,
          home: path.join(ws, "home"),
          group: "doug_dev",
        }),
        start: () => {
          throw new Error("should not start worker during egress probe");
        },
      },
      dial: (_url, handlers) => {
        const sock = {
          handlers,
          sent: [] as string[],
          send: (raw: string) => {
            sock.sent.push(raw);
            return true;
          },
          close: () => {},
        };
        sockets.push(sock);
        return sock;
      },
    });
    const sample = () => (daemon as unknown as { sampleEgress(): Promise<void> }).sampleEgress();
    daemon.start();
    try {
      await waitFor(() => sockets.length === 1);
      const sock = sockets[0];
      if (!sock) throw new Error("expected fake socket");
      sock.handlers.onOpen();
      sock.handlers.onMessage(
        JSON.stringify({ type: "welcome", machineId: "m1", name: "box", heartbeatMs: 25000, observeEgress: true }),
      );
      sock.handlers.onMessage(
        JSON.stringify({ type: "agents", agents: [{ id: DEV.id, handle: DEV.handle, name: "Dev" }] }),
      );
      await waitFor(() => sock.sent.some((m) => m.includes('"ip":"8.8.8.8"')));

      // Initial welcome + agent list + first IP observation updated start pages.
      const baseline = pageUpdates.mock.calls.length;
      expect(baseline).toBeGreaterThanOrEqual(2);

      // 15 consecutive unchanged 30s ticks must NOT call updateStartPages().
      for (let i = 0; i < 15; i++) await sample();
      expect(pageUpdates.mock.calls.length).toBe(baseline);

      // When egress actually changes, updateStartPages() runs once again.
      ip = "1.1.1.1";
      await sample();
      expect(pageUpdates.mock.calls.length).toBe(baseline + 1);

      // Subsequent unchanged samples stay at 0 additional calls.
      for (let i = 0; i < 5; i++) await sample();
      expect(pageUpdates.mock.calls.length).toBe(baseline + 1);
    } finally {
      pageUpdates.mockRestore();
      await daemon.stop();
    }
  });
});

describe("SWAS fleet updater and self-hosted updaters", () => {
  test.if(posix)(
    "doug-atualizar-clientes caches services, deduplicates sidecar pulls, skips unchanged sidecars, memoizes openapi, and walks dados once",
    () => {
      const root = mkdtempSync(path.join(tmpdir(), "swas-fleet-perf-"));
      dirs.push(root);
      const raiz = path.join(root, "raiz");
      const state = path.join(root, "state");
      const bin = path.join(root, "bin");
      mkdirSync(raiz);
      chmodSync(raiz, 0o755);
      mkdirSync(state);
      mkdirSync(bin);

      const OLD = "dougbot:doug-aaa111";
      const NEW = "dougbot:doug-bbb222";
      const clients = [
        { codigo: "001", slug: "alfa", porta: 3201 },
        { codigo: "002", slug: "beta", porta: 3202 },
        { codigo: "003", slug: "gama", porta: 3203 },
      ];
      writeFileSync(path.join(state, "images"), `${NEW}\n${OLD}\n`);
      writeFileSync(path.join(state, "calls"), "");
      writeFileSync(path.join(state, "du-calls"), "");
      writeFileSync(path.join(state, "reuniao-img-atual"), "sha256:same-sidecar\n");
      writeFileSync(path.join(state, "reuniao-img-nova"), "sha256:same-sidecar\n");

      const composeTpl = readFileSync(path.join(ROOT, "deploy/swas/compose.cliente.yml"), "utf8");
      const tsv = ["codigo\tslug\tnome\tporta\timagem\tcriado_em"];
      for (const c of clients) {
        const pasta = `${c.codigo}-${c.slug}`;
        mkdirSync(path.join(raiz, pasta, "dados", "postgres"), { recursive: true });
        writeFileSync(path.join(raiz, pasta, "dados", "postgres", "pg.dat"), Buffer.alloc(1024 * 1024));
        writeFileSync(path.join(raiz, pasta, "compose.yml"), composeTpl);
        writeFileSync(
          path.join(raiz, pasta, ".env"),
          `POSTGRES_PASSWORD=secret-${c.codigo}\nDOUG_IMAGE=${OLD}\nDOUG_HOST_PORT=${c.porta}\n`,
        );
        chmodSync(path.join(raiz, pasta), 0o755);
        chmodSync(path.join(raiz, pasta, "compose.yml"), 0o644);
        chmodSync(path.join(raiz, pasta, ".env"), 0o644);
        writeFileSync(path.join(state, `port-${c.porta}`), pasta);
        writeFileSync(path.join(state, `running-${pasta}`), OLD);
        tsv.push(`${c.codigo}\t${c.slug}\t${c.slug}\t${c.porta}\t${OLD}\t2026-11-01`);
      }
      writeFileSync(path.join(raiz, "clientes.tsv"), `${tsv.join("\n")}\n`);

      const stub = (name: string, body: string) => {
        writeFileSync(path.join(bin, name), body);
        chmodSync(path.join(bin, name), 0o755);
      };
      stub(
        "docker",
        `#!/usr/bin/env bash
state=$STUB_STATE
here=-
if [[ $1 == compose && $2 == -p ]]; then here=$(basename "$5"); dir=$5; set -- compose "\${@:10}"; fi
printf '%s\\n' "docker[$here] $*" >>"$state/calls"
case "$*" in
  "image inspect --format {{.Id}} "*) cat "$state/reuniao-img-nova" ;;
  "image inspect "*) grep -qx "$3" "$state/images" ;;
  "ps -q --filter label=com.docker.compose.project=doug-"*)
    cod=\${4#label=com.docker.compose.project=doug-}
    svc=\${6#label=com.docker.compose.service=}
    echo "cid-\${cod}-\${svc}" ;;
  "inspect --format {{.Config.Image}} {{.Image}} cid-"*)
    svc=\${4#cid-???-}
    echo "ghcr.io/dougbotapp/\${svc}:latest $(cat "$state/reuniao-img-atual")" ;;
  "pull --quiet "*) exit 0 ;;
  "compose ps --status running -q") echo "cid-$here" ;;
  "compose config --services") printf 'postgres\\ndougbot\\nmeeting-egress\\nmeeting-bot\\n' ;;
  "compose kill -s SIGUSR2 dougbot") echo 1 >"$state/sig-$here" ;;
  "compose exec -T postgres sh -ec exec pg_dump "*) echo "PGDMP" ;;
  "compose run --rm --name "*" --no-deps -T dougbot migrate") ;;
  "compose exec -T meeting-bot bun -e "*) echo '{"busy":false}' ;;
  "compose up -d"*)
    sed -nE 's/^DOUG_IMAGE=//p' "$dir/.env" | tail -n1 >"$state/running-$here"
    rm -f "$state/sig-$here" ;;
  "compose ps --format {{.Image}} dougbot") cat "$state/running-$here" ;;
  *) echo "unexpected docker call: $*" >&2; exit 99 ;;
esac
`,
      );
      stub(
        "curl",
        `#!/usr/bin/env bash
url=\${@: -1}
rest=\${url#http://127.0.0.1:}; port=\${rest%%/*}; p=/\${rest#*/}
here=$(cat "$STUB_STATE/port-$port")
echo "curl[$here] $p" >>"$STUB_STATE/calls"
if [[ $p == /api/openapi.json ]]; then echo '{"description":"ADR doug-0005"}'; exit 0; fi
if [[ -f $STUB_STATE/sig-$here ]]; then echo '{"status":"ok","restart":"ready"}'; else echo '{"status":"ok"}'; fi
`,
      );
      stub("systemctl", "#!/usr/bin/env bash\necho inactive\n");
      stub(
        "du",
        `#!/usr/bin/env bash
printf '%s\\n' "$*" >>"$STUB_STATE/du-calls"
exec /usr/bin/du "$@"
`,
      );

      const res = Bun.spawnSync(["bash", path.join(ROOT, "deploy/swas/doug-atualizar-clientes"), NEW], {
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          HOME: root,
          STUB_STATE: state,
          DOUG_CLIENTES_DIR: raiz,
          DOUG_DONO_UID: String(process.getuid?.() ?? 0),
          DOUG_POLL_S: "0",
          DOUG_SAUDE_TIMEOUT_S: "1",
          DOUG_PARADA_TIMEOUT_S: "1",
          DOUG_FOLGA_GB: "0",
        },
      });
      expect(res.exitCode).toBe(0);
      const calls = readFileSync(path.join(state, "calls"), "utf8").trim().split("\n");
      // 1 `compose config --services` per client (3 total, down from 6+).
      expect(calls.filter((l) => l.endsWith("compose config --services"))).toHaveLength(3);
      // 1 `docker pull` per unique sidecar image across the entire 3-client fleet (2 total, down from 6).
      expect(calls.filter((l) => l.includes("pull --quiet"))).toEqual([
        "docker[-] pull --quiet ghcr.io/dougbotapp/meeting-egress:latest",
        "docker[-] pull --quiet ghcr.io/dougbotapp/meeting-bot:latest",
      ]);
      // Sidecar images unchanged -> 0 `compose up -d --no-deps meeting-*` calls and 0 meeting-bot execs inside atualizar_reuniao.
      expect(calls.filter((l) => l.includes("up -d --no-deps"))).toHaveLength(0);
      // /api/openapi.json fetched only ONCE for the shared OLD image across all 3 clients.
      expect(calls.filter((l) => l.endsWith("/api/openapi.json"))).toHaveLength(1);
      // `du` runs once per client on dados/ (plus `du -h` on the dump file), never a separate walk of dados/postgres.
      const duCalls = readFileSync(path.join(state, "du-calls"), "utf8").trim().split("\n");
      expect(duCalls.filter((l) => l.includes("/dados/postgres"))).toHaveLength(0);
      expect(duCalls.filter((l) => l.includes("--max-depth=1"))).toHaveLength(3);
    },
  );

  test.if(posix)("doug-update.sh idle tick does 0 compose parses and 1 docker exec via label discovery", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "doug-update-perf-"));
    dirs.push(dir);
    const files = path.join(dir, "files");
    const state = path.join(dir, "state");
    const bin = path.join(dir, "bin");
    mkdirSync(files);
    mkdirSync(state);
    mkdirSync(bin);
    writeFileSync(path.join(state, "calls"), "");
    writeFileSync(
      path.join(bin, "docker"),
      `#!/bin/sh
printf '%s\\n' "$*" >> "$STATE/calls"
if [ "$1" = ps ]; then echo "c-app dougbot"; exit 0; fi
if [ "$1" = exec ]; then shift 2; shift 2; FILES_DIR="$FILES" sh -c "$1"; exit $?; fi
exit 1
`,
      { mode: 0o755 },
    );

    const r = Bun.spawnSync(["sh", path.join(ROOT, "deploy/update/doug-update.sh"), "run"], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, DOUG_DIR: dir, STATE: state, FILES: files },
    });
    expect(r.exitCode).toBe(0);
    const calls = readFileSync(path.join(state, "calls"), "utf8").trim().split("\n").filter(Boolean);
    expect(calls.filter((c) => c.startsWith("compose "))).toHaveLength(0);
    expect(calls.filter((c) => c.startsWith("ps "))).toHaveLength(1);
    expect(calls.filter((c) => c.startsWith("exec c-app "))).toHaveLength(1);
    expect(JSON.parse(readFileSync(path.join(files, ".doug-update", "agent"), "utf8")).at).toMatch(/^\d{4}-/);
  });

  test.if(posix)(
    "updater/update.sh idle tick does 0 compose parses and check_meetings skips redundant compose pull",
    () => {
      const dir = mkdtempSync(path.join(tmpdir(), "updater-perf-"));
      dirs.push(dir);
      const state = path.join(dir, "state");
      const work = path.join(dir, "work");
      const bin = path.join(dir, "bin");
      mkdirSync(state);
      mkdirSync(work);
      mkdirSync(bin);
      writeFileSync(path.join(work, "docker-compose.yml"), "services:\n  dougbot: {}\n");
      writeFileSync(path.join(state, "meeting_latest"), "sha256:old\n");
      writeFileSync(
        path.join(bin, "docker"),
        `#!/usr/bin/env bash
all=$*
printf '%s\\n' "$*" >> "$STUB_STATE/calls"
case "$*" in
  *'"com.docker.compose.project"'*) echo dougbot ;;
  *'"com.docker.compose.project.working_dir"'*) echo "$STUB_WORK" ;;
  *'"com.docker.compose.project.config_files"'*) echo "$STUB_WORK/docker-compose.yml" ;;
  "ps "*) printf 'app1 dougbot\\nmeet-meeting-egress meeting-egress\\nmeet-meeting-bot meeting-bot\\n' ;;
  "inspect --format {{.Config.Image}} meet-"*) echo "ghcr.io/dougbotapp/\${all##*meet-}:latest" ;;
  "inspect --format {{.Image}} "*) echo sha256:old ;;
  "image inspect --format {{.Id}} "*/meeting-*) cat "$STUB_STATE/meeting_latest" ;;
  "image inspect --format {{.Id}} "*) echo sha256:old ;;
  "compose exec -T meeting-bot bun "*) printf '{"busy":false}' ;;
  "compose up --detach --no-deps meeting"*) exit 0 ;;
  "pull --quiet "*) exit 0 ;;
esac
`,
        { mode: 0o755 },
      );

      const runOnce = () => {
        writeFileSync(path.join(state, "calls"), "");
        const r = Bun.spawnSync(["sh", path.join(ROOT, "deploy/updater/update.sh")], {
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            STUB_STATE: state,
            STUB_WORK: work,
            UPDATER_ONCE: "1",
            UPDATER_SELF: "self1",
            UPDATER_STATE: path.join(state, "updater"),
            UPDATER_PROJECT: work,
            UPDATER_TICK: "0",
          },
        });
        expect(r.exitCode).toBe(0);
        return readFileSync(path.join(state, "calls"), "utf8").trim().split("\n").filter(Boolean);
      };

      // Idle 5-minute tick: 0 docker compose YAML parses (1 `docker ps` covers app + both sidecars).
      const idleCalls = runOnce();
      expect(idleCalls.filter((c) => c.startsWith("compose "))).toHaveLength(0);
      expect(idleCalls.filter((c) => c.startsWith("ps "))).toHaveLength(1);

      // When a sidecar has a new image, check_meetings pulls via `docker pull` and update_meetings does NOT re-pull.
      writeFileSync(path.join(state, "meeting_latest"), "sha256:new\n");
      const updateCalls = runOnce();
      expect(updateCalls.some((c) => c.startsWith("compose up --detach --no-deps meeting-egress meeting-bot"))).toBe(
        true,
      );
      expect(updateCalls.some((c) => c.startsWith("compose pull"))).toBe(false);
    },
  );

  test.if(posix)("doug-cliente uses --compress=zstd:3 for pg_dump -Fc backups", () => {
    const script = readFileSync(path.join(ROOT, "deploy/swas/doug-cliente"), "utf8");
    expect(script).toContain('pg_dump -Fc -U "$BANCO_USUARIO" -d "$BANCO_NOME" --compress=zstd:3');
  });
});
